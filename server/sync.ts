import crypto from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import type { Server as HttpServer } from "node:http";
import { getVaultMeta, type OpRecord } from "./db.ts";
import { getOpsPage, applyRemoteOp, onNewLocalOp } from "./oplog.ts";
import { discovery } from "./discovery.ts";
import type { DiscoveredPeer } from "./discovery.ts";
import { checkAndTriggerReplication } from "./durability.ts";

export interface ConnectedPeerInfo {
  peerId: string;
  peerName: string;
  ip: string;
  httpPort: number;
  direction: "inbound" | "outbound";
  latencyMs: number;
  connectedAt: string;
  lastPing: number;
}

interface PeerConnection {
  ws: WebSocket;
  info: ConnectedPeerInfo;
  pingTimer?: NodeJS.Timeout;
}

const SYNC_PAGE_SIZE = 500;

function handshakeProof(
  kind: "HANDSHAKE" | "HANDSHAKE_ACK",
  peerId: string,
  peerName: string,
  httpPort: number,
  nonce: string,
  secret: string
): string {
  const canonical = JSON.stringify(["ghost-vault-peer-v1", kind, peerId, peerName, httpPort, nonce]);
  return crypto.createHmac("sha256", secret).update(canonical).digest("hex");
}

function validHandshake(
  message: any,
  kind: "HANDSHAKE" | "HANDSHAKE_ACK",
  secret: string
): boolean {
  if (!message || typeof message.peerId !== "string" || message.peerId.length < 4 || message.peerId.length > 100) return false;
  if (typeof message.peerName !== "string" || message.peerName.length > 100) return false;
  if (!Number.isInteger(message.httpPort) || message.httpPort < 1 || message.httpPort > 65535) return false;
  if (typeof message.nonce !== "string" || !/^[a-f0-9]{48}$/i.test(message.nonce)) return false;
  if (typeof message.proof !== "string" || !/^[a-f0-9]{64}$/i.test(message.proof)) return false;

  const expected = Buffer.from(
    handshakeProof(kind, message.peerId, message.peerName, message.httpPort, message.nonce, secret),
    "hex"
  );
  const actual = Buffer.from(message.proof, "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

class SyncManager {
  private wss: WebSocketServer | null = null;
  private connections: Map<string, PeerConnection> = new Map();
  private connecting: Set<string> = new Set();
  private unregisterLocalOpListener: (() => void) | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private replicationTimer: NodeJS.Timeout | null = null;
  private recentHandshakeNonces = new Map<string, number>();
  private unregisterPeerFound: (() => void) | null = null;
  private unregisterPeerGone: (() => void) | null = null;

  private acceptHandshakeNonce(peerId: string, nonce: string): boolean {
    const now = Date.now();
    for (const [key, expiresAt] of this.recentHandshakeNonces) {
      if (expiresAt <= now) this.recentHandshakeNonces.delete(key);
    }
    const key = `${peerId}:${nonce}`;
    if (this.recentHandshakeNonces.has(key)) return false;
    this.recentHandshakeNonces.set(key, now + 10 * 60_000);
    if (this.recentHandshakeNonces.size > 10_000) {
      const oldest = this.recentHandshakeNonces.keys().next().value;
      if (oldest) this.recentHandshakeNonces.delete(oldest);
    }
    return true;
  }

  public init(server: HttpServer) {
    if (this.wss) return;
    this.wss = new WebSocketServer({ server, path: "/ghost-sync", maxPayload: 32 * 1024 * 1024 });

    this.wss.on("connection", (ws, req) => {
      this.handleInboundConnection(ws, req);
    });

    this.unregisterLocalOpListener = onNewLocalOp((op) => {
      this.broadcastOp(op);
    });

    this.unregisterPeerFound = discovery.onPeerFound((peer) => {
      this.connectToPeer(peer);
    });
    this.unregisterPeerGone = discovery.onPeerGone((peerId) => {
      this.disconnectPeer(peerId);
    });

    // A peer may be discovered before this device is paired. Its first
    // authenticated handshake will fail with the old secret; retrying online
    // peers lets the mesh connect immediately after a QR/code pairing updates it.
    this.retryTimer = setInterval(() => {
      for (const peer of discovery.getOnlinePeers()) this.connectToPeer(peer);
    }, 5000);
    this.retryTimer.unref();

    this.replicationTimer = setInterval(() => {
      const online = this.getConnectedPeers();
      if (online.length > 0) checkAndTriggerReplication(online);
    }, 5000);
    this.replicationTimer.unref();
  }

  public stop() {
    if (this.retryTimer) clearInterval(this.retryTimer);
    if (this.replicationTimer) clearInterval(this.replicationTimer);
    this.retryTimer = null;
    this.replicationTimer = null;
    this.unregisterLocalOpListener?.();
    this.unregisterLocalOpListener = null;
    this.unregisterPeerFound?.();
    this.unregisterPeerFound = null;
    this.unregisterPeerGone?.();
    this.unregisterPeerGone = null;

    for (const connection of this.connections.values()) {
      if (connection.pingTimer) clearInterval(connection.pingTimer);
      try { connection.ws.close(1001, "Ghost Vault is turning off"); } catch {}
    }
    this.connections.clear();
    this.connecting.clear();
    if (this.wss) {
      for (const client of this.wss.clients) {
        try { client.terminate(); } catch {}
      }
      try { this.wss.close(); } catch {}
      this.wss = null;
    }
  }

  public getConnectedPeers(): ConnectedPeerInfo[] {
    return Array.from(this.connections.values()).map((connection) => connection.info);
  }

  public isPeerConnected(peerId: string): boolean {
    return this.connections.has(peerId);
  }

  private handleInboundConnection(ws: WebSocket, req: any) {
    let remotePeerId = "";
    let authenticated = false;

    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (!authenticated) {
          if (msg.type !== "HANDSHAKE") {
            ws.close(1008, "Authenticate before sending sync messages");
            return;
          }

          const meta = getVaultMeta();
          if (!validHandshake(msg, "HANDSHAKE", meta.vaultSecret) || !this.acceptHandshakeNonce(msg.peerId, msg.nonce)) {
            // Do not return operation-log data to unauthenticated LAN clients.
            ws.close(1008, "Peer authentication failed");
            return;
          }

          remotePeerId = msg.peerId;
          const existing = this.connections.get(remotePeerId);
          if (existing) {
            // Deterministically keep one direction of a simultaneous connection.
            if (meta.peerId < remotePeerId) {
              ws.close(1000, "Duplicate connection");
              return;
            }
            if (existing.pingTimer) clearInterval(existing.pingTimer);
            this.connections.delete(remotePeerId);
            existing.ws.close(1000, "Replacing duplicate connection");
          }

          const info: ConnectedPeerInfo = {
            peerId: msg.peerId,
            peerName: msg.peerName,
            ip: String(req?.socket?.remoteAddress || "").replace(/^::ffff:/, "").slice(0, 64),
            httpPort: msg.httpPort,
            direction: "inbound",
            latencyMs: 1,
            connectedAt: new Date().toISOString(),
            lastPing: Date.now(),
          };

          const ack = {
            type: "HANDSHAKE_ACK",
            peerId: meta.peerId,
            peerName: meta.peerName,
            httpPort: meta.httpPort,
            nonce: msg.nonce,
          };
          ws.send(JSON.stringify({
            ...ack,
            proof: handshakeProof("HANDSHAKE_ACK", ack.peerId, ack.peerName, ack.httpPort, ack.nonce, meta.vaultSecret),
          }));
          authenticated = true;
          this.setupPeerSocket(ws, info);
          ws.send(JSON.stringify({ type: "SYNC_REQ", afterLamport: 0, afterOpId: "" }));
          return;
        }

        this.handleProtocolMessage(ws, remotePeerId, msg);
      } catch (err) {
        console.warn(`[Sync] Error processing peer message: ${(err as Error).message}`);
        ws.close(1008, "Invalid peer message");
      }
    });

    ws.on("close", () => {
      if (remotePeerId) this.cleanupConnection(remotePeerId, ws);
    });
    ws.on("error", () => {
      if (remotePeerId) this.cleanupConnection(remotePeerId, ws);
    });
  }

  public connectToPeer(peer: DiscoveredPeer) {
    const meta = getVaultMeta();
    if (peer.peerId === meta.peerId || this.connections.has(peer.peerId) || this.connecting.has(peer.peerId)) return;
    if (!peer.isOnline || !peer.ip || !Number.isInteger(peer.httpPort) || peer.httpPort < 1 || peer.httpPort > 65535) return;

    this.connecting.add(peer.peerId);
    const wsUrl = `ws://${peer.ip}:${peer.httpPort}/ghost-sync`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl, { handshakeTimeout: 5000, maxPayload: 32 * 1024 * 1024 });
    } catch {
      this.connecting.delete(peer.peerId);
      return;
    }

    let authenticated = false;
    const info: ConnectedPeerInfo = {
      peerId: peer.peerId,
      peerName: peer.peerName,
      ip: peer.ip,
      httpPort: peer.httpPort,
      direction: "outbound",
      latencyMs: 1,
      connectedAt: new Date().toISOString(),
      lastPing: Date.now(),
    };

    ws.on("open", () => {
      const nonce = crypto.randomBytes(24).toString("hex");
      const handshake = {
        type: "HANDSHAKE",
        peerId: meta.peerId,
        peerName: meta.peerName,
        httpPort: meta.httpPort,
        nonce,
      };
      ws.send(JSON.stringify({
        ...handshake,
        proof: handshakeProof("HANDSHAKE", handshake.peerId, handshake.peerName, handshake.httpPort, nonce, meta.vaultSecret),
      }));
    });

    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (!authenticated) {
          if (
            msg.type !== "HANDSHAKE_ACK" ||
            msg.peerId !== peer.peerId ||
            !validHandshake(msg, "HANDSHAKE_ACK", meta.vaultSecret)
          ) {
            ws.close(1008, "Peer authentication failed");
            return;
          }
          authenticated = true;
          this.connecting.delete(peer.peerId);
          info.peerName = msg.peerName;
          this.setupPeerSocket(ws, info);
          ws.send(JSON.stringify({ type: "SYNC_REQ", afterLamport: 0, afterOpId: "" }));
          return;
        }

        this.handleProtocolMessage(ws, peer.peerId, msg);
      } catch {
        ws.close(1008, "Invalid peer message");
      }
    });

    ws.on("error", () => {
      this.connecting.delete(peer.peerId);
      this.cleanupConnection(peer.peerId, ws);
    });
    ws.on("close", () => {
      this.connecting.delete(peer.peerId);
      this.cleanupConnection(peer.peerId, ws);
    });
  }

  private setupPeerSocket(ws: WebSocket, info: ConnectedPeerInfo) {
    const previous = this.connections.get(info.peerId);
    if (previous && previous.ws !== ws) {
      if (previous.pingTimer) clearInterval(previous.pingTimer);
      previous.ws.close(1000, "Replacing stale peer connection");
    }

    const pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "PING", ts: Date.now() }));
      }
    }, 4000);
    pingTimer.unref();

    this.connections.set(info.peerId, { ws, info, pingTimer });
    setTimeout(() => {
      if (ws.readyState === WebSocket.OPEN) checkAndTriggerReplication(this.getConnectedPeers());
    }, 1000).unref();
  }

  private handleProtocolMessage(ws: WebSocket, _peerId: string, msg: any) {
    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "PING") {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "PONG", ts: msg.ts }));
    } else if (msg.type === "PONG") {
      const conn = this.getConnectionForSocket(ws);
      if (conn && Number.isFinite(msg.ts)) {
        conn.info.latencyMs = Math.max(1, Date.now() - msg.ts);
        conn.info.lastPing = Date.now();
      }
    } else if (msg.type === "SYNC_REQ") {
      const afterLamport = Number.isSafeInteger(msg.afterLamport)
        ? Math.max(0, msg.afterLamport)
        : Number.isSafeInteger(msg.sinceLamport) ? Math.max(0, msg.sinceLamport) : 0;
      const afterOpId = typeof msg.afterOpId === "string" ? msg.afterOpId.slice(0, 100) : "";
      const ops = getOpsPage(afterLamport, afterOpId, SYNC_PAGE_SIZE);
      const last = ops[ops.length - 1];
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: "SYNC_RESP",
          ops,
          hasMore: ops.length === SYNC_PAGE_SIZE,
          nextCursor: last ? { afterLamport: last.lamport_ts, afterOpId: last.op_id } : { afterLamport, afterOpId },
        }));
      }
    } else if (msg.type === "SYNC_RESP") {
      if (!Array.isArray(msg.ops) || msg.ops.length > SYNC_PAGE_SIZE) return;
      for (const op of msg.ops as OpRecord[]) applyRemoteOp(op);
      if (msg.hasMore === true && msg.ops.length > 0 && ws.readyState === WebSocket.OPEN) {
        const last = msg.ops[msg.ops.length - 1] as OpRecord;
        if (Number.isSafeInteger(last.lamport_ts) && typeof last.op_id === "string") {
          ws.send(JSON.stringify({ type: "SYNC_REQ", afterLamport: last.lamport_ts, afterOpId: last.op_id }));
        }
      }
      if (msg.hasMore !== true) checkAndTriggerReplication(this.getConnectedPeers());
    } else if (msg.type === "NEW_OP") {
      if (msg.op) {
        const result = applyRemoteOp(msg.op);
        if (result.applied) checkAndTriggerReplication(this.getConnectedPeers());
      }
    }
  }

  private getConnectionForSocket(ws: WebSocket): PeerConnection | undefined {
    for (const connection of this.connections.values()) {
      if (connection.ws === ws) return connection;
    }
    return undefined;
  }

  public broadcastOp(op: OpRecord) {
    const message = JSON.stringify({ type: "NEW_OP", op });
    for (const connection of this.connections.values()) {
      if (connection.ws.readyState === WebSocket.OPEN) connection.ws.send(message);
    }
  }

  public disconnectPeer(peerId: string) {
    const connection = this.connections.get(peerId);
    if (connection) {
      if (connection.pingTimer) clearInterval(connection.pingTimer);
      this.connections.delete(peerId);
      try { connection.ws.close(); } catch {}
    }
    this.connecting.delete(peerId);
  }

  private cleanupConnection(peerId: string, ws?: WebSocket) {
    const connection = this.connections.get(peerId);
    // A replaced socket's delayed close event must not remove its replacement.
    if (connection && (!ws || connection.ws === ws)) {
      if (connection.pingTimer) clearInterval(connection.pingTimer);
      this.connections.delete(peerId);
    }
  }
}

export const syncManager = new SyncManager();
