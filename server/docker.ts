import { execFile, spawn } from "node:child_process";
import net from "node:net";
import crypto from "node:crypto";
import { getDatabase } from "./db.ts";

// -----------------------------------------------------------------------------
// Docker Deployment Manager
//
// Talks to the local Docker CLI with child processes. Two safety rules hold
// everywhere in this file:
//   1. Commands run through execFile/spawn with an argument ARRAY, never a shell
//      string, so user input can never be interpreted as shell syntax.
//   2. Users can only choose an image, two ports, env vars and two toggles.
//      Flags like --privileged, --volume or --network are never built from input.
// -----------------------------------------------------------------------------

export type DockerErrorCode = "NOT_INSTALLED" | "NOT_RUNNING" | "INVALID" | "NOT_FOUND" | "CONFLICT" | "FAILED";

export class DockerError extends Error {
  code: DockerErrorCode;
  constructor(code: DockerErrorCode, message: string) {
    super(message);
    this.name = "DockerError";
    this.code = code;
  }
}

export interface DockerApp {
  id: string;
  container: string;
  image: string;
  hostPort: number;
  containerPort: number;
  env: string[];
  exposeLan: boolean;
  autoUpdate: boolean;
  updateEveryHours: number;
  createdAt: string;
  lastCheckedAt: string | null;
}

export interface DeployRequest {
  image: string;
  hostPort: number;
  containerPort: number;
  env: string[];
  exposeLan: boolean;
  autoUpdate: boolean;
  updateEveryHours: number;
}

export type LogFn = (line: string) => void;

// -----------------------------------------------------------------------------
// Process layer (swappable so tests can run without a real Docker install)
// -----------------------------------------------------------------------------

export interface DockerExec {
  run(args: string[], timeoutMs?: number): Promise<{ stdout: string; stderr: string }>;
  stream(args: string[], onLine: LogFn, timeoutMs?: number): { done: Promise<number>; kill: () => void };
}

const BIN = process.env.DOCKER_BIN || "docker";

export function explainDockerFailure(stderr: string, fallback = "Docker reported an error."): DockerError {
  const text = stderr.trim();
  const lines = text.split(/\r?\n/).filter(Boolean);
  const line = lines.find((l) => /error|denied|not found|unable|cannot|no such/i.test(l)) ?? lines[0] ?? fallback;

  if (/ENOENT|executable file not found|is not recognized|spawn docker/i.test(text)) {
    return new DockerError("NOT_INSTALLED", "Docker isn't installed, or isn't on your PATH. Install Docker Desktop, then reopen this app.");
  }
  if (/cannot connect to the docker daemon|error during connect|is the docker daemon running|docker_engine|dockerDesktopLinuxEngine|failed to connect to the docker api/i.test(text)) {
    return new DockerError("NOT_RUNNING", "Docker is installed but not running. Start Docker Desktop, wait for it to say it's running, then try again.");
  }
  if (/no such (container|object)/i.test(text)) {
    return new DockerError("NOT_FOUND", "That container no longer exists.");
  }
  if (/port is already allocated|address already in use|bind for .* failed/i.test(text)) {
    return new DockerError("CONFLICT", "That port is already in use by another program. Pick a different port.");
  }
  if (/pull access denied|repository does not exist|manifest unknown|not found: manifest|requested access to the resource is denied/i.test(text)) {
    return new DockerError("FAILED", "Docker Hub couldn't find that image. Check the name (for example username/app:tag) and that the repository is public.");
  }
  if (/toomanyrequests|rate limit/i.test(text)) {
    return new DockerError("FAILED", "Docker Hub's download limit was reached. Run `docker login` once or try again later.");
  }
  if (/no matching manifest|exec format error/i.test(text)) {
    return new DockerError("FAILED", "This image wasn't built for your computer's CPU type (amd64 or arm64).");
  }
  if (/timed? ?out|timeout/i.test(text)) {
    return new DockerError("FAILED", "Docker took too long to respond. Check the network connection and Docker Desktop, then retry.");
  }
  return new DockerError("FAILED", line);
}

