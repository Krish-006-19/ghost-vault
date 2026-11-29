import crypto from "node:crypto";
import { getDatabase, getVaultMeta } from "./db.ts";
import type { OpRecord, FileRecord, PeerClaim } from "./db.ts";
import { hasBlob } from "./cas.ts";

let localLamport = 0;
type OpListener = (op: OpRecord) => void;
const opListeners: Set<OpListener> = new Set();

export function onNewLocalOp(listener: OpListener) {
  opListeners.add(listener);
  return () => opListeners.delete(listener);
}

export function initLamportClock() {
  const db = getDatabase();
  const row = db.prepare("SELECT MAX(lamport_ts) as maxTs FROM op_log").get() as { maxTs: number | null };
  localLamport = row?.maxTs ? row.maxTs : 0;
}

export function getLocalLamport(): number {
  if (localLamport === 0) {
    initLamportClock();
  }
  return localLamport;
}

export function signOp(
  opId: string,
  lamportTs: number,
  peerId: string,
  opType: string,
  payload: string,
  secret: string
): string {
  const data = `${opId}:${lamportTs}:${peerId}:${opType}:${payload}`;
  return crypto.createHmac("sha256", secret).update(data).digest("hex");
}

export function verifyOpSignature(op: OpRecord, secret: string): boolean {
  if (!op || typeof op.op_id !== "string" || op.op_id.length < 4 || op.op_id.length > 128) return false;
  if (!Number.isSafeInteger(op.lamport_ts) || op.lamport_ts < 1) return false;
  if (typeof op.peer_id !== "string" || op.peer_id.length < 4 || op.peer_id.length > 100) return false;
  if (!["FILE_ADD", "FILE_DELETE", "PEER_CLAIM", "PEER_DROP"].includes(op.op_type)) return false;
  if (typeof op.payload !== "string" || op.payload.length > 25 * 1024 * 1024) return false;
  if (typeof op.signature !== "string" || !/^[a-f0-9]{64}$/i.test(op.signature)) return false;
  const expected = signOp(op.op_id, op.lamport_ts, op.peer_id, op.op_type, op.payload, secret);
  const actualBytes = Buffer.from(op.signature, "hex");
  const expectedBytes = Buffer.from(expected, "hex");
  return actualBytes.length === expectedBytes.length && crypto.timingSafeEqual(actualBytes, expectedBytes);
}

