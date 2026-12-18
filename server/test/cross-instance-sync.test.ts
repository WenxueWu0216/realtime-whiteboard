import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import Redis from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WS, { WebSocketServer } from "ws";
import { WebsocketProvider } from "y-websocket";
import * as Y from "yjs";
import { Persistence } from "../src/persistence.js";
import { RedisAdapter } from "../src/redis-adapter.js";
import { Room } from "../src/room.js";
import { RoomManager } from "../src/room-manager.js";
import { acceptConnection } from "../src/ws-handler.js";

/**
 * Several server instances sharing one real Redis, in one process: each
 * "instance" is its own RedisAdapter (own pub + sub connections) and Room /
 * RoomManager, exactly what separate processes would have.
 *
 * Redis: TEST_REDIS_URL if set (CI uses a service container); otherwise a
 * throwaway `redis-server` on a random port if the binary is installed.
 * Without either the suite is skipped locally, but fails in CI so it can
 * never be skipped silently there.
 */

const WebSocketPolyfill = WS as unknown as typeof WebSocket;

function findRedis(): { url?: string; spawnPort?: number } {
  if (process.env.TEST_REDIS_URL) return { url: process.env.TEST_REDIS_URL };
  if (spawnSync("redis-server", ["--version"]).status === 0) {
    return { spawnPort: 16_379 + Math.floor(Math.random() * 1000) };
  }
  if (process.env.CI) throw new Error("cross-instance tests need Redis: set TEST_REDIS_URL");
  return {};
}

const redisTarget = findRedis();
const haveRedis = Boolean(redisTarget.url ?? redisTarget.spawnPort);
let redisUrl = redisTarget.url ?? "";
let redisProcess: ChildProcess | undefined;

beforeAll(async () => {
  if (!redisTarget.spawnPort) return;
  const port = redisTarget.spawnPort;
  redisProcess = spawn("redis-server", ["--port", String(port), "--save", "", "--appendonly", "no"], {
    stdio: "ignore",
  });
  redisUrl = `redis://127.0.0.1:${port}`;
  // Wait until the freshly spawned server accepts connections.
  for (let attempt = 0; ; attempt++) {
    const probe = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
    probe.on("error", () => {});
    try {
      await probe.connect();
      await probe.ping();
      return;
    } catch (err) {
      if (attempt >= 100) throw err;
      await sleep(50);
    } finally {
      probe.disconnect();
    }
  }
}, 10_000);

afterAll(() => {
  redisProcess?.kill();
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const noPersistence = () => new Persistence(undefined);

/** Persistence stand-in that returns a fixed snapshot and never writes. */
class FixedSnapshot extends Persistence {
  constructor(private readonly snapshot: Uint8Array) {
    super(undefined);
  }
  override async loadSnapshot(): Promise<Uint8Array | null> {
    return this.snapshot;
  }
}

/** One server instance's Redis connection, closed after the test. */
function newAdapter(): RedisAdapter {
  const adapter = new RedisAdapter(redisUrl);
  cleanups.push(() => adapter.close());
  return adapter;
}

async function openRoom(name: string, persistence = noPersistence(), peerSyncTimeoutMs?: number): Promise<Room> {
  const room = new Room(name, newAdapter(), persistence, { peerSyncTimeoutMs });
  cleanups.push(() => room.destroy());
  await room.init();
  return room;
}

function shapes(room: Room | Y.Doc) {
  const doc = room instanceof Room ? room.doc : room;
  return doc.getMap("shapes").toJSON();
}

async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await sleep(20);
  }
}

