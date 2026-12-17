import { createServer, type IncomingMessage } from "node:http";
import path from "node:path";
import express from "express";
import { WebSocketServer, type WebSocket } from "ws";
import { Persistence } from "./persistence.js";
import { RedisAdapter } from "./redis-adapter.js";
import { DEFAULT_PEER_SYNC_TIMEOUT_MS } from "./room.js";
import { RoomManager } from "./room-manager.js";
import { acceptConnection } from "./ws-handler.js";

const PORT = Number(process.env.PORT ?? 1234);
const REDIS_URL = process.env.REDIS_URL; // e.g. redis://localhost:6379
const MONGO_URL = process.env.MONGO_URL; // e.g. mongodb://localhost:27017
// Directory holding the built React app (client/dist). Set in the production
// Docker image so one container serves both the UI and the WebSocket
// endpoint on the same origin; unset in dev, where Vite serves the UI.
const STATIC_DIR = process.env.STATIC_DIR;
// Upper bound (ms) on how long a newly opened room waits for the other
// instances holding it to send their state (see Room.syncWithPeers).
const PEER_SYNC_TIMEOUT_MS = parseTimeoutMs(process.env.PEER_SYNC_TIMEOUT_MS, DEFAULT_PEER_SYNC_TIMEOUT_MS);

function parseTimeoutMs(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`PEER_SYNC_TIMEOUT_MS must be a non-negative number of milliseconds, got "${raw}"`);
  }
  return value;
}

async function main() {
  const redis = new RedisAdapter(REDIS_URL);
  const persistence = new Persistence(MONGO_URL);
  await persistence.connect();
  const roomManager = new RoomManager(redis, persistence, { peerSyncTimeoutMs: PEER_SYNC_TIMEOUT_MS });

  const app = express();
  app.get("/healthz", (_req, res) => {
    res.json({
      ok: true,
      rooms: roomManager.roomCount,
      redis: redis.isEnabled,
      persistence: persistence.isEnabled,
    });
  });
  app.get("/rooms", (_req, res) => {
    res.json(roomManager.listRooms());
  });

  if (STATIC_DIR) {
    const staticRoot = path.resolve(STATIC_DIR);
    app.use(express.static(staticRoot));
    // SPA fallback: any other GET (e.g. "/?room=demo" or a deep link) gets
    // index.html. WebSocket upgrades never reach Express, so they are
    // unaffected by this catch-all.
    app.get("*", (_req, res) => {
      res.sendFile(path.join(staticRoot, "index.html"));
    });
  }

  const httpServer = createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    // Path convention (matches y-websocket client default): /<room-name>
    const roomName = decodeURIComponent(url.pathname.replace(/^\//, "")) || "default";

    wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
      wss.emit("connection", ws, request, roomName);
    });
  });

  wss.on("connection", (ws: WebSocket, _req: IncomingMessage, roomName: string) => {
    acceptConnection(ws, roomName, roomManager);
  });

  httpServer.listen(PORT, () => {
    console.log(`[whiteboard-server] listening on :${PORT}`);
    console.log(
      `[whiteboard-server] redis pub/sub: ${redis.isEnabled ? `enabled (peer state exchange timeout ${PEER_SYNC_TIMEOUT_MS} ms)` : "disabled (single-instance mode)"}`,
    );
    console.log(`[whiteboard-server] mongo persistence: ${persistence.isEnabled ? "enabled" : "disabled (in-memory only)"}`);
    if (STATIC_DIR) console.log(`[whiteboard-server] serving static client from ${path.resolve(STATIC_DIR)}`);
  });

  const shutdown = async () => {
    console.log("[whiteboard-server] shutting down...");
    wss.clients.forEach((ws) => ws.close(1001, "server shutting down"));
    httpServer.close();
    await redis.close();
    await persistence.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
