import express from "express";
import type { Request, Response, NextFunction, Router } from "express";
import crypto from "node:crypto";
import {
  DockerError, parseDeployRequest, normalizeImage, dockerStatus, checkPort, deploy, pullOnly, updateApp,
  lifecycle, removeApp, setAutoUpdate, listApps, containerStats, getLogs, followLogs, history, withLock, getApp,
} from "./docker.ts";
import { getLanAddresses } from "./pairing.ts";

// -----------------------------------------------------------------------------
// Security guard.
//
// Ghost Vault listens on the whole LAN, so every other device on the Wi-Fi can
// reach this server. These routes can start containers on THIS computer, which
// makes them as powerful as a terminal. So they answer only when:
//   1. the TCP connection comes from this computer (loopback), and
//   2. the Host header is localhost/127.0.0.1 (defeats DNS-rebinding), and
//   3. any Origin header is one of our own pages (defeats a random website you
//      have open in another tab sending requests to localhost).
// -----------------------------------------------------------------------------

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function allowedOriginPorts(): Set<string> {
  return new Set([String(process.env.PORT || 6060), "5173"]); // app itself + Vite dev server
}

export function localOnly(req: Request, res: Response, next: NextFunction) {
  const deny = (why: string) =>
    res.status(403).json({ error: `The Docker manager only works from this computer. (${why})`, code: "FORBIDDEN" });

  if (!LOOPBACK.has(req.socket.remoteAddress || "")) return deny("not a local connection");

  const host = String(req.headers.host || "");
  const hostName = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
  if (!LOCAL_HOSTS.has(hostName.toLowerCase())) return deny("unexpected host");

  const origin = req.headers.origin;
  if (origin) {
    try {
      const u = new URL(origin);
      const port = u.port || (u.protocol === "https:" ? "443" : "80");
      if (!LOCAL_HOSTS.has(u.hostname.toLowerCase() === "::1" ? "[::1]" : u.hostname.toLowerCase()) || !allowedOriginPorts().has(port)) {
        return deny("unexpected origin");
      }
    } catch {
      return deny("bad origin");
    }
  }
  next();
}

// -----------------------------------------------------------------------------
// Background jobs: pulls and updates take a while, so the API returns a job id
// right away and the page watches the job's output over Server-Sent Events.
// -----------------------------------------------------------------------------

interface Job {
  id: string;
  lines: string[];
  done: boolean;
  ok: boolean;
  error?: string;
  listeners: Set<(evt: { type: "line" | "done"; data: any }) => void>;
}
const jobs = new Map<string, Job>();

function startJob(work: (log: (l: string) => void) => Promise<unknown>): string {
  const job: Job = { id: crypto.randomBytes(6).toString("hex"), lines: [], done: false, ok: false, listeners: new Set() };
  jobs.set(job.id, job);
  const emit = (type: "line" | "done", data: any) => job.listeners.forEach((fn) => fn({ type, data }));
  const log = (line: string) => {
    job.lines.push(line);
    if (job.lines.length > 2000) job.lines.shift();
    emit("line", { line });
  };
  Promise.resolve()
    .then(() => work(log))
    .then(() => (job.ok = true))
    .catch((e) => {
      job.ok = false;
      job.error = e instanceof Error ? e.message : String(e);
      log(`✗ ${job.error}`);
    })
    .finally(() => {
      job.done = true;
      emit("done", { ok: job.ok, error: job.error });
      setTimeout(() => jobs.delete(job.id), 10 * 60_000).unref();
    });
  return job.id;
}

type SseSend = ((event: string, data: unknown) => void) & { close: () => void };

function sse(res: Response): SseSend {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.write(": connected\n\n");
  // Keep long Docker pulls and log-follow sessions alive through proxies and
  // browser idle timeouts. The timer is always cleared when the response ends.
  const heartbeat = setInterval(() => {
    if (!res.destroyed && !res.writableEnded) res.write(": keep-alive\n\n");
  }, 15_000);
  heartbeat.unref();
  const send = ((event: string, data: unknown) => {
    if (!res.destroyed && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }) as SseSend;
  send.close = () => clearInterval(heartbeat);
  return send;
}

// -----------------------------------------------------------------------------

const STATUS: Record<string, number> = { INVALID: 400, NOT_FOUND: 404, CONFLICT: 409, NOT_INSTALLED: 503, NOT_RUNNING: 503, FAILED: 500 };

function wrap(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response) => {
    fn(req, res).catch((e) => {
      if (res.headersSent) return res.end();
      if (e instanceof DockerError) return res.status(STATUS[e.code] ?? 500).json({ error: e.message, code: e.code });
      console.error("[Docker]", e);
      res.status(500).json({ error: "Something went wrong while talking to Docker.", code: "FAILED" });
    });
  };
}