const uniqueRoom = (label: string) => `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

describe.skipIf(!haveRedis)("cross-instance state exchange over Redis", () => {
  it("an instance opening a room gets the state another instance already holds", async () => {
    const name = uniqueRoom("handshake");
    const a = await openRoom(name);

    // Edits on instance A before B has the room: an insert, an overwrite
    // (a "move") and a delete, so B also needs A's delete set.
    const shapesA = a.doc.getMap("shapes");
    shapesA.set("rect-1", { type: "rect", x: 10, y: 10 });
    shapesA.set("rect-1", { type: "rect", x: 200, y: 120 });
    shapesA.set("sticky-1", { type: "sticky", text: "hi" });
    shapesA.set("tmp", { type: "rect", x: 0, y: 0 });
    shapesA.delete("tmp");

    // B has no snapshot and nobody edits after this point: the only way B
    // can have A's state is the handshake inside init().
    const b = await openRoom(name);

    expect(shapes(b)).toEqual(shapes(a));
    expect(Y.encodeStateVector(b.doc)).toEqual(Y.encodeStateVector(a.doc));
    expect(Object.keys(shapes(b)).sort()).toEqual(["rect-1", "sticky-1"]);
  });

  it("is two-way: what only the newcomer has (e.g. its snapshot) reaches the peers", async () => {
    const name = uniqueRoom("two-way");
    const a = await openRoom(name);
    a.doc.getMap("shapes").set("from-a", { type: "rect" });

    const stored = new Y.Doc();
    stored.getMap("shapes").set("from-snapshot", { type: "sticky" });
    const b = await openRoom(name, new FixedSnapshot(Y.encodeStateAsUpdate(stored)));

    expect(Object.keys(shapes(b)).sort()).toEqual(["from-a", "from-snapshot"]);
    await waitFor(() => a.doc.getMap("shapes").has("from-snapshot"));
    expect(shapes(a)).toEqual(shapes(b));
  });

  it("merges the state of every instance that holds the room", async () => {
    const name = uniqueRoom("three");
    const a = await openRoom(name);
    a.doc.getMap("shapes").set("from-a", { type: "rect" });
    const b = await openRoom(name);
    b.doc.getMap("shapes").set("from-b", { type: "rect" });
    await waitFor(() => a.doc.getMap("shapes").has("from-b"));

    const c = await openRoom(name);
    expect(Object.keys(shapes(c)).sort()).toEqual(["from-a", "from-b"]);
    expect(shapes(c)).toEqual(shapes(a));
  });

  it("does not wait when no other instance holds the room", async () => {
    const started = Date.now();
    await openRoom(uniqueRoom("alone"), noPersistence(), 5_000);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("stops waiting after the timeout if a subscriber never answers", async () => {
    const name = uniqueRoom("silent");
    // A subscriber on the room's channel that never replies (e.g. an older
    // server version, or an instance that is shutting down).
    const silent = new Redis(redisUrl);
    cleanups.push(() => void silent.disconnect());
    await silent.subscribe(`whiteboard:room:${name}`);

    const started = Date.now();
    await openRoom(name, noPersistence(), 250);
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(200);
    expect(waited).toBeLessThan(2_000);
  });

  it("a client reconnecting to a different instance gets the edits its peer made while it was offline", async () => {
    // Mirrors the e2e reconnect test behind a load balancer: three server
    // instances, Alice on #1, Bob first on #2 and then, after going offline,
    // on #3, which has never had the room open.
    const servers = await Promise.all([1, 2, 3].map(() => startServer()));
    const room = uniqueRoom("reconnect");

    const alice = connect(servers[0], room);
    const bobDoc = new Y.Doc();
    const bob = connect(servers[1], room, bobDoc);
    await Promise.all([synced(alice.provider), synced(bob.provider)]);

    alice.doc.getMap("shapes").set("rect", { x: 10, y: 10 });
    await waitFor(() => bobDoc.getMap("shapes").has("rect"));

    // Bob goes offline; meanwhile Alice moves the rect and Bob adds a note.
    bob.provider.destroy();
    alice.doc.getMap("shapes").set("rect", { x: 230, y: 150 });
    bobDoc.getMap("shapes").set("note", { text: "offline" });

    // Bob comes back, through a different instance.
    const bobAgain = connect(servers[2], room, bobDoc);
    await synced(bobAgain.provider);

    await waitFor(() => alice.doc.getMap("shapes").has("note"));
    await waitFor(() => (bobDoc.getMap("shapes").get("rect") as { x: number }).x === 230);
    expect(shapes(bobDoc)).toEqual(shapes(alice.doc));
  });
});

async function startServer(): Promise<string> {
  const roomManager = new RoomManager(newAdapter(), noPersistence());
  const httpServer: Server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", (request, socket, head) => {
    const roomName = decodeURIComponent(new URL(request.url ?? "/", "http://x").pathname.slice(1));
    wss.handleUpgrade(request, socket, head, (ws) => acceptConnection(ws, roomName, roomManager));
  });
  await new Promise<void>((resolve) => httpServer.listen(0, resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        wss.clients.forEach((c) => c.terminate());
        wss.close();
        httpServer.close(() => resolve());
      }),
  );
  return `ws://localhost:${(httpServer.address() as AddressInfo).port}`;
}

function connect(url: string, room: string, doc = new Y.Doc()) {
  const provider = new WebsocketProvider(url, room, doc, { WebSocketPolyfill });
  cleanups.push(() => provider.destroy());
  return { doc, provider };
}

function synced(provider: WebsocketProvider, timeoutMs = 3_000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (provider.synced) return resolve();
    const timer = setTimeout(() => reject(new Error("client did not sync in time")), timeoutMs);
    provider.once("sync", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