const realExec: DockerExec = {
  run(args, timeoutMs = 120_000) {
    return new Promise((resolve, reject) => {
      execFile(BIN, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        if (!err) return resolve({ stdout: String(stdout), stderr: String(stderr) });
        const code = (err as NodeJS.ErrnoException).code;
        const text = code === "ENOENT" ? "ENOENT" : String(stderr || err.message);
        reject(explainDockerFailure(text));
      });
    });
  },

  stream(args, onLine, timeoutMs = 0) {
    const child = spawn(BIN, args, { windowsHide: true });
    const pending = { out: "", err: "" };
    let settled = false;
    let timeout: NodeJS.Timeout | null = null;

    const safeLog = (line: string) => {
      try { onLine(line); } catch { /* a disconnected browser must not break Docker */ }
    };
    const flush = () => {
      for (const key of ["out", "err"] as const) {
        if (pending[key].trim()) safeLog(pending[key]);
        pending[key] = "";
      }
    };
    const finish = (code: number, resolve: (code: number) => void) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      flush();
      resolve(code);
    };
    const feed = (key: "out" | "err") => (chunk: Buffer) => {
      pending[key] += chunk.toString("utf8");
      const parts = pending[key].split(/\r\n|\n|\r/);
      pending[key] = parts.pop() ?? "";
      for (const part of parts) if (part.trim()) safeLog(part);
    };
    child.stdout.on("data", feed("out"));
    child.stderr.on("data", feed("err"));

    const done = new Promise<number>((resolve) => {
      if (timeoutMs > 0) {
        timeout = setTimeout(() => {
          safeLog("Docker command timed out.");
          child.kill();
          finish(124, resolve);
        }, timeoutMs);
        timeout.unref();
      }
      child.on("error", (e) => {
        safeLog((e as NodeJS.ErrnoException).code === "ENOENT" ? "ENOENT: docker executable not found" : e.message);
        finish(127, resolve);
      });
      child.on("close", (code) => finish(code ?? 1, resolve));
    });
    return { done, kill: () => child.kill() };
  },
};

let exec: DockerExec = realExec;
export function setDockerExec(custom: DockerExec | null) {
  exec = custom ?? realExec;
}

let startupCheckMs = 1500;
export function setStartupCheckDelay(ms: number) {
  startupCheckMs = ms;
}

// -----------------------------------------------------------------------------
// Input validation
// -----------------------------------------------------------------------------

const NAME_PART = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const LABEL = "[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?";
// A registry host is only recognised when it has a dot or a port (or is "localhost"),
// the same rule Docker uses. So "Username/app" is rejected instead of being read as a host.
const DOMAIN = `(?:${LABEL}(?:\\.${LABEL})+(?::[0-9]+)?|${LABEL}:[0-9]+|localhost)`;
const IMAGE_RE = new RegExp(`^(?:${DOMAIN}/)?${NAME_PART}(?:/${NAME_PART})*(?::[\\w][\\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$`);

export function normalizeImage(input: string): string {
  const image = input.trim();
  if (!image) throw new DockerError("INVALID", "Enter a Docker Hub image name, for example nginx:alpine or username/my-app.");
  if (image.length > 255 || image.startsWith("-") || !IMAGE_RE.test(image)) {
    throw new DockerError("INVALID", "That doesn't look like a valid image name. Use the form username/app or username/app:tag, in lowercase.");
  }
  const lastSegment = image.slice(image.lastIndexOf("/") + 1);
  const hasTagOrDigest = lastSegment.includes(":") || image.includes("@");
  return hasTagOrDigest ? image : `${image}:latest`;
}

function toPort(value: unknown, label: string): number {
  const n = typeof value === "string" ? Number(value.trim()) : Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new DockerError("INVALID", `${label} must be a whole number from 1 to 65535.`);
  }
  return n;
}

function parseEnv(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(/\r?\n/) : [];
  const lines = raw.map((l) => String(l).trim()).filter(Boolean);
  if (lines.length > 50) throw new DockerError("INVALID", "You can set at most 50 environment variables.");
  for (const l of lines) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*=[^\0\r\n]*$/.test(l)) {
      throw new DockerError("INVALID", `Environment variable "${l.slice(0, 40)}" must look like NAME=value.`);
    }
  }
  return lines;
}

