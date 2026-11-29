import Database from "better-sqlite3";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";

export interface VaultMeta {
  vaultId: string;
  vaultName: string;
  vaultSecret: string;
  peerId: string;
  peerName: string;
  createdAt: string;
  replicationFactor: number;
  httpPort: number;
  discoveryPort: number;
}

export interface OpRecord {
  op_id: string;
  lamport_ts: number;
  peer_id: string;
  op_type: "FILE_ADD" | "FILE_DELETE" | "PEER_CLAIM" | "PEER_DROP";
  payload: string; // JSON string
  signature: string;
  created_at: string;
}

export interface FileRecord {
  file_id: string;
  name: string;
  size: number;
  mime: string;
  sha256: string;
  author_peer_id: string;
  author_name: string;
  lamport_ts: number;
  created_at: string;
  deleted: number; // 0 or 1
  deleted_at?: string | null;
}

export interface PeerClaim {
  sha256: string;
  peer_id: string;
  peer_name: string;
  updated_at: string;
}

export interface PairCodeRecord {
  code: string;
  vault_token: string;
  created_at: string;
  expires_at: string;
  attempts_left: number;
}

export interface GuestShareRecord {
  token: string;
  file_id: string;
  name: string;
  created_at: string;
  expires_at?: string | null;
}

let dbInstance: Database.Database | null = null;
let currentDataDir = "";

export function getDataDir(): string {
  if (!currentDataDir) {
    currentDataDir = path.resolve(process.env.GHOST_DATA_DIR || "./.ghost-vault-data");
  }
  return currentDataDir;
}

export function initDatabase(customDataDir?: string): Database.Database {
  if (customDataDir) {
    currentDataDir = path.resolve(customDataDir);
  }
  const dataDir = getDataDir();
  fs.mkdirSync(dataDir, { recursive: true });

  const dbPath = path.join(dataDir, "vault.db");
  const db = new Database(dbPath);
  dbInstance = db;

  // Enable WAL mode & high-concurrency pragmas for 20+ simultaneous LAN peers
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 10000"); // 10s wait instead of SQLITE_BUSY
  db.pragma("cache_size = -64000");   // 64MB memory page cache
  db.pragma("mmap_size = 268435456"); // 256MB memory mapped I/O
  db.pragma("temp_store = MEMORY");
  db.pragma("foreign_keys = ON");

  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS op_log (
      op_id TEXT PRIMARY KEY,
      lamport_ts INTEGER NOT NULL,
      peer_id TEXT NOT NULL,
      op_type TEXT NOT NULL,
      payload TEXT NOT NULL,
      signature TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_op_log_lamport ON op_log(lamport_ts);

    CREATE TABLE IF NOT EXISTS files (
      file_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      size INTEGER NOT NULL,
      mime TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      author_peer_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      lamport_ts INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_files_sha256 ON files(sha256);
    CREATE INDEX IF NOT EXISTS idx_files_deleted ON files(deleted);

    CREATE TABLE IF NOT EXISTS peer_claims (
      sha256 TEXT NOT NULL,
      peer_id TEXT NOT NULL,
      peer_name TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (sha256, peer_id)
    );
    CREATE INDEX IF NOT EXISTS idx_peer_claims_sha ON peer_claims(sha256);

    CREATE TABLE IF NOT EXISTS pair_codes (
      code TEXT PRIMARY KEY,
      vault_token TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      attempts_left INTEGER NOT NULL DEFAULT 5
    );

    CREATE TABLE IF NOT EXISTS guest_shares (
      token TEXT PRIMARY KEY,
      file_id TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT
    );
  `);

  bootstrapVaultIdentity(db);
  return db;
}

export function getDatabase(): Database.Database {
  if (!dbInstance) {
    return initDatabase();
  }
  return dbInstance;
}

function bootstrapVaultIdentity(db: Database.Database) {
  const getMeta = db.prepare("SELECT value FROM vault_meta WHERE key = ?");
  const setMeta = db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES (?, ?)");

  const existingVaultId = getMeta.get("vault_id") as { value: string } | undefined;
  if (!existingVaultId) {
    const vaultId = "vault_" + crypto.randomBytes(8).toString("hex");
    const vaultName = process.env.VAULT_NAME || `${os.userInfo().username || "Family"}'s Vault`;
    const vaultSecret = crypto.randomBytes(32).toString("hex");
    const peerId = "peer_" + crypto.randomBytes(6).toString("hex");
    const peerName = process.env.PEER_NAME || `${os.hostname()} (${os.userInfo().username || "Host"})`;
    const createdAt = new Date().toISOString();
    const replicationFactor = "2";
    const httpPort = String(process.env.PORT || 6060);
    const discoveryPort = String(process.env.DISCOVERY_PORT || 41234);

    const insertMany = db.transaction(() => {
      setMeta.run("vault_id", vaultId);
      setMeta.run("vault_name", vaultName);
      setMeta.run("vault_secret", vaultSecret);
      setMeta.run("peer_id", peerId);
      setMeta.run("peer_name", peerName);
      setMeta.run("created_at", createdAt);
      setMeta.run("replication_factor", replicationFactor);
      setMeta.run("http_port", httpPort);
      setMeta.run("discovery_port", discoveryPort);
    });
    insertMany();
  }
}

export function getVaultMeta(): VaultMeta {
  const db = getDatabase();
  const rows = db.prepare("SELECT key, value FROM vault_meta").all() as { key: string; value: string }[];
  const map: Record<string, string> = {};
  for (const r of rows) map[r.key] = r.value;

  return {
    vaultId: map.vault_id || "vault_default",
    vaultName: map.vault_name || "Ghost Vault",
    vaultSecret: map.vault_secret || "secret",
    peerId: map.peer_id || "peer_unknown",
    peerName: map.peer_name || os.hostname(),
    createdAt: map.created_at || new Date().toISOString(),
    replicationFactor: Number(map.replication_factor || 2),
    httpPort: Number(map.http_port || process.env.PORT || 6060),
    discoveryPort: Number(map.discovery_port || 41234)
  };
}

export function setVaultMetaValue(key: string, value: string) {
  const db = getDatabase();
  db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES (?, ?)").run(key, value);
}

export function updateVaultIdentity(params: { vaultId: string; vaultName: string; vaultSecret: string; peerName?: string }) {
  const db = getDatabase();
  const setMeta = db.prepare("INSERT OR REPLACE INTO vault_meta (key, value) VALUES (?, ?)");
  db.transaction(() => {
    setMeta.run("vault_id", params.vaultId);
    setMeta.run("vault_name", params.vaultName);
    setMeta.run("vault_secret", params.vaultSecret);
    if (params.peerName) {
      setMeta.run("peer_name", params.peerName);
    }
  })();
}
