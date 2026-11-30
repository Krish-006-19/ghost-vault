import express from "express";
import type { Request, Response } from "express";
import http from "node:http";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";
import mime from "mime-types";

import {
  initDatabase,
  getVaultMeta,
  getDatabase
} from "./db.ts";
import type { FileRecord } from "./db.ts";
import { getCasDir, computeFileHashAndStore, streamBlob, hasBlob } from "./cas.ts";
import {
  initLamportClock,
  createFileAddOp,
  createFileDeleteOp,
  getOpCount,
  getLocalLamport
} from "./oplog.ts";
import { createBrowserSession, createBrowserSessionCookie, dashboardSessionGuard, sameOriginBrowserRequest, DASHBOARD_COOKIE, browserSessionMaxAgeSeconds } from "./dashboard-auth.ts";
import { isPrivateIPv4 } from "./lan-network.ts";

const app = express();
const server = http.createServer(app);

const PORT = Number(process.env.PORT || 6060);
const HOST = process.env.HOST || "0.0.0.0";

function getLanAddresses(): string[] {
  const addresses = new Set<string>();
  for (const interfaces of Object.values(os.networkInterfaces())) {
    for (const item of interfaces || []) {
      if (item.family === "IPv4" && !item.internal && !item.address.startsWith("169.254.")) addresses.add(item.address);
    }
  }
  return Array.from(addresses);
}

// Initialize the single-host vault storage.
initDatabase();
initLamportClock();
const casDir = getCasDir();

// Upload configuration
const tempUploadDir = path.join(path.dirname(casDir), "temp-uploads");
fs.mkdirSync(tempUploadDir, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, tempUploadDir),
    filename: (_req, _file, cb) => cb(null, `up_${Date.now()}_${crypto.randomBytes(8).toString("hex")}`)
  }),
  limits: { fileSize: 10 * 1024 * 1024 * 1024, files: 500 } // up to 10GB per file
});

app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
  next();
});
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: false, limit: "4kb" }));

const LAN_ACCESS_CODE = String(process.env.GHOST_LAN_ACCESS_CODE || crypto.randomInt(0, 100_000_000).toString().padStart(8, "0"));
const DASHBOARD_SESSION_SECRET = String(process.env.GHOST_DASHBOARD_SESSION_SECRET || getVaultMeta().vaultSecret);
const accessAttempts = new Map<string, { startedAt: number; count: number }>();

function checkBrowserAccessCode(req: Request, res: Response): { deviceName: string } | null {
  const address = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const bucket = accessAttempts.get(address);
  if (bucket && now - bucket.startedAt < 60_000 && bucket.count >= 6) {
    res.setHeader("Retry-After", "60");
    res.status(429);
    return null;
  }

  const supplied = String(req.body?.code || "").replace(/\s+/g, "");
  const expected = Buffer.from(LAN_ACCESS_CODE, "utf8");
  const actual = Buffer.from(supplied, "utf8");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    if (!bucket || now - bucket.startedAt >= 60_000) accessAttempts.set(address, { startedAt: now, count: 1 });
    else bucket.count += 1;
    res.status(401);
    return null;
  }

  // Count failed PIN guesses, not successful family devices. This matters on
  // Docker Desktop where multiple LAN clients can appear behind one gateway IP.
  accessAttempts.delete(address);
  return { deviceName: String(req.body?.deviceName || "Family browser").trim().slice(0, 64) || "Family browser" };
}

function setBrowserSessionCookie(res: Response, deviceName: string) {
  // Lax first-party cookies also work for a top-level form POST from mobile Safari.
  res.setHeader("Set-Cookie", createBrowserSessionCookie(DASHBOARD_SESSION_SECRET, deviceName));
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
}

// Primary mobile path: a normal top-level browser form POST. Some mobile
// browsers/webviews handle Set-Cookie from a fetch POST less consistently than
// a first-party navigation. Redirecting also removes the access code from the
// address bar and avoids keeping it in the page URL/history.
app.post("/access/connect", sameOriginBrowserRequest, (req, res) => {
  const access = checkBrowserAccessCode(req, res);
  if (!access) {
    const reason = res.statusCode === 429 ? "rate" : "invalid";
    return res.redirect(303, `/?access_error=${reason}`);
  }
  setBrowserSessionCookie(res, access.deviceName);
  res.redirect(303, "/");
});

