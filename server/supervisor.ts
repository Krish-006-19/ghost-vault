import express from "express";
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { getNativeLanAddresses, isPrivateIPv4 } from "./lan-network.ts";

const APP_ROOT = path.resolve(process.env.GHOST_APP_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const DATA_DIR = path.resolve(process.env.GHOST_DATA_DIR || path.join(APP_ROOT, ".ghost-vault-data"));
const CONTROL_PORT = Number(process.env.CONTROL_PORT || 6061);
const VAULT_PORT = Number(process.env.VAULT_PORT || 6060);
const VAULT_PUBLIC_PORT = Number(process.env.VAULT_PUBLIC_PORT || VAULT_PORT);
const DISCOVERY_PORT = Number(process.env.DISCOVERY_PORT || 41234);
const VAULT_HOST = process.env.VAULT_HOST || "0.0.0.0";
const START_TIMEOUT_MS = 45_000;
const STOP_TIMEOUT_MS = 15_000;

if (!Number.isInteger(CONTROL_PORT) || CONTROL_PORT < 1 || CONTROL_PORT > 65535) throw new Error("CONTROL_PORT must be between 1 and 65535.");
if (!Number.isInteger(VAULT_PORT) || VAULT_PORT < 1 || VAULT_PORT > 65535) throw new Error("VAULT_PORT must be between 1 and 65535.");
if (CONTROL_PORT === VAULT_PORT) throw new Error("CONTROL_PORT and VAULT_PORT must be different.");

const app = express();
const server = http.createServer(app);
let vaultProcess: ChildProcess | null = null;
let vaultStartedAt: string | null = null;
let vaultAccessCode: string | null = null;
let vaultSessionSecret: string | null = null;
let lastExit: { code: number | null; signal: NodeJS.Signals | null; at: string } | null = null;
let starting: Promise<void> | null = null;
let stopping: Promise<void> | null = null;
let shuttingDown = false;
const logLines: string[] = [];
const HOST_HELPER_STALE_AFTER_MS = 12_000;
let lastHostHelperSeenAt = 0;
const hostConfigPath = path.join(DATA_DIR, "host-config.json");
const dashboardSecretPath = path.join(DATA_DIR, "dashboard-session.key");
function readOrCreateDashboardSecret(): string {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  try {
    const existing = fs.readFileSync(dashboardSecretPath, "utf8").trim();
    if (/^[a-f0-9]{64}$/i.test(existing)) return existing;
  } catch {}

  const secret = crypto.randomBytes(32).toString("hex");
  const tempPath = `${dashboardSecretPath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, `${secret}\n`, { mode: 0o600 });
  try { fs.chmodSync(tempPath, 0o600); } catch {}
  fs.renameSync(tempPath, dashboardSecretPath);
  return secret;
}
function readHostConfig(): { publicAddress: string } {
  try {
    const parsed = JSON.parse(fs.readFileSync(hostConfigPath, "utf8"));
    return { publicAddress: typeof parsed.publicAddress === "string" ? parsed.publicAddress : "" };
  } catch { return { publicAddress: String(process.env.GHOST_PUBLIC_ADDRESS || "") }; }
}
function writeHostConfig(publicAddress: string) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temp = `${hostConfigPath}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ publicAddress }, null, 2), { mode: 0o600 });
  fs.renameSync(temp, hostConfigPath);
}

function isHostHelperFresh(): boolean {
  return lastHostHelperSeenAt > 0 && Date.now() - lastHostHelperSeenAt <= HOST_HELPER_STALE_AFTER_MS;
}

function appendLog(source: string, chunk: Buffer | string) {
  const lines = String(chunk).split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    logLines.push(`[${source}] ${line}`);
    if (logLines.length > 200) logLines.shift();
    console.log(`[Vault ${source}] ${line}`);
  }
}

function newAccessCode() {
  return String(crypto.randomInt(0, 100_000_000)).padStart(8, "0");
}

function localOnly(req: express.Request, res: express.Response, next: express.NextFunction) {
  // Docker Desktop forwards host-loopback traffic through a bridge gateway, so
  // the container does not see 127.0.0.1 as the remote address. The compose
  // and docker-run recipes bind this port to host loopback; Host/Origin checks
  // provide an additional browser-side boundary here.
  const host = String(req.headers.host || "").toLowerCase();
  if (!host.startsWith("localhost:") && !host.startsWith("127.0.0.1:") && !host.startsWith("[::1]:")) {
    return res.status(403).json({ error: "Open the control panel at http://localhost:6061 on the hosting computer." });
  }
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(String(origin)).host.toLowerCase() !== host) return res.status(403).json({ error: "Control panel requests must come from this page." });
    } catch { return res.status(403).json({ error: "Invalid control panel request origin." }); }
  }
  next();
}