function decorate(a: any) {
  const lanUrls = a.exposeLan
    ? getLanAddresses()
        .filter((ip) => ip !== "127.0.0.1" && !ip.startsWith("169.254."))
        .map((ip) => `http://${ip}:${a.hostPort}`)
    : [];
  return {
    ...a,
    url: `http://localhost:${a.hostPort}`,
    // Keep lanUrl for compatibility with older clients; lanUrls covers hosts
    // with more than one Wi-Fi/Ethernet interface.
    lanUrl: lanUrls[0] ?? null,
    lanUrls,
  };
}

export function dockerRouter(): Router {
  const r = express.Router();
  r.use(localOnly);

  r.get("/status", wrap(async (_req, res) => res.json(await dockerStatus())));

  r.get("/port-check", wrap(async (req, res) => {
    res.json(await checkPort(Number(req.query.port), String(req.query.app || "")));
  }));

  r.get("/apps", wrap(async (_req, res) => {
    const { docker, apps } = await listApps();
    res.json({ docker, apps: apps.map(decorate) });
  }));

  r.get("/stats", wrap(async (_req, res) => res.json(await containerStats())));

  r.get("/history", wrap(async (req, res) => res.json({ history: history(Number(req.query.limit) || 50) })));

  // Download an image without running it
  r.post("/pull", wrap(async (req, res) => {
    const image = normalizeImage(String(req.body?.image ?? ""));
    res.status(202).json({ jobId: startJob((log) => pullOnly(image, log)) });
  }));

  // Pull + run
  r.post("/apps", wrap(async (req, res) => {
    const request = parseDeployRequest(req.body);
    res.status(202).json({ jobId: startJob((log) => deploy(request, log)) });
  }));

  r.post("/apps/:id/update", wrap(async (req, res) => {
    const id = String(req.params.id);
    getApp(id);
    res.status(202).json({ jobId: startJob((log) => withLock(id, () => updateApp(id, log))) });
  }));

  r.post("/apps/:id/:action", wrap(async (req, res) => {
    const id = String(req.params.id);
    const action = String(req.params.action);
    if (action !== "start" && action !== "stop" && action !== "restart") {
      throw new DockerError("INVALID", "Unknown action.");
    }
    await withLock(id, () => lifecycle(id, action));
    res.json({ ok: true });
  }));

  r.patch("/apps/:id", wrap(async (req, res) => {
    setAutoUpdate(String(req.params.id), req.body?.autoUpdate === true, Number(req.body?.updateEveryHours) || 24);
    res.json({ ok: true });
  }));

  r.delete("/apps/:id", wrap(async (req, res) => {
    const id = String(req.params.id);
    await withLock(id, () => removeApp(id));
    res.json({ ok: true });
  }));

  r.get("/apps/:id/logs", wrap(async (req, res) => {
    res.type("text/plain").send(await getLogs(String(req.params.id), Number(req.query.tail) || 200));
  }));

  // Live logs
  r.get("/apps/:id/logs/stream", wrap(async (req, res) => {
    getApp(String(req.params.id));
    const send = sse(res);
    const handle = followLogs(String(req.params.id), (line) => send("line", { line }));
    // IncomingMessage 'close' can fire as soon as the GET request body has
    // been consumed. Listen to the response socket instead; otherwise live
    // logs may be killed immediately after the browser opens the stream.
    const cleanup = () => {
      handle.kill();
      send.close();
    };
    res.on("close", cleanup);
    handle.done.then(() => {
      send("done", {});
      send.close();
      if (!res.writableEnded) res.end();
    });
  }));

  r.get("/jobs/:jobId/events", (req, res) => {
    const job = jobs.get(String(req.params.jobId));
    if (!job) return void res.status(404).json({ error: "That task has finished and expired." });
    const send = sse(res);
    for (const line of job.lines) send("line", { line });
    if (job.done) {
      send("done", { ok: job.ok, error: job.error });
      send.close();
      return void res.end();
    }
    const listener = (evt: { type: "line" | "done"; data: any }) => {
      send(evt.type, evt.data);
      if (evt.type === "done") {
        job.listeners.delete(listener);
        send.close();
        if (!res.writableEnded) res.end();
      }
    };
    job.listeners.add(listener);
    res.on("close", () => {
      job.listeners.delete(listener);
      send.close();
    });
  });

  return r;
}