// JSON endpoint retained for programmatic clients and compatibility.
app.post("/api/access/claim", sameOriginBrowserRequest, (req, res) => {
  const clientAddress = String(req.socket.remoteAddress || "unknown");
  console.info(`[ACCESS] Browser PIN request received from ${clientAddress}.`);
  const access = checkBrowserAccessCode(req, res);
  if (!access) {
    const status = res.statusCode === 429 ? 429 : 401;
    console.warn(`[ACCESS] Browser PIN request rejected (${status}) from ${clientAddress}.`);
    return res.status(status).json({ error: status === 429
      ? "Too many access-code attempts. Wait one minute and try again."
      : "That access code is incorrect. Check the host PC's Control Panel." });
  }
  console.info(`[ACCESS] Browser PIN accepted for ${access.deviceName} from ${clientAddress}.`);
  // Return a signed token as a tab-scoped fallback. The HttpOnly cookie remains
  // the preferred credential; the token avoids a hard dependency on mobile
  // browsers accepting cookies for local HTTP/IP-address origins.
  const sessionToken = createBrowserSession(DASHBOARD_SESSION_SECRET, access.deviceName);
  setBrowserSessionCookie(res, access.deviceName);
  res.json({ success: true, deviceName: access.deviceName, expiresInSeconds: browserSessionMaxAgeSeconds, sessionToken });
});

app.post("/api/access/logout", sameOriginBrowserRequest, (_req, res) => {
  res.setHeader("Set-Cookie", `${DASHBOARD_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`);
  res.json({ success: true });
});

// Dashboard APIs require a signed browser session for all non-host devices.
app.use("/api", sameOriginBrowserRequest, (req, res, next) => {
  if (req.path === "/access/claim" || req.path === "/access/logout") return next();
  return dashboardSessionGuard(DASHBOARD_SESSION_SECRET)(req, res, next);
});

// The mobile browser calls this immediately after the code exchange. It proves
// that the browser accepted and returned the session cookie before the UI
// dismisses the access screen.
app.get("/api/access/session", (_req, res) => {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.json({ success: true, authenticated: true });
});

