import { randomUUID } from "node:crypto";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import type WebSocket from "ws";
import * as Y from "yjs";
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from "y-protocols/awareness";
import type { Persistence } from "./persistence.js";
import type { RedisAdapter } from "./redis-adapter.js";

export const messageSync = 0;
export const messageAwareness = 1;

// Tags used only on the server-to-server Redis channel (never seen by
// browser clients) so a receiving instance knows how to re-apply a message
// without re-parsing the client-facing wire protocol.
const redisTagUpdate = 0;
const redisTagAwareness = 1;
// Cross-instance state exchange, run once when an instance opens a room
// (see Room.syncWithPeers):
//   request: [tag, requesterId, requester's state vector]
//   reply:   [tag, requesterId (target), replierId, update the requester
//             is missing, replier's state vector]
const redisTagSyncRequest = 2;
const redisTagSyncReply = 3;

const SNAPSHOT_DEBOUNCE_MS = 3_000;

/** Default upper bound on how long init() waits for other instances' state. */
export const DEFAULT_PEER_SYNC_TIMEOUT_MS = 300;

export interface RoomOptions {
  /**
   * How long init() waits for the other instances holding this room to send
   * their state before the room starts serving clients anyway. Default
   * DEFAULT_PEER_SYNC_TIMEOUT_MS.
   */
  peerSyncTimeoutMs?: number;
}

/** What `Y.encodeStateAsUpdate` produces when there is nothing to send: no structs, empty delete set. */
function isEmptyUpdate(update: Uint8Array): boolean {
  return update.length === 2 && update[0] === 0 && update[1] === 0;
}

interface PendingPeerSync {
  replies: number;
  /** Peers expected to answer; unknown (Infinity) until PUBLISH returns. */
  expected: number;
  finish: () => void;
}

/**
 * One collaborative room: a single Y.Doc shared by every connection in it,
 * plus the plumbing to keep it in sync across local WebSocket clients,
 * other server instances (via Redis), and MongoDB (for restarts).
 *
 * Redis pub/sub only relays *new* updates, so an instance that opens a room
 * which other instances already hold would otherwise start from the (debounced,
 * possibly stale) Mongo snapshot and never learn what the others already
 * have. init() therefore runs a state-exchange handshake with those
 * instances before the room serves its first client; see syncWithPeers().
 *
 * The three origins used when applying updates to `doc`/`awareness` --
 * a WebSocket, the string "redis", or the string "persistence" -- exist
 * purely to stop rebroadcast loops: a change that arrived from Redis must
 * not be published back to Redis, and a change loaded from a snapshot at
 * startup must not trigger a fresh snapshot write.
 */
export class Room {
  readonly name: string;
  readonly doc = new Y.Doc();
  readonly awareness: Awareness;
  readonly conns = new Map<WebSocket, Set<number>>();
  /**
   * Identifies this Room object on the Redis channel, so it can ignore its
   * own sync requests (Redis echoes them back) and replies meant for others.
   * Per Room rather than per process, so two Rooms in one process (tests)
   * are told apart too.
   */
  readonly instanceId = randomUUID();

  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPeerSync: PendingPeerSync | null = null;
  private readonly peerSyncTimeoutMs: number;
  private closed = false;

  constructor(
    name: string,
    private readonly redis: RedisAdapter,
    private readonly persistence: Persistence,
    options: RoomOptions = {},
  ) {
    this.name = name;
    this.peerSyncTimeoutMs = options.peerSyncTimeoutMs ?? DEFAULT_PEER_SYNC_TIMEOUT_MS;
    this.awareness = new Awareness(this.doc);
    this.awareness.setLocalState(null); // the server itself has no cursor

    this.doc.on("update", this.handleDocUpdate);
    this.awareness.on("update", this.handleAwarenessUpdate);
  }