export function createFileAddOp(params: {
  fileId?: string;
  name: string;
  size: number;
  mime: string;
  sha256: string;
}): OpRecord {
  const db = getDatabase();
  const meta = getVaultMeta();
  const fileId = params.fileId || "file_" + crypto.randomBytes(8).toString("hex");

  localLamport = Math.max(getLocalLamport(), 0) + 1;
  const opId = "op_" + crypto.randomBytes(12).toString("hex");
  const payloadObj = {
    fileId,
    name: params.name,
    size: params.size,
    mime: params.mime,
    sha256: params.sha256,
    authorPeerId: meta.peerId,
    authorName: meta.peerName,
    createdAt: new Date().toISOString()
  };
  const payloadStr = JSON.stringify(payloadObj);
  const signature = signOp(opId, localLamport, meta.peerId, "FILE_ADD", payloadStr, meta.vaultSecret);
  const now = new Date().toISOString();

  const op: OpRecord = {
    op_id: opId,
    lamport_ts: localLamport,
    peer_id: meta.peerId,
    op_type: "FILE_ADD",
    payload: payloadStr,
    signature,
    created_at: now
  };

  db.transaction(() => {
    // 1. Insert into op_log
    db.prepare(`
      INSERT INTO op_log (op_id, lamport_ts, peer_id, op_type, payload, signature, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(op.op_id, op.lamport_ts, op.peer_id, op.op_type, op.payload, op.signature, op.created_at);

    // 2. Materialize in files table
    db.prepare(`
      INSERT INTO files (file_id, name, size, mime, sha256, author_peer_id, author_name, lamport_ts, created_at, deleted)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      ON CONFLICT(file_id) DO UPDATE SET
        name = excluded.name,
        size = excluded.size,
        mime = excluded.mime,
        sha256 = excluded.sha256,
        lamport_ts = excluded.lamport_ts,
        deleted = 0,
        deleted_at = NULL
      WHERE excluded.lamport_ts >= files.lamport_ts
    `).run(
      payloadObj.fileId,
      payloadObj.name,
      payloadObj.size,
      payloadObj.mime,
      payloadObj.sha256,
      payloadObj.authorPeerId,
      payloadObj.authorName,
      op.lamport_ts,
      payloadObj.createdAt
    );

    // 3. If we have the blob, record our claim
    if (hasBlob(params.sha256)) {
      db.prepare(`
        INSERT OR REPLACE INTO peer_claims (sha256, peer_id, peer_name, updated_at)
        VALUES (?, ?, ?, ?)
      `).run(params.sha256, meta.peerId, meta.peerName, now);
    }
  })();

  // Also issue claim op so other peers know we hold a copy
  claimBlobOp(params.sha256);

  for (const listener of opListeners) {
    try { listener(op); } catch {}
  }
  return op;
}

export function createFileDeleteOp(fileId: string): OpRecord | null {
  const db = getDatabase();
  const meta = getVaultMeta();
  const existing = db.prepare("SELECT * FROM files WHERE file_id = ?").get(fileId) as FileRecord | undefined;
  if (!existing || existing.deleted === 1) return null;

  localLamport = Math.max(getLocalLamport(), existing.lamport_ts) + 1;
  const opId = "op_" + crypto.randomBytes(12).toString("hex");
  const now = new Date().toISOString();
  const payloadObj = { fileId, deletedAt: now };
  const payloadStr = JSON.stringify(payloadObj);
  const signature = signOp(opId, localLamport, meta.peerId, "FILE_DELETE", payloadStr, meta.vaultSecret);

  const op: OpRecord = {
    op_id: opId,
    lamport_ts: localLamport,
    peer_id: meta.peerId,
    op_type: "FILE_DELETE",
    payload: payloadStr,
    signature,
    created_at: now
  };

  db.transaction(() => {
    db.prepare(`
      INSERT INTO op_log (op_id, lamport_ts, peer_id, op_type, payload, signature, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(op.op_id, op.lamport_ts, op.peer_id, op.op_type, op.payload, op.signature, op.created_at);

    db.prepare(`
      UPDATE files SET deleted = 1, deleted_at = ?, lamport_ts = ?
      WHERE file_id = ? AND ? >= lamport_ts
    `).run(now, op.lamport_ts, fileId, op.lamport_ts);
  })();

  for (const listener of opListeners) {
    try { listener(op); } catch {}
  }
  return op;
}

export function claimBlobOp(sha256: string): OpRecord {
  const db = getDatabase();
  const meta = getVaultMeta();
  localLamport = Math.max(getLocalLamport(), 0) + 1;
  const opId = "op_" + crypto.randomBytes(12).toString("hex");
  const now = new Date().toISOString();
  const payloadObj = {
    sha256,
    peerId: meta.peerId,
    peerName: meta.peerName,
    updatedAt: now
  };
  const payloadStr = JSON.stringify(payloadObj);
  const signature = signOp(opId, localLamport, meta.peerId, "PEER_CLAIM", payloadStr, meta.vaultSecret);

  const op: OpRecord = {
    op_id: opId,
    lamport_ts: localLamport,
    peer_id: meta.peerId,
    op_type: "PEER_CLAIM",
    payload: payloadStr,
    signature,
    created_at: now
  };

  db.transaction(() => {
    db.prepare(`
      INSERT INTO op_log (op_id, lamport_ts, peer_id, op_type, payload, signature, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(op.op_id, op.lamport_ts, op.peer_id, op.op_type, op.payload, op.signature, op.created_at);

    db.prepare(`
      INSERT OR REPLACE INTO peer_claims (sha256, peer_id, peer_name, updated_at)
      VALUES (?, ?, ?, ?)
    `).run(sha256, meta.peerId, meta.peerName, now);
  })();

  for (const listener of opListeners) {
    try { listener(op); } catch {}
  }
  return op;
}

export function applyRemoteOp(op: OpRecord): { applied: boolean; reason?: string } {
  const meta = getVaultMeta();

  // Verify the shape and signature before using fields in SQL statements.
  if (!verifyOpSignature(op, meta.vaultSecret)) {
    return { applied: false, reason: "invalid_signature" };
  }

  const db = getDatabase();
  // Idempotency check: Have we already processed this signed operation?
  const existing = db.prepare("SELECT op_id FROM op_log WHERE op_id = ?").get(op.op_id) as { op_id: string } | undefined;
  if (existing) return { applied: false, reason: "already_exists" };

  // Parse before advancing the logical clock so malformed payloads cannot
  // mutate local clock state without being committed to the operation log.
  let payload: any;
  try {
    payload = JSON.parse(op.payload);
  } catch {
    return { applied: false, reason: "invalid_payload" };
  }

  try {
    db.transaction(() => {
      db.prepare(`
        INSERT INTO op_log (op_id, lamport_ts, peer_id, op_type, payload, signature, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(op.op_id, op.lamport_ts, op.peer_id, op.op_type, op.payload, op.signature, op.created_at);

      if (op.op_type === "FILE_ADD") {
        db.prepare(`
          INSERT INTO files (file_id, name, size, mime, sha256, author_peer_id, author_name, lamport_ts, created_at, deleted)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
          ON CONFLICT(file_id) DO UPDATE SET
            name = excluded.name,
            size = excluded.size,
            mime = excluded.mime,
            sha256 = excluded.sha256,
            lamport_ts = excluded.lamport_ts,
            deleted = 0,
            deleted_at = NULL
          WHERE excluded.lamport_ts >= files.lamport_ts
        `).run(
          payload.fileId,
          payload.name,
          payload.size,
          payload.mime,
          payload.sha256,
          payload.authorPeerId,
          payload.authorName || "Peer",
          op.lamport_ts,
          payload.createdAt || op.created_at
        );
      } else if (op.op_type === "FILE_DELETE") {
        db.prepare(`
          UPDATE files SET deleted = 1, deleted_at = ?, lamport_ts = ?
          WHERE file_id = ? AND ? >= lamport_ts
        `).run(payload.deletedAt || op.created_at, op.lamport_ts, payload.fileId, op.lamport_ts);
      } else if (op.op_type === "PEER_CLAIM") {
        db.prepare(`
          INSERT OR REPLACE INTO peer_claims (sha256, peer_id, peer_name, updated_at)
          VALUES (?, ?, ?, ?)
        `).run(payload.sha256, payload.peerId, payload.peerName || "Peer", payload.updatedAt || op.created_at);
      } else if (op.op_type === "PEER_DROP") {
        db.prepare(`
          DELETE FROM peer_claims WHERE sha256 = ? AND peer_id = ?
        `).run(payload.sha256, payload.peerId);
      }
    })();

    localLamport = Math.max(getLocalLamport(), op.lamport_ts) + 1;
    return { applied: true };
  } catch (err) {
    return { applied: false, reason: (err as Error).message };
  }
}

export function getOpsPage(afterLamport = 0, afterOpId = "", limit = 500): OpRecord[] {
  const db = getDatabase();
  const safeLamport = Number.isSafeInteger(afterLamport) && afterLamport >= 0 ? afterLamport : 0;
  const safeOpId = typeof afterOpId === "string" ? afterOpId.slice(0, 100) : "";
  const safeLimit = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 500;
  return db.prepare(`
    SELECT * FROM op_log
    WHERE lamport_ts > ? OR (lamport_ts = ? AND op_id > ?)
    ORDER BY lamport_ts ASC, op_id ASC
    LIMIT ?
  `).all(safeLamport, safeLamport, safeOpId, safeLimit) as OpRecord[];
}

// Backward-compatible Lamport-only helper used by older callers.
export function getOpsSince(sinceLamport: number, limit = 500): OpRecord[] {
  return getOpsPage(sinceLamport, "", limit);
}

export function getAllOps(limit = 100): OpRecord[] {
  const db = getDatabase();
  return db.prepare(`
    SELECT * FROM op_log
    ORDER BY lamport_ts DESC
    LIMIT ?
  `).all(limit) as OpRecord[];
}

export function getOpCount(): number {
  const db = getDatabase();
  const row = db.prepare("SELECT COUNT(*) as count FROM op_log").get() as { count: number };
  return row ? row.count : 0;
}