function statusPayload() {
  return {
    ok: true,
    vault: {
      state: starting ? "starting" : stopping ? "stopping" : vaultProcess && vaultProcess.exitCode === null ? "running" : "stopped",
      pid: vaultProcess?.pid ?? null,
      startedAt: vaultStartedAt,
      port: VAULT_PORT,
      publicPort: VAULT_PUBLIC_PORT,
      localUrl: `http://localhost:${VAULT_PUBLIC_PORT}`,
      accessCode: vaultAccessCode,
      lastExit,
    },
    control: { port: CONTROL_PORT },
    storage: {
      persistent: true,
      path: DATA_DIR,
      initialized: fs.existsSync(path.join(DATA_DIR, "vault.db")),
    },
    network: (() => {
      const dockerized = process.env.GHOST_DOCKERIZED === "1";
      const configuredAddress = readHostConfig().publicAddress;
      // Containers cannot inspect the host's Wi-Fi/Ethernet adapters. Docker
      // deployments receive the host address from the LAN helper; native runs
      // select from the host's own network interfaces.
      const suggestedAddresses = dockerized ? [] : getNativeLanAddresses();
      const helperFresh = isHostHelperFresh();
      const publicAddress = dockerized ? (helperFresh ? configuredAddress : "") : (suggestedAddresses[0] || "");
      return {
        publicAddress,
        suggestedAddresses,
        helperConnected: dockerized && helperFresh,
        requiresHostHelper: dockerized && !publicAddress,
      };
    })(),
    logs: logLines.slice(-40),
  };
}

async function isVaultReady(): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${VAULT_PORT}/api/status`, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitForVaultReady() {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!vaultProcess || vaultProcess.exitCode !== null) {
      throw new Error("The Vault process exited during startup. Check the activity log.");
    }
    if (await isVaultReady()) return;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error("The Vault did not become ready in time. Check the activity log and port configuration.");
}

async function startVault() {
  if (starting) return starting;
  if (vaultProcess && vaultProcess.exitCode === null) return;

  starting = (async () => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    vaultAccessCode = newAccessCode();
    // Keep authorised browsers signed across ordinary Vault stop/start cycles.
    // The one-time access code still rotates on every start.
    vaultSessionSecret = readOrCreateDashboardSecret();
    lastExit = null;
    appendLog("CONTROL", "Starting the Vault service. Persistent storage is mounted at " + DATA_DIR);

    const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", path.join(APP_ROOT, "server/index.ts")], {
      cwd: APP_ROOT,
      env: {
        ...process.env,
        NODE_ENV: "production",
        PORT: String(VAULT_PORT),
        GHOST_PUBLIC_PORT: String(VAULT_PUBLIC_PORT),
        HOST: VAULT_HOST,
        DISCOVERY_PORT: String(DISCOVERY_PORT),
        GHOST_DATA_DIR: DATA_DIR,
        GHOST_LAN_ACCESS_CODE: vaultAccessCode,
        GHOST_DASHBOARD_SESSION_SECRET: vaultSessionSecret,
        GHOST_PUBLIC_ADDRESS: readHostConfig().publicAddress,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    vaultProcess = child;
    child.stdout?.on("data", chunk => appendLog("INFO", chunk));
    child.stderr?.on("data", chunk => appendLog("ERROR", chunk));
    child.on("error", error => appendLog("ERROR", error.message));
    child.once("exit", (code, signal) => {
      lastExit = { code, signal, at: new Date().toISOString() };
      appendLog("CONTROL", `Vault process exited (code=${code ?? "null"}, signal=${signal ?? "none"}). The data volume was not removed.`);
      if (vaultProcess === child) vaultProcess = null;
      vaultStartedAt = null;
      vaultAccessCode = null;
      vaultSessionSecret = null;
    });

    try {
      await waitForVaultReady();
      vaultStartedAt = new Date().toISOString();
      appendLog("CONTROL", `Vault is ready at http://localhost:${VAULT_PUBLIC_PORT}.`);
      appendLog("CONTROL", `Browser access code for this Vault session: ${vaultAccessCode}`);
    } catch (error) {
      try { child.kill("SIGTERM"); } catch {}
      throw error;
    }
  })().finally(() => { starting = null; });

  return starting;
}

async function stopVault() {
  if (stopping) return stopping;
  if (starting) {
    try { await starting; } catch { return; }
  }
  const child = vaultProcess;
  if (!child || child.exitCode !== null) {
    vaultProcess = null;
    vaultStartedAt = null;
    vaultAccessCode = null;
    vaultSessionSecret = null;
    return;
  }

  stopping = (async () => {
    appendLog("CONTROL", "Stopping the Vault gracefully. Files and database remain in persistent storage.");
    await new Promise<void>(resolve => {
      const forceTimer = setTimeout(() => {
        if (child.exitCode === null) {
          appendLog("CONTROL", "Graceful shutdown timed out; sending SIGKILL to the Vault process.");
          child.kill("SIGKILL");
        }
      }, STOP_TIMEOUT_MS);
      forceTimer.unref();
      child.once("exit", () => {
        clearTimeout(forceTimer);
        resolve();
      });
      child.kill("SIGTERM");
    });
    if (vaultProcess === child) vaultProcess = null;
    vaultStartedAt = null;
    vaultAccessCode = null;
    vaultSessionSecret = null;
    appendLog("CONTROL", "Vault is stopped. Your data is still saved.");
  })().finally(() => { stopping = null; });

  return stopping;
}