  /**
   * Loads the room's state before it serves any client:
   *  1. the Mongo snapshot (the fallback when no other instance has the room
   *     open; it can be up to SNAPSHOT_DEBOUNCE_MS behind),
   *  2. a Redis subscription for live updates from now on,
   *  3. whatever the other instances holding the room have that the
   *     snapshot lacks (syncWithPeers), waiting at most peerSyncTimeoutMs.
   */
  async init(): Promise<void> {
    const snapshot = await this.persistence.loadSnapshot(this.name);
    if (snapshot) Y.applyUpdate(this.doc, snapshot, "persistence");

    // Handler first, then subscribe, then ask: no reply can arrive before
    // we are listening for it.
    this.redis.onMessage(this.handleRedisMessage);
    await this.redis.subscribeRoom(this.name);
    await this.syncWithPeers();
  }

  addConnection(ws: WebSocket): void {
    this.conns.set(ws, new Set());
  }

  removeConnection(ws: WebSocket): void {
    const controlledClientIds = this.conns.get(ws);
    this.conns.delete(ws);
    if (controlledClientIds && controlledClientIds.size > 0) {
      removeAwarenessStates(this.awareness, Array.from(controlledClientIds), ws);
    }
  }

  get connectionCount(): number {
    return this.conns.size;
  }

  broadcastLocal(message: Uint8Array, exclude?: WebSocket): void {
    for (const ws of this.conns.keys()) {
      if (ws === exclude) continue;
      if (ws.readyState !== ws.OPEN) continue;
      ws.send(message);
    }
  }

  async destroy(): Promise<void> {
    this.closed = true;
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    this.pendingPeerSync?.finish();
    this.redis.offMessage(this.handleRedisMessage);
    await this.redis.unsubscribeRoom(this.name);
    this.doc.off("update", this.handleDocUpdate);
    this.awareness.off("update", this.handleAwarenessUpdate);
    this.awareness.destroy();
    this.doc.destroy();
  }

  // --- internal -----------------------------------------------------------

