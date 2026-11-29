// Tests for the Docker Deployment Manager. No real Docker needed: a small
// simulated Docker CLI is plugged in with setDockerExec().
// Run with:  npm run test:docker
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import express from "express";

import { initDatabase, getDatabase } from "../server/db.ts";
import {
  DockerError, setDockerExec, setStartupCheckDelay, normalizeImage, parseDeployRequest, checkPort, deploy, lifecycle,
  updateApp, removeApp, listApps, containerStats, getLogs, history, setAutoUpdate, runAutoUpdates, dockerStatus,
  explainDockerFailure, type DockerExec,
} from "../server/docker.ts";
import { dockerRouter, localOnly } from "../server/docker-routes.ts";

// ---------------------------------------------------------------- simulated Docker
interface Box { image: string; imageId: string; running: boolean; ports: string }
const boxes = new Map<string, Box>();
const images = new Map<string, string>();
let remoteImageId = "sha256:aaaaaaaaaaaa1111";
let crashOnStart = false;
let dockerDown = false;
let calls: string[][] = [];

const ok = (stdout = "") => Promise.resolve({ stdout, stderr: "" });
const bad = (stderr: string) => Promise.reject(explainDockerFailure(stderr));

const fake: DockerExec = {
  run(args) {
    calls.push(args);
    if (dockerDown) return bad("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?");
    const [cmd, ...rest] = args;
    const last = rest[rest.length - 1];
    switch (cmd) {
      case "version": return ok("27.0.1\n");
      case "ps": {
        const fmt = args[args.indexOf("--format") + 1];
        if (fmt === "{{.Ports}}") return ok([...boxes.values()].filter((b) => b.running).map((b) => b.ports).join("\n"));
        if (fmt === "{{.Names}}") return ok([...boxes].filter(([, b]) => b.running).map(([n]) => n).join("\n"));
        return ok([...boxes].map(([n, b]) => JSON.stringify({ Names: n, State: b.running ? "running" : "exited", Status: b.running ? "Up 5 minutes" : "Exited (0) 1 minute ago" })).join("\n"));
      }
      case "run": {
        const name = args[args.indexOf("--name") + 1];
        const image = last;
        if (boxes.has(name)) return bad(`Conflict. The container name "/${name}" is already in use`);
        boxes.set(name, { image, imageId: images.get(image) ?? "sha256:none", running: !crashOnStart, ports: `0.0.0.0:${args[args.indexOf("-p") + 1].match(/(\d+):\d+$/)![1]}->80/tcp` });
        return ok("0123456789ab\n");
      }
      case "inspect": {
        const b = boxes.get(last);
        if (!b) return bad(`Error: No such object: ${last}`);
        return ok(args.includes("{{.State.Running}}") ? String(b.running) : b.imageId);
      }
      case "image": return images.has(last) ? ok(images.get(last)! + "\n") : bad(`Error: No such image: ${last}`);
      case "stop": case "restart": { const b = boxes.get(last); if (!b) return bad(`Error response from daemon: No such container: ${last}`); b.running = cmd === "restart"; return ok(); }
      case "start": { const b = boxes.get(last); if (!b) return bad(`Error response from daemon: No such container: ${last}`); b.running = true; return ok(); }
      case "rm": { if (!boxes.delete(last) && !args.includes("-f")) return bad(`No such container: ${last}`); return ok(); }
      case "rename": { const b = boxes.get(rest[0]); if (!b) return bad(`Error response from daemon: No such container: ${rest[0]}`); boxes.delete(rest[0]); boxes.set(rest[1], b); return ok(); }
      case "logs": return Promise.resolve({ stdout: "2026-11-09T10:00:02.000000000Z second line\n", stderr: "2026-11-09T10:00:01.000000000Z first line (stderr)\n" });
      case "stats": return ok(args.slice(args.indexOf("{{json .}}") + 1).map((n) => JSON.stringify({ Name: n, CPUPerc: "1.25%", MemUsage: "12.5MiB / 7.6GiB", MemPerc: "0.16%" })).join("\n"));
    }
    return bad(`unsupported in test: ${args.join(" ")}`);
  },
  stream(args, onLine) {
    calls.push(args);
    const image = args[1];
    const done = new Promise<number>((resolve) => {
      if (dockerDown) { onLine("Cannot connect to the Docker daemon. Is the docker daemon running?"); return resolve(1); }
      if (image.startsWith("missing/")) { onLine("Error response from daemon: pull access denied for missing/app, repository does not exist"); return resolve(1); }
      onLine(`Pulling from ${image}`); onLine("Pull complete");
      images.set(image, remoteImageId);
      resolve(0);
    });
    return { done, kill() {} };
  },
};