export function parseDeployRequest(body: any): DeployRequest {
  const image = normalizeImage(String(body?.image ?? ""));
  const hostPort = toPort(body?.hostPort, "The port on this computer");
  const containerPort =
    body?.containerPort === undefined || body?.containerPort === "" ? 80 : toPort(body.containerPort, "The port inside the app");
  const every = Math.round(Number(body?.updateEveryHours ?? 24));
  return {
    image,
    hostPort,
    containerPort,
    env: parseEnv(body?.env),
    exposeLan: body?.exposeLan === true,
    autoUpdate: body?.autoUpdate === true,
    updateEveryHours: Number.isFinite(every) ? Math.min(Math.max(every, 1), 720) : 24,
  };
}

// -----------------------------------------------------------------------------
// Storage (tables live in the vault's SQLite file but are never replicated)
// -----------------------------------------------------------------------------

let readyDb: unknown = null;
function db() {
  const d = getDatabase();
  if (readyDb !== d) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS docker_apps (
        id TEXT PRIMARY KEY,
        container TEXT NOT NULL UNIQUE,
        image TEXT NOT NULL,
        host_port INTEGER NOT NULL,
        container_port INTEGER NOT NULL,
        env_json TEXT NOT NULL DEFAULT '[]',
        expose_lan INTEGER NOT NULL DEFAULT 0,
        auto_update INTEGER NOT NULL DEFAULT 0,
        update_every_hours INTEGER NOT NULL DEFAULT 24,
        created_at TEXT NOT NULL,
        last_checked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS docker_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        app_id TEXT NOT NULL,
        image TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        ok INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
    `);
    readyDb = d;
  }
  return d;
}

function rowToApp(r: any): DockerApp {
  return {
    id: r.id,
    container: r.container,
    image: r.image,
    hostPort: r.host_port,
    containerPort: r.container_port,
    env: (() => {
      try {
        const parsed = JSON.parse(r.env_json || "[]");
        return Array.isArray(parsed) ? parsed.filter((v: unknown): v is string => typeof v === "string") : [];
      } catch {
        return [];
      }
    })(),
    exposeLan: !!r.expose_lan,
    autoUpdate: !!r.auto_update,
    updateEveryHours: r.update_every_hours,
    createdAt: r.created_at,
    lastCheckedAt: r.last_checked_at ?? null,
  };
}

export function getApp(id: string): DockerApp {
  const row = db().prepare("SELECT * FROM docker_apps WHERE id = ?").get(id);
  if (!row) throw new DockerError("NOT_FOUND", "That app isn't in your list anymore.");
  return rowToApp(row);
}

function record(app: Pick<DockerApp, "id" | "image">, action: string, detail = "", ok = true) {
  db()
    .prepare("INSERT INTO docker_history (app_id, image, action, detail, ok, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(app.id, app.image, action, detail.slice(0, 500), ok ? 1 : 0, new Date().toISOString());
}

export function history(limit = 50) {
  const requested = Number.isFinite(limit) ? Math.trunc(limit) : 50;
  const rows = db().prepare("SELECT * FROM docker_history ORDER BY id DESC LIMIT ?").all(Math.min(Math.max(requested, 1), 200)) as any[];
  return rows.map((r) => ({ id: r.id, appId: r.app_id, image: r.image, action: r.action, detail: r.detail, ok: !!r.ok, createdAt: r.created_at }));
}

// One action at a time per app, so a double-click can't start two updates.
const busy = new Set<string>();
// Reserve host ports while the pull/run job is in flight. The DB row is only
// written after this reservation, so concurrent Deploy clicks cannot pass the
// same asynchronous availability check and race each other.
const deployingPorts = new Set<number>();
export async function withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  if (busy.has(id)) throw new DockerError("CONFLICT", "Another action is already running for this app. Wait for it to finish.");
  busy.add(id);
  try {
    return await fn();
  } finally {
    busy.delete(id);
  }
}

// -----------------------------------------------------------------------------
// Docker status, ports
// -----------------------------------------------------------------------------

export async function dockerStatus() {
  try {
    const { stdout } = await exec.run(["version", "--format", "{{.Server.Version}}"], 8000);
    return { installed: true, running: true, version: stdout.trim(), message: "" };
  } catch (e) {
    const err = e instanceof DockerError ? e : explainDockerFailure(String(e));
    return { installed: err.code !== "NOT_INSTALLED", running: false, version: "", message: err.message };
  }
}

async function requireDocker() {
  const s = await dockerStatus();
  if (!s.running) throw new DockerError(s.installed ? "NOT_RUNNING" : "NOT_INSTALLED", s.message);
}

function osPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", (e: NodeJS.ErrnoException) => {
      // EACCES means this process cannot probe a privileged port; Docker may
      // still be allowed to publish it, so let the daemon make the final call.
      resolve(e.code === "EACCES");
    });
    s.listen(port, "0.0.0.0", () => s.close(() => resolve(true)));
  });
}

async function publishedDockerPorts(): Promise<Set<number>> {
  const ports = new Set<number>();
  try {
    const { stdout } = await exec.run(["ps", "--format", "{{.Ports}}"], 10_000);
    for (const m of stdout.matchAll(/:(\d+)->/g)) ports.add(Number(m[1]));
  } catch {
    /* Docker down: the OS check below still works */
  }
  return ports;
}

export async function checkPort(port: number, ignoreAppId = ""): Promise<{ available: boolean; reason?: string; suggestion?: number }> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { available: false, reason: "Ports are whole numbers from 1 to 65535." };
  }
  const dockerPorts = await publishedDockerPorts();
  const reserved = new Map<number, string>([
    [Number(process.env.PORT || 6060), "Ghost Vault itself"],
    [Number(process.env.DISCOVERY_PORT || 41234), "Ghost Vault's device discovery"],
  ]);

  const problem = async (p: number): Promise<string | null> => {
    if (reserved.has(p)) return `Port ${p} is used by ${reserved.get(p)}.`;
    const mine = db().prepare("SELECT image FROM docker_apps WHERE host_port = ? AND id != ?").get(p, ignoreAppId) as { image: string } | undefined;
    if (mine) return `Port ${p} is already used by your app ${mine.image}.`;
    if (dockerPorts.has(p)) return `Another Docker container is already using port ${p}.`;
    if (!(await osPortFree(p))) return `Another program on this computer is already using port ${p}.`;
    return null;
  };

  const reason = await problem(port);
  if (!reason) return { available: true };
  for (let p = port + 1; p <= Math.min(port + 100, 65535); p++) {
    if (!(await problem(p))) return { available: false, reason, suggestion: p };
  }
  return { available: false, reason };
}

// -----------------------------------------------------------------------------
// Container operations
// -----------------------------------------------------------------------------

function slug(image: string) {
  const name = image.split("@")[0].split("/").pop()!.split(":")[0].toLowerCase();
  const cleaned = name.replace(/[^a-z0-9_.-]/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 30);
  return cleaned || "app";
}

async function runContainer(app: DockerApp) {
  const bind = app.exposeLan ? "" : "127.0.0.1:"; // localhost-only unless the user opts in
  const args = [
    "run", "-d",
    "--name", app.container,
    "--restart", "unless-stopped",
    "--label", "ghostvault.managed=true",
    "--label", `ghostvault.id=${app.id}`,
    "-p", `${bind}${app.hostPort}:${app.containerPort}`,
  ];
  for (const e of app.env) args.push("-e", e);
  args.push(app.image);
  await exec.run(args, 60_000);
}

async function verifyStarted(app: DockerApp) {
  if (startupCheckMs > 0) await new Promise((r) => setTimeout(r, startupCheckMs));
  const { stdout } = await exec.run(["inspect", "--format", "{{.State.Running}}", app.container], 10_000);
  if (stdout.trim() !== "true") {
    throw new DockerError("FAILED", "The app started and then stopped right away. Open Logs to see why.");
  }
}

async function pullStreaming(image: string, log: LogFn) {
  // Docker emits a lot of progress lines for large images. Keep diagnostics
  // bounded while still preserving the tail where the actual error appears.
  const seen: string[] = [];
  const handle = exec.stream(["pull", image], (l) => {
    seen.push(l);
    if (seen.length > 120) seen.shift();
    log(l);
  }, 30 * 60_000);
  const code = await handle.done;
  if (code !== 0) throw explainDockerFailure(seen.join("\n"), "Couldn't download that image.");
}

async function imageId(ref: string): Promise<string | null> {
  try {
    const { stdout } = await exec.run(["image", "inspect", "--format", "{{.Id}}", ref], 10_000);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function containerImageId(container: string): Promise<string | null> {
  try {
    const { stdout } = await exec.run(["inspect", "--format", "{{.Image}}", container], 10_000);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

const isNotFound = (e: unknown) => e instanceof DockerError && e.code === "NOT_FOUND";

export async function pullOnly(image: string, log: LogFn) {
  const ref = normalizeImage(image);
  await requireDocker();
  log(`Downloading ${ref} from Docker Hub…`);
  await pullStreaming(ref, log);
  log("Download complete.");
}

export async function deploy(input: DeployRequest, log: LogFn): Promise<DockerApp> {
  // Validate again at the service boundary: deploy() is exported and must not
  // rely on callers having used the HTTP route parser first.
  const req = parseDeployRequest(input);
  if (deployingPorts.has(req.hostPort)) {
    throw new DockerError("CONFLICT", `Port ${req.hostPort} is already being used by another deployment.`);
  }
  deployingPorts.add(req.hostPort);

  try {
    await requireDocker();
    const port = await checkPort(req.hostPort);
    if (!port.available) {
      throw new DockerError("CONFLICT", `${port.reason}${port.suggestion ? ` Port ${port.suggestion} is free.` : ""}`);
    }

    const id = crypto.randomBytes(4).toString("hex");
    const app: DockerApp = {
      id,
      container: `gv-${slug(req.image)}-${id}`,
      image: req.image,
      hostPort: req.hostPort,
      containerPort: req.containerPort,
      env: req.env,
      exposeLan: req.exposeLan,
      autoUpdate: req.autoUpdate,
      updateEveryHours: req.updateEveryHours,
      createdAt: new Date().toISOString(),
      lastCheckedAt: new Date().toISOString(),
    };

    db()
      .prepare(
        `INSERT INTO docker_apps (id, container, image, host_port, container_port, env_json, expose_lan, auto_update, update_every_hours, created_at, last_checked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(app.id, app.container, app.image, app.hostPort, app.containerPort, JSON.stringify(app.env), app.exposeLan ? 1 : 0, app.autoUpdate ? 1 : 0, app.updateEveryHours, app.createdAt, app.lastCheckedAt);

    let stage: "pull" | "run" | "verify" = "pull";
    try {
      log(`Downloading ${app.image} from Docker Hub…`);
      await pullStreaming(app.image, log);
      stage = "run";
      log("Starting the app…");
      await runContainer(app);
      stage = "verify";
      await verifyStarted(app);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      record(app, "deploy", msg, false);
      // Keep the row only after Docker has created a container. That allows the
      // user to inspect logs and explicitly remove a container that exits early.
      if (stage !== "verify") db().prepare("DELETE FROM docker_apps WHERE id = ?").run(app.id);
      throw e;
    }
    record(app, "deploy", `${app.exposeLan ? "LAN" : "localhost"}:${app.hostPort}`);
    log(app.exposeLan
      ? `Done. Open http://localhost:${app.hostPort} here, or use this computer's Wi-Fi address on another device.`
      : `Done. Open http://localhost:${app.hostPort}`);
    return app;
  } finally {
    deployingPorts.delete(req.hostPort);
  }
}

export async function lifecycle(id: string, action: "start" | "stop" | "restart") {
  const app = getApp(id);
  try {
    if (action === "start") {
      try {
        await exec.run(["start", app.container], 60_000);
      } catch (e) {
        if (!isNotFound(e)) throw e;
        // The user may have removed the container directly from Docker Desktop.
        // Recreate it from the saved app settings rather than leaving a dead card.
        await runContainer(app);
      }
      await verifyStarted(app);
    } else {
      await exec.run([action, "-t", "10", app.container], 60_000);
      if (action === "restart") await verifyStarted(app);
    }
    record(app, action);
  } catch (e) {
    record(app, action, e instanceof Error ? e.message : String(e), false);
    throw e;
  }
}

export async function removeApp(id: string) {
  const app = getApp(id);
  try {
    await exec.run(["rm", "-f", app.container], 30_000);
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }
  db().prepare("DELETE FROM docker_apps WHERE id = ?").run(id);
  record(app, "remove");
}

export function setAutoUpdate(id: string, autoUpdate: boolean, everyHours: number) {
  const app = getApp(id);
  const hours = Math.min(Math.max(Math.round(everyHours) || 24, 1), 720);
  db().prepare("UPDATE docker_apps SET auto_update = ?, update_every_hours = ? WHERE id = ?").run(autoUpdate ? 1 : 0, hours, id);
  record(app, "settings", autoUpdate ? `Auto-update every ${hours}h` : "Auto-update off");
}

// Replace the container with a new one built from the (already pulled) image.
// The old container is kept as <name>-prev until the new one is confirmed running,
// so a bad release rolls back instead of leaving you with nothing.
async function recreate(app: DockerApp, log: LogFn) {
  const prev = `${app.container}-prev`;
  // Do not silently ignore a failed cleanup: a stale backup name prevents the
  // old container from being renamed and can make rollback impossible.
  try {
    await exec.run(["rm", "-f", prev], 30_000);
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }

  try {
    await exec.run(["stop", "-t", "10", app.container], 60_000);
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }

  let renamed = false;
  try {
    await exec.run(["rename", app.container, prev], 10_000);
    renamed = true;
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }

  try {
    await runContainer(app);
    await verifyStarted(app);
  } catch (newVersionError) {
    log("The new version didn't start. Rolling back to the previous version…");

    // Remove any partially created replacement before restoring the old name.
    try {
      await exec.run(["rm", "-f", app.container], 30_000);
    } catch (e) {
      if (!isNotFound(e)) {
        throw new DockerError("FAILED", `The new version failed, and its failed container could not be removed. Previous container is saved as ${prev}. ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    if (renamed) {
      try {
        await exec.run(["rename", prev, app.container], 10_000);
        await exec.run(["start", app.container], 30_000);
        await verifyStarted(app);
        log("The previous version is running again.");
      } catch (rollbackError) {
        throw new DockerError(
          "FAILED",
          `The new version failed and automatic rollback also failed. The previous container is preserved as ${prev}. ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`
        );
      }
    }
    throw newVersionError;
  }

  if (renamed) {
    try {
      await exec.run(["rm", "-f", prev], 30_000);
    } catch (e) {
      // The replacement is already verified and running. Retain the backup if
      // Docker cannot remove it; report the cleanup issue in the live log.
      log(`The new version is running, but the previous container ${prev} could not be removed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

export async function updateApp(id: string, log: LogFn = () => {}, auto = false): Promise<{ updated: boolean; message: string }> {
  const app = getApp(id);
  await requireDocker();
  db().prepare("UPDATE docker_apps SET last_checked_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  try {
    log(`Checking Docker Hub for a newer version of ${app.image}…`);
    await pullStreaming(app.image, log);

    const latest = await imageId(app.image);
    if (!latest) throw new DockerError("FAILED", "Docker downloaded the image but could not inspect it. Check Docker Desktop and try again.");
    const running = await containerImageId(app.container);
    if (running && latest === running) {
      log("Already up to date.");
      if (!auto) record(app, "update-check", "Already up to date");
      return { updated: false, message: "Already up to date." };
    }

    log("Installing the new version…");
    await recreate(app, log);
    const short = (s: string | null) => (s ? s.replace("sha256:", "").slice(0, 12) : "none");
    record(app, auto ? "auto-update" : "update", `${short(running)} → ${short(latest)}`);
    log("Updated to the latest version.");
    return { updated: true, message: "Updated to the latest version." };
  } catch (e) {
    record(app, auto ? "auto-update" : "update", e instanceof Error ? e.message : String(e), false);
    throw e;
  }
}

// -----------------------------------------------------------------------------
// Status, stats, logs
// -----------------------------------------------------------------------------

export async function listApps() {
  const apps = (db().prepare("SELECT * FROM docker_apps ORDER BY created_at DESC").all() as any[]).map(rowToApp);
  let docker = { installed: true, running: true, message: "" };
  const byName = new Map<string, { State?: string; Status?: string }>();
  try {
    const { stdout } = await exec.run(["ps", "-a", "--filter", "label=ghostvault.managed=true", "--format", "{{json .}}"], 15_000);
    for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
      try {
        const j = JSON.parse(line);
        byName.set(String(j.Names), j);
      } catch {
        /* ignore partial line */
      }
    }
  } catch (e) {
    const err = e instanceof DockerError ? e : explainDockerFailure(String(e));
    docker = { installed: err.code !== "NOT_INSTALLED", running: false, message: err.message };
  }
  return {
    docker,
    apps: apps.map((a) => {
      const p = byName.get(a.container);
      return {
        ...a,
        state: docker.running ? p?.State ?? "missing" : "unknown",
        statusText: p?.Status ?? (docker.running ? "Container not found. Press Start to recreate it." : ""),
      };
    }),
  };
}

export async function containerStats() {
  const out: Record<string, { cpu: number; memUsed: string; memLimit: string; memPercent: number }> = {};
  let names: string[] = [];
  try {
    const { stdout } = await exec.run(["ps", "--filter", "label=ghostvault.managed=true", "--format", "{{.Names}}"], 10_000);
    names = stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (!names.length) return out;
    const stats = await exec.run(["stats", "--no-stream", "--format", "{{json .}}", ...names], 30_000);
    for (const line of stats.stdout.split(/\r?\n/).filter(Boolean)) {
      try {
        const j = JSON.parse(line);
        const [used, limit] = String(j.MemUsage || "").split(" / ");
        out[String(j.Name)] = {
          cpu: parseFloat(String(j.CPUPerc)) || 0,
          memUsed: used ?? "",
          memLimit: limit ?? "",
          memPercent: parseFloat(String(j.MemPerc)) || 0,
        };
      } catch {
        /* skip */
      }
    }
  } catch {
    /* stats are best-effort */
  }
  return out;
}

export async function getLogs(id: string, tail = 200): Promise<string> {
  const app = getApp(id);
  const n = Math.min(Math.max(Math.round(tail) || 200, 1), 2000);
  const { stdout, stderr } = await exec.run(["logs", "--tail", String(n), "--timestamps", app.container], 20_000);
  // docker returns the app's stdout and stderr separately: merge them back into time order
  return (stdout + stderr)
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l, i) => ({ l, i, t: l.slice(0, 30) }))
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : a.i - b.i))
    .map((x) => x.l)
    .join("\n");
}

export function followLogs(id: string, onLine: LogFn) {
  const app = getApp(id);
  return exec.stream(["logs", "-f", "--tail", "200", "--timestamps", app.container], onLine);
}

// -----------------------------------------------------------------------------
// Automatic updates
// -----------------------------------------------------------------------------

export async function runAutoUpdates(now = Date.now()) {
  const rows = (db().prepare("SELECT * FROM docker_apps WHERE auto_update = 1").all() as any[]).map(rowToApp);
  const results: { id: string; updated: boolean }[] = [];
  for (const app of rows) {
    const last = app.lastCheckedAt ? Date.parse(app.lastCheckedAt) : 0;
    if (now - last < app.updateEveryHours * 3_600_000) continue;
    try {
      const r = await withLock(app.id, () => updateApp(app.id, () => {}, true));
      results.push({ id: app.id, updated: r.updated });
    } catch {
      /* already written to deployment history */
    }
  }
  return results;
}

let timer: NodeJS.Timeout | null = null;
export function startAutoUpdater(everyMs = 10 * 60_000) {
  if (timer) return;
  timer = setInterval(() => void runAutoUpdates().catch(() => {}), everyMs);
  timer.unref();
}