  private handleDocUpdate = (update: Uint8Array, origin: unknown): void => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageSync);
    encoding.writeVarUint(encoder, 2 /* messageYjsUpdate */);
    encoding.writeVarUint8Array(encoder, update);
    this.broadcastLocal(encoding.toUint8Array(encoder));

    if (origin !== "redis" && origin !== "persistence") {
      const redisEncoder = encoding.createEncoder();
      encoding.writeVarUint(redisEncoder, redisTagUpdate);
      encoding.writeVarUint8Array(redisEncoder, update);
      this.redis.publish(this.name, Buffer.from(encoding.toUint8Array(redisEncoder)));
    }
    if (origin !== "persistence") this.scheduleSnapshot();
  };

  private handleAwarenessUpdate = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ): void => {
    const changedClients = added.concat(updated, removed);

    if (origin instanceof Object && this.conns.has(origin as WebSocket)) {
      const ws = origin as WebSocket;
      const owned = this.conns.get(ws)!;
      for (const id of added) owned.add(id);
      for (const id of removed) owned.delete(id);
    }

    const update = encodeAwarenessUpdate(this.awareness, changedClients);
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageAwareness);
    encoding.writeVarUint8Array(encoder, update);
    this.broadcastLocal(encoding.toUint8Array(encoder));

    if (origin !== "redis") {
      const redisEncoder = encoding.createEncoder();
      encoding.writeVarUint(redisEncoder, redisTagAwareness);
      encoding.writeVarUint8Array(redisEncoder, update);
      this.redis.publish(this.name, Buffer.from(encoding.toUint8Array(redisEncoder)));
    }
  };

  /**
   * State exchange with the other instances that hold this room.
   *
   * Publishes our state vector; every other instance subscribed to the room
   * answers with the update we are missing plus its own state vector, and we
   * push back whatever *it* is missing (handleSyncReply), so neither side
   * stays behind. Redis PUBLISH reports how many subscriptions received the
   * request, which (minus our own) is how many replies to wait for. With no
   * peers this returns at once and the Mongo snapshot stands; a peer that
   * never answers costs at most peerSyncTimeoutMs.
   */
  private async syncWithPeers(): Promise<void> {
    if (!this.redis.isEnabled || this.closed) return;

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, redisTagSyncRequest);
    encoding.writeVarString(encoder, this.instanceId);
    encoding.writeVarUint8Array(encoder, Y.encodeStateVector(this.doc));

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pendingPeerSync;
        if (pending) {
          console.warn(
            `[room ${this.name}] peer state exchange timed out after ${this.peerSyncTimeoutMs} ms ` +
              `(${pending.replies}/${pending.expected} replies); serving what we have`,
          );
          pending.finish();
        }
      }, this.peerSyncTimeoutMs);

      // Registered before publishing: a reply may arrive before PUBLISH's own
      // response does.
      const pending: PendingPeerSync = {
        replies: 0,
        expected: Infinity,
        finish: () => {
          clearTimeout(timer);
          if (this.pendingPeerSync === pending) this.pendingPeerSync = null;
          resolve();
        },
      };
      this.pendingPeerSync = pending;

      this.redis.publishCounted(this.name, Buffer.from(encoding.toUint8Array(encoder))).then(
        (receivers) => {
          pending.expected = Math.max(0, receivers - 1); // minus our own subscription
          if (pending.replies >= pending.expected) pending.finish();
        },
        (err: unknown) => {
          console.error(`[room ${this.name}] peer state request failed; using snapshot only:`, err);
          pending.finish();
        },
      );
    });
  }

  private handleRedisMessage = (roomName: string, payload: Buffer): void => {
    if (roomName !== this.name || this.closed) return;
    const decoder = decoding.createDecoder(new Uint8Array(payload));
    const tag = decoding.readVarUint(decoder);

    switch (tag) {
      case redisTagUpdate:
        // Triggers handleDocUpdate, which skips re-publishing.
        Y.applyUpdate(this.doc, decoding.readVarUint8Array(decoder), "redis");
        break;
      case redisTagAwareness:
        applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(decoder), "redis");
        break;
      case redisTagSyncRequest:
        this.handleSyncRequest(decoder);
        break;
      case redisTagSyncReply:
        this.handleSyncReply(decoder);
        break;
      default:
        break;
    }
  };

  /** Another instance opened the room: send it what it is missing, and our state vector. */
  private handleSyncRequest(decoder: decoding.Decoder): void {
    const requesterId = decoding.readVarString(decoder);
    if (requesterId === this.instanceId) return; // our own request, echoed back by Redis
    const requesterStateVector = decoding.readVarUint8Array(decoder);

    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, redisTagSyncReply);
    encoding.writeVarString(encoder, requesterId);
    encoding.writeVarString(encoder, this.instanceId);
    encoding.writeVarUint8Array(encoder, Y.encodeStateAsUpdate(this.doc, requesterStateVector));
    encoding.writeVarUint8Array(encoder, Y.encodeStateVector(this.doc));
    this.redis.publish(this.name, Buffer.from(encoding.toUint8Array(encoder)));
  }

  /** A peer answered our request: merge its state, then push back what it lacks. */
  private handleSyncReply(decoder: decoding.Decoder): void {
    const targetId = decoding.readVarString(decoder);
    if (targetId !== this.instanceId) return; // answer to another instance's request
    decoding.readVarString(decoder); // replier id (not needed beyond debugging)
    const missingHere = decoding.readVarUint8Array(decoder);
    const peerStateVector = decoding.readVarUint8Array(decoder);

    // Origin "redis": the peers already have this, so it is not re-published.
    // Applied even after the wait window closed: late state is still state.
    Y.applyUpdate(this.doc, missingHere, "redis");

    // Two-way: anything only we have (e.g. from the Mongo snapshot) goes out
    // as an ordinary update, which every instance in the room applies.
    const missingThere = Y.encodeStateAsUpdate(this.doc, peerStateVector);
    if (!isEmptyUpdate(missingThere)) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, redisTagUpdate);
      encoding.writeVarUint8Array(encoder, missingThere);
      this.redis.publish(this.name, Buffer.from(encoding.toUint8Array(encoder)));
    }

    const pending = this.pendingPeerSync;
    if (pending) {
      pending.replies += 1;
      if (pending.replies >= pending.expected) pending.finish();
    }
  }

  private scheduleSnapshot(): void {
    if (!this.persistence.isEnabled) return;
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    this.snapshotTimer = setTimeout(() => {
      if (this.closed) return;
      const state = Y.encodeStateAsUpdate(this.doc);
      void this.persistence.saveSnapshot(this.name, state);
    }, SNAPSHOT_DEBOUNCE_MS);
  }
}