app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  next();
});
app.use(express.json({ limit: "32kb" }));
app.use("/api/control", localOnly);

app.get("/api/control/status", (_req, res) => res.json(statusPayload()));

app.post("/api/control/start", async (_req, res) => {
  try {
    await startVault();
    res.json(statusPayload());
  } catch (error) {
    appendLog("ERROR", (error as Error).message);
    res.status(500).json({ ...statusPayload(), error: (error as Error).message });
  }
});

app.post("/api/control/stop", async (_req, res) => {
  try {
    await stopVault();
    res.json(statusPayload());
  } catch (error) {
    res.status(500).json({ ...statusPayload(), error: (error as Error).message });
  }
});

app.post("/api/control/network-address", (req, res) => {
  // This endpoint is used by the host-side LAN helper, not by the browser UI.
  // An empty address clears stale data when the host leaves its LAN.
  const address = typeof req.body?.address === "string" ? req.body.address.trim() : "";
  if (address && !isPrivateIPv4(address)) {
    return res.status(400).json({ error: "The detected host address must be a private LAN IPv4 address." });
  }

  const previousAddress = readHostConfig().publicAddress;
  // Every request refreshes the in-memory lease, even when the IP is unchanged.
  // A stopped helper therefore cannot leave an old router address active.
  lastHostHelperSeenAt = Date.now();
  if (address !== previousAddress) {
    writeHostConfig(address);
    if (vaultProcess && vaultProcess.exitCode === null) {
      void fetch("http://127.0.0.1:" + VAULT_PORT + "/api/settings/public-address", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address }),
        signal: AbortSignal.timeout(2500),
      }).catch(error => appendLog("WARN", "Could not update the active Vault's advertised address: " + (error as Error).message));
    }
    appendLog("CONTROL", address ? "Host LAN address changed: " + (previousAddress || "none") + " -> " + address + "." : "Host LAN address cleared.");
  }
  res.json({ success: true, address, available: Boolean(address), requiresRestart: false });
});

app.get("/api/control/qr", async (_req, res) => {
  if (!vaultAccessCode || !(vaultProcess && vaultProcess.exitCode === null)) {
    return res.status(409).json({ error: "Turn on the Vault before creating a phone connection QR code." });
  }
  // Never trust an address supplied by the browser. The QR always uses the
  // address detected on the host (LAN helper in Docker, native interface scan otherwise).
  const address = process.env.GHOST_DOCKERIZED === "1"
    ? (isHostHelperFresh() ? readHostConfig().publicAddress : "")
    : getNativeLanAddresses()[0] || "";
  if (!isPrivateIPv4(address)) {
    return res.status(409).json({ error: "No host LAN address has been detected yet. Connect the host to Wi-Fi or Ethernet and wait for detection." });
  }
  const url = `http://${address}:${VAULT_PUBLIC_PORT}/?access_code=${encodeURIComponent(vaultAccessCode)}`;
  try {
    res.json({ address, port: VAULT_PUBLIC_PORT, url, dataUrl: await QRCode.toDataURL(url, { width: 240, margin: 2, errorCorrectionLevel: "M", color: { dark: "#17221b", light: "#f7f7f0" } }) });
  } catch {
    res.status(500).json({ error: "Could not create the connection QR code." });
  }
});

app.get("/control.css", (_req, res) => res.sendFile(path.join(APP_ROOT, "control.css")));
app.get("/control.js", (_req, res) => res.type("application/javascript").sendFile(path.join(APP_ROOT, "control.js")));
app.get("/", (_req, res) => res.sendFile(path.join(APP_ROOT, "control.html")));
app.get("/healthz", (_req, res) => res.json({ ok: true, service: "ghost-vault-control" }));

server.listen(CONTROL_PORT, "0.0.0.0", () => {
  console.log("\n👻 GHOST VAULT CONTROL PANEL");
  console.log(`Control panel: http://localhost:${CONTROL_PORT}`);
  console.log(`Vault dashboard: http://localhost:${VAULT_PUBLIC_PORT} (starts only when requested)`);
  console.log(`Persistent data: ${DATA_DIR}`);
  console.log("The Vault is stopped. Open the control panel and choose Turn on Vault.\n");
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await stopVault();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

process.once("SIGTERM", () => { void shutdown().finally(() => process.exit(0)); });
process.once("SIGINT", () => { void shutdown().finally(() => process.exit(0)); });