function reset() { boxes.clear(); images.clear(); remoteImageId = "sha256:aaaaaaaaaaaa1111"; crashOnStart = false; dockerDown = false; calls = []; }
const freePort = () => new Promise<number>((res) => { const s = net.createServer().listen(0, "0.0.0.0", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => res(p)); }); });

// ---------------------------------------------------------------- mini test runner
let passed = 0, failed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  reset();
  try { await fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.log(`  ✗ ${name}\n      ${(e as Error).stack?.split("\n").slice(0, 4).join("\n      ")}`); }
}
const rejects = async (p: Promise<unknown>, code: string, re?: RegExp) => {
  try { await p; } catch (e) { assert.ok(e instanceof DockerError, `expected DockerError, got ${e}`); assert.equal(e.code, code); if (re) assert.match(e.message, re); return; }
  assert.fail("expected rejection");
};

async function main() {
  initDatabase(fs.mkdtempSync(path.join(os.tmpdir(), "gv-docker-")));
  setDockerExec(fake);
  setStartupCheckDelay(0);
  const baseDeploy = async (extra: Record<string, unknown> = {}) => {
    const hostPort = await freePort();
    const app = await deploy(parseDeployRequest({ image: "nginx:alpine", hostPort, ...extra }), () => {});
    return { app, hostPort };
  };

  console.log("\nInput validation");
  await test("image names: accepts real ones, adds :latest", () => {
    assert.equal(normalizeImage("nginx"), "nginx:latest");
    assert.equal(normalizeImage(" username/my-frontend:1.2 "), "username/my-frontend:1.2");
    assert.equal(normalizeImage("localhost:5000/team/app"), "localhost:5000/team/app:latest");
    const digest = `ghcr.io/org/app@sha256:${"a".repeat(64)}`;
    assert.equal(normalizeImage(digest), digest);
  });
  await test("image names: rejects flags, shell syntax and uppercase", () => {
    for (const bad of ["", "-v /:/host", "--privileged", "nginx; rm -rf /", "$(whoami)", "a b", "UPPER/app", "app:", "a".repeat(300)]) {
      assert.throws(() => normalizeImage(bad), DockerError, `should reject: ${bad}`);
    }
  });
  await test("deploy request: defaults and bad input", () => {
    const r = parseDeployRequest({ image: "nginx", hostPort: "8080" });
    assert.deepEqual([r.containerPort, r.exposeLan, r.autoUpdate, r.updateEveryHours], [80, false, false, 24]);
    assert.throws(() => parseDeployRequest({ image: "nginx", hostPort: "70000" }), /1 to 65535/);
    assert.throws(() => parseDeployRequest({ image: "nginx", hostPort: "abc" }), DockerError);
    assert.throws(() => parseDeployRequest({ image: "nginx", hostPort: 80, env: "NOT AN ENV LINE" }), /NAME=value/);
    assert.throws(() => parseDeployRequest({ image: "nginx", hostPort: 80, env: "A=1\n--privileged" }), DockerError);
    assert.deepEqual(parseDeployRequest({ image: "nginx", hostPort: 80, env: "A=1\n\nB=two words" }).env, ["A=1", "B=two words"]);
  });

  console.log("\nDeploying");
  await test("deploy builds exactly the expected docker run command (localhost only)", async () => {
    const { app, hostPort } = await baseDeploy({ env: "MODE=prod" });
    const run = calls.find((c) => c[0] === "run")!;
    assert.deepEqual(run, [
      "run", "-d", "--name", app.container, "--restart", "unless-stopped",
      "--label", "ghostvault.managed=true", "--label", `ghostvault.id=${app.id}`,
      "-p", `127.0.0.1:${hostPort}:80`, "-e", "MODE=prod", "nginx:alpine",
    ]);
    assert.ok(!run.some((a) => /privileged|--volume|-v$|--network|--pid/.test(a)));
    assert.match(app.container, /^gv-nginx-[0-9a-f]{8}$/);
  });
  await test("two deployments cannot race for the same host port", async () => {
    const hostPort = await freePort();
    const request = parseDeployRequest({ image: "nginx:alpine", hostPort });
    const first = deploy(request, () => {});
    await rejects(deploy(request, () => {}), "CONFLICT", /already being used by another deployment/);
    await first;
  });

  await test("'allow other devices' publishes on all interfaces", async () => {
    const { hostPort } = await baseDeploy({ exposeLan: true });
    assert.ok(calls.find((c) => c[0] === "run")!.includes(`${hostPort}:80`));
  });
  await test("deploy records history and the app shows as running", async () => {
    const { app } = await baseDeploy();
    const { apps, docker } = await listApps();
    assert.equal(docker.running, true);
    assert.equal(apps.find((a) => a.id === app.id)?.state, "running");
    assert.equal(history(1)[0].action, "deploy");
  });
  await test("bad image name from Docker Hub gives a plain-language error and leaves nothing behind", async () => {
    const before = (await listApps()).apps.length;
    await rejects(deploy(parseDeployRequest({ image: "missing/app", hostPort: await freePort() }), () => {}), "FAILED", /couldn't find that image/);
    assert.equal((await listApps()).apps.length, before);
    assert.equal(history(1)[0].ok, false);
  });
  await test("Docker not running: clear error, no crash", async () => {
    dockerDown = true;
    await rejects(deploy(parseDeployRequest({ image: "nginx", hostPort: await freePort() }), () => {}), "NOT_RUNNING", /Start Docker Desktop/);
    const s = await dockerStatus();
    assert.deepEqual([s.installed, s.running], [true, false]);
    const l = await listApps();
    assert.equal(l.docker.running, false);
  });
  await test("app that crashes on start is reported, but kept so you can read its logs", async () => {
    crashOnStart = true;
    const hostPort = await freePort();
    await rejects(deploy(parseDeployRequest({ image: "nginx", hostPort }), () => {}), "FAILED", /stopped right away/);
    assert.equal((await listApps()).apps.length >= 1, true);
  });

  console.log("\nPort conflicts");
  await test("detects a port used by another program and suggests a free one", async () => {
    const busy = net.createServer();
    await new Promise<void>((r) => busy.listen(0, "0.0.0.0", r));
    const port = (busy.address() as net.AddressInfo).port;
    const r = await checkPort(port);
    assert.equal(r.available, false);
    assert.match(r.reason!, /already using port/);
    assert.ok(r.suggestion && r.suggestion > port);
    await rejects(deploy(parseDeployRequest({ image: "nginx", hostPort: port }), () => {}), "CONFLICT", /already using port/);
    busy.close();
  });
  await test("detects Ghost Vault's own port and ports of your other apps", async () => {
    assert.match((await checkPort(6060)).reason!, /Ghost Vault/);
    const { hostPort } = await baseDeploy();
    assert.match((await checkPort(hostPort)).reason!, /already used by your app nginx:alpine/);
    assert.equal((await checkPort(0)).available, false);
  });

  console.log("\nLifecycle");
  await test("stop, start, restart send the right commands", async () => {
    const { app } = await baseDeploy();
    await lifecycle(app.id, "stop");
    assert.equal((await listApps()).apps.find((a) => a.id === app.id)?.state, "exited");
    await lifecycle(app.id, "start");
    await lifecycle(app.id, "restart");
    assert.ok(calls.some((c) => c.join(" ") === `stop -t 10 ${app.container}`));
    assert.ok(calls.some((c) => c.join(" ") === `restart -t 10 ${app.container}`));
    assert.deepEqual(history(3).map((h) => h.action), ["restart", "start", "stop"]);
  });
  await test("starting an app whose container was deleted outside the app recreates it", async () => {
    const { app } = await baseDeploy();
    boxes.delete(app.container);
    assert.equal((await listApps()).apps.find((a) => a.id === app.id)?.state, "missing");
    await lifecycle(app.id, "start");
    assert.equal(boxes.get(app.container)?.running, true);
  });
  await test("recreating a missing container verifies it actually stays running", async () => {
    const { app } = await baseDeploy();
    boxes.delete(app.container);
    crashOnStart = true;
    await rejects(lifecycle(app.id, "start"), "FAILED", /stopped right away/);
    assert.equal(boxes.get(app.container)?.running, false);
    assert.equal(history(1)[0].ok, false);
  });

  await test("remove deletes the container and the list entry, but keeps history", async () => {
    const { app } = await baseDeploy();
    await removeApp(app.id);
    assert.equal(boxes.size, 0);
    assert.equal((await listApps()).apps.some((a) => a.id === app.id), false);
    assert.equal(history(1)[0].action, "remove");
    await rejects(lifecycle(app.id, "stop"), "NOT_FOUND");
  });

  console.log("\nUpdates");
  await test("update says 'already up to date' and touches nothing when the image is unchanged", async () => {
    const { app } = await baseDeploy();
    calls = [];
    const r = await updateApp(app.id);
    assert.equal(r.updated, false);
    assert.ok(!calls.some((c) => ["stop", "rename"].includes(c[0])));
  });
  await test("update swaps in the new image and removes the old container", async () => {
    const { app } = await baseDeploy();
    remoteImageId = "sha256:bbbbbbbbbbbb2222";
    const r = await updateApp(app.id);
    assert.equal(r.updated, true);
    assert.equal(boxes.get(app.container)?.imageId, "sha256:bbbbbbbbbbbb2222");
    assert.equal(boxes.has(`${app.container}-prev`), false);
    assert.match(history(1)[0].detail, /aaaaaaaaaaaa → bbbbbbbbbbbb/);
  });
  await test("a broken new version rolls back to the old one", async () => {
    const { app } = await baseDeploy();
    remoteImageId = "sha256:cccccccccccc3333";
    crashOnStart = true;
    await rejects(updateApp(app.id), "FAILED", /stopped right away/);
    const restored = boxes.get(app.container);
    assert.ok(restored, "original container restored under its own name");
    assert.equal(restored!.imageId, "sha256:aaaaaaaaaaaa1111");
    assert.equal(restored!.running, true);
    assert.equal(history(1)[0].ok, false);
  });
  await test("automatic updates only run when due", async () => {
    const { app } = await baseDeploy();
    setAutoUpdate(app.id, true, 2);
    remoteImageId = "sha256:dddddddddddd4444";
    assert.deepEqual(await runAutoUpdates(Date.now()), []); // checked moments ago: not due
    const threeHoursAgo = new Date(Date.now() - 3 * 3_600_000).toISOString();
    getDatabase().prepare("UPDATE docker_apps SET last_checked_at = ? WHERE id = ?").run(threeHoursAgo, app.id);
    const out = await runAutoUpdates(Date.now());
    assert.deepEqual(out, [{ id: app.id, updated: true }]);
    assert.equal(history(1)[0].action, "auto-update");
  });

  console.log("\nStatus, resources, logs");
  await test("CPU and memory are parsed per container", async () => {
    const { app } = await baseDeploy();
    const s = (await containerStats())[app.container];
    assert.deepEqual([s.cpu, s.memUsed, s.memLimit, s.memPercent], [1.25, "12.5MiB", "7.6GiB", 0.16]);
  });
  await test("stdout and stderr logs come back in time order", async () => {
    const { app } = await baseDeploy();
    const text = await getLogs(app.id, 50);
    assert.ok(text.indexOf("first line") < text.indexOf("second line"));
  });

  console.log("\nSecurity guard (these routes can start containers, so they are this-computer-only)");
  await test("rejects connections that are not from this computer", () => {
    let status = 0;
    const res: any = { status: (n: number) => { status = n; return res; }, json: () => res };
    let nextCalled = false;
    localOnly({ socket: { remoteAddress: "192.168.1.50" }, headers: { host: "localhost:6060" } } as any, res, () => (nextCalled = true));
    assert.equal(status, 403);
    assert.equal(nextCalled, false);
  });
  const app = express();
  app.use(express.json());
  app.use("/api/docker", dockerRouter());
  const server = await new Promise<http.Server>((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const port = (server.address() as net.AddressInfo).port;
  const req = (method: string, p: string, headers: Record<string, string> = {}, body?: unknown) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const r = http.request({ host: "127.0.0.1", port, method, path: p, headers: { host: `localhost:${port}`, ...(data ? { "content-type": "application/json" } : {}), ...headers } }, (res) => {
        let text = ""; res.on("data", (c) => (text += c)); res.on("end", () => resolve({ status: res.statusCode!, text }));
      });
      r.on("error", reject); if (data) r.write(data); r.end();
    });

  await test("HTTP: normal local request works", async () => assert.equal((await req("GET", "/api/docker/status")).status, 200));
  await test("HTTP: a website open in your browser cannot call it (foreign Origin)", async () => {
    assert.equal((await req("GET", "/api/docker/apps", { origin: "https://evil.example" })).status, 403);
    assert.equal((await req("POST", "/api/docker/apps", { origin: "https://evil.example" }, { image: "nginx", hostPort: 9999 })).status, 403);
    assert.equal(calls.some((c) => c[0] === "run"), false);
  });
  await test("HTTP: DNS-rebinding style Host header is refused", async () => {
    assert.equal((await req("GET", "/api/docker/apps", { host: "attacker.example:6060" })).status, 403);
    assert.equal((await req("GET", "/api/docker/apps", { host: "192.168.1.20:6060" })).status, 403);
  });
  await test("HTTP: the app's own page (localhost origin) is allowed", async () => {
    assert.equal((await req("GET", "/api/docker/apps", { origin: "http://localhost:6060" })).status, 200);
    assert.equal((await req("GET", "/api/docker/apps", { origin: "http://localhost:9" })).status, 403);
  });
  await test("HTTP: validation errors come back as 400 with a readable message", async () => {
    const r = await req("POST", "/api/docker/apps", {}, { image: "--privileged", hostPort: 8080 });
    assert.equal(r.status, 400);
    assert.match(JSON.parse(r.text).error, /valid image name/);
  });
  await test("HTTP: deploy runs as a job whose output streams over SSE", async () => {
    const hostPort = await freePort();
    const start = await req("POST", "/api/docker/apps", {}, { image: "nginx:alpine", hostPort });
    assert.equal(start.status, 202);
    const { jobId } = JSON.parse(start.text);
    const events = await req("GET", `/api/docker/jobs/${jobId}/events`);
    assert.match(events.text, /event: line/);
    assert.match(events.text, /event: done\ndata: \{"ok":true\}/);
    assert.ok(JSON.parse((await req("GET", "/api/docker/apps")).text).apps.some((a: any) => a.hostPort === hostPort));
  });
  server.close();

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