function safeName(name: string) {
  return path.basename(name).replace(/[\\/:*?"<>|\\x00-\\x1f]/g, "_").slice(0, 200) || "file";
}

// -----------------------------------------------------------------------------
// API Endpoints
// -----------------------------------------------------------------------------

// The supervisor publishes the private LAN address detected on the host.
// An empty address clears stale data after the host disconnects from its LAN.
app.post("/api/settings/public-address", (req, res) => {
  const address = typeof req.body?.address === "string" ? req.body.address.trim() : "";
  if (address && !isPrivateIPv4(address)) {
    return res.status(400).json({ error: "A private LAN IPv4 address is required." });
  }
  process.env.GHOST_PUBLIC_ADDRESS = address;
  res.json({ success: true, address, available: Boolean(address) });
});

// 1. Single-host vault status. Browser devices are clients, not storage peers.
app.get("/api/status", (_req, res) => {
  const meta = getVaultMeta();
  const db = getDatabase();
  const totals = db.prepare("SELECT COUNT(*) AS totalFiles, COALESCE(SUM(size), 0) AS totalBytes FROM files WHERE deleted = 0").get() as { totalFiles: number; totalBytes: number };
  res.json({
    port: meta.httpPort,
    host: HOST,
    addresses: process.env.GHOST_DOCKERIZED === "1"
      ? (process.env.GHOST_PUBLIC_ADDRESS ? [String(process.env.GHOST_PUBLIC_ADDRESS)] : [])
      : process.env.GHOST_PUBLIC_ADDRESS
        ? [String(process.env.GHOST_PUBLIC_ADDRESS), ...getLanAddresses().filter(address => address !== process.env.GHOST_PUBLIC_ADDRESS)]
        : getLanAddresses(),
    vault: {
      vaultId: meta.vaultId,
      vaultName: meta.vaultName,
      peerId: meta.peerId,
      peerName: meta.peerName,
      createdAt: meta.createdAt,
      replicationFactor: 1
    },
    opCount: getOpCount(),
    lamport: getLocalLamport(),
    peers: [],
    discoveredPeers: [],
    householdPeers: [],
    durabilitySummary: {
      targetFactor: 1,
      totalFiles: totals.totalFiles,
      totalBytes: totals.totalBytes,
      fullyReplicatedFiles: totals.totalFiles,
      degradedFiles: 0,
      localOnlyFiles: 0,
      healthPercent: 100,
      humanSummary: totals.totalFiles ? `${totals.totalFiles} file(s) stored on this host.` : "Vault is empty."
    }
  });
});

// 2. Files stored on this host's persistent volume.
app.get("/api/files", (_req, res) => {
  const db = getDatabase();
  const rows = db.prepare("SELECT * FROM files WHERE deleted = 0 ORDER BY created_at DESC").all() as FileRecord[];
  res.json({ files: rows.map(file => ({
    fileId: file.file_id,
    name: file.name,
    size: file.size,
    mime: file.mime,
    sha256: file.sha256,
    targetReplicas: 1,
    totalClaims: 1,
    onlineClaims: 1,
    hasLocalCopy: hasBlob(file.sha256),
    status: "safe",
    statusMessage: "Stored on the host PC's persistent vault volume.",
    holdingPeers: []
  })) });
});

// 3. Upload File(s)
app.post("/api/upload", upload.array("files", 100), async (req, res) => {
  const incoming = (req.files || []) as Express.Multer.File[];
  if (!incoming.length) {
    return res.status(400).json({ error: "No files provided in upload request." });
  }

  const addedFiles: any[] = [];

  for (const file of incoming) {
    try {
      const { sha256, size } = await computeFileHashAndStore(file.path);
      const filename = safeName(file.originalname);
      const mimeType = String(mime.lookup(filename) || file.mimetype || "application/octet-stream");

      const op = createFileAddOp({
        name: filename,
        size,
        mime: mimeType,
        sha256
      });

      const payload = JSON.parse(op.payload);
      addedFiles.push(payload);
    } catch (err) {
      console.error("[Upload] Error processing file:", err);
      try { fs.unlinkSync(file.path); } catch {}
    }
  }

  res.json({
    success: true,
    count: addedFiles.length,
    files: addedFiles
  });
});

// 4. Delete File (Op-log Tombstone)
app.delete("/api/files/:id", (req, res) => {
  const op = createFileDeleteOp(req.params.id);
  if (!op) {
    return res.status(404).json({ error: "File not found or already deleted." });
  }
  res.json({ success: true, opId: op.op_id });
});

// 5. Raw CAS Blob Stream (Used by peers for replication and media streaming)
app.get("/api/cas/:hash", (req, res) => {
  const hash = req.params.hash;
  if (!hasBlob(hash)) {
    return res.status(404).json({ error: "Content blob not found in local CAS storage." });
  }
  streamBlob(req, res, hash, "application/octet-stream");
});

// 6. File Media Streaming / Download by File ID
app.get("/api/files/:id/stream", (req, res) => {
  const db = getDatabase();
  const file = db.prepare("SELECT * FROM files WHERE file_id = ? AND deleted = 0").get(req.params.id) as FileRecord | undefined;
  if (!file) {
    return res.status(404).json({ error: "File not found." });
  }

  if (!hasBlob(file.sha256)) {
    return res.status(404).json({ error: "File content is not present on the host PC." });
  }

  const asDownload = req.query.download === "true";
  streamBlob(req, res, file.sha256, file.mime, file.name, asDownload);
});

// Serve Vite production build if exists
const distPath = path.resolve("dist");
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath, { index: false, maxAge: "1h" }));
  app.use((req, res, next) => {
    if (req.path.startsWith("/api")) return next();
    res.sendFile(path.join(distPath, "index.html"));
  });
}

let shuttingDown = false;
async function gracefulShutdown(reason: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Shutdown] ${reason}; closing HTTP and SQLite.`);
  await new Promise<void>(resolve => {
    if (!server.listening) return resolve();
    server.close(() => resolve());
    server.closeIdleConnections?.();
  });
  try {
    const db = getDatabase();
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close();
  } catch (error) {
    console.error(`[Shutdown] SQLite close warning: ${(error as Error).message}`);
  }
}
process.once("SIGTERM", () => { void gracefulShutdown("SIGTERM").finally(() => process.exit(0)); });
process.once("SIGINT", () => { void gracefulShutdown("SIGINT").finally(() => process.exit(0)); });

// Start HTTP Server
server.listen(PORT, HOST, () => {
  const meta = getVaultMeta();
  console.log(`\n======================================================`);
  console.log(` 👻 GHOST VAULT — Household LAN Local-First Vault`);
  console.log(`======================================================`);
  console.log(` Vault ID:         ${meta.vaultId}`);
  console.log(` Vault Name:       ${meta.vaultName}`);
  console.log(` Host Device:      ${meta.peerName}`);
  console.log(` Local Dashboard:  http://localhost:${PORT}`);
  console.log(` LAN Addresses:    ${getLanAddresses().map(ip => `http://${ip}:${PORT}`).join(", ")}`);
  console.log(` Browser Access:   ${LAN_ACCESS_CODE} (share only with trusted household devices)`);
  console.log(`======================================================\n`);
});

export { app, server };
