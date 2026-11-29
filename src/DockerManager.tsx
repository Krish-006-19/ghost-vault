import React, { useCallback, useEffect, useRef, useState } from "react";
import { Play, Square, RotateCw, Download, Trash2, ScrollText, ExternalLink, History, Rocket, RefreshCw, X, AlertCircle, Check } from "lucide-react";

interface DockerState { installed: boolean; running: boolean; message: string; version?: string }
interface AppView {
  id: string; container: string; image: string; hostPort: number; containerPort: number;
  exposeLan: boolean; autoUpdate: boolean; updateEveryHours: number; lastCheckedAt: string | null;
  state: string; statusText: string; url: string; lanUrl: string | null; lanUrls?: string[];
}
interface Stat { cpu: number; memUsed: string; memLimit: string; memPercent: number }
interface HistoryItem { id: number; image: string; action: string; detail: string; ok: boolean; createdAt: string }
interface PortCheck { available: boolean; reason?: string; suggestion?: number }
interface JobView { title: string; lines: string[]; done: boolean; ok: boolean }

async function api<T = any>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/docker${path}`, { ...init, headers: { "Content-Type": "application/json", ...(init?.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data as T;
}

const send = (path: string, method = "POST", body?: unknown) =>
  api(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });

const STATE_LABEL: Record<string, { text: string; tone: "good" | "warn" | "bad" | "dim" }> = {
  running: { text: "Running", tone: "good" },
  exited: { text: "Stopped", tone: "warn" },
  created: { text: "Stopped", tone: "warn" },
  paused: { text: "Paused", tone: "warn" },
  restarting: { text: "Restarting", tone: "warn" },
  dead: { text: "Stopped", tone: "bad" },
  missing: { text: "Missing", tone: "bad" },
  unknown: { text: "Unknown", tone: "dim" },
};

const ago = (iso: string | null) => {
  if (!iso) return "never";
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  if (mins < 1440) return `${Math.round(mins / 60)} h ago`;
  return `${Math.round(mins / 1440)} d ago`;
};

const ACTION_LABEL: Record<string, string> = {
  deploy: "Deployed", start: "Started", stop: "Stopped", restart: "Restarted", remove: "Removed",
  update: "Updated", "auto-update": "Auto-updated", "update-check": "Checked for updates", settings: "Changed settings",
};

export default function DockerManager({ showToast }: { showToast: (m: string, t?: "success" | "error") => void }) {
  const [docker, setDocker] = useState<DockerState | null>(null);
  const [apps, setApps] = useState<AppView[]>([]);
  const [stats, setStats] = useState<Record<string, Stat>>({});
  const [past, setPast] = useState<HistoryItem[]>([]);
  const [showHistory, setShowHistory] = useState(false);

  const [image, setImage] = useState("");
  const [hostPort, setHostPort] = useState("8080");
  const [containerPort, setContainerPort] = useState("80");
  const [envText, setEnvText] = useState("");
  const [exposeLan, setExposeLan] = useState(false);
  const [autoUpdate, setAutoUpdate] = useState(false);
  const [everyHours, setEveryHours] = useState("24");
  const [portCheck, setPortCheck] = useState<PortCheck | null>(null);

  const [job, setJob] = useState<JobView | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [logApp, setLogApp] = useState<AppView | null>(null);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [logLive, setLogLive] = useState(false);
  const consoleRef = useRef<HTMLPreElement>(null);
  const logRef = useRef<HTMLPreElement>(null);

  const refresh = useCallback(async () => {
    try {
      const d = await api<{ docker: DockerState; apps: AppView[] }>("/apps");
      setDocker((prev) => ({ ...d.docker, version: prev?.version }));
      setApps(d.apps);
    } catch { /* server restarting: keep what we have */ }
  }, []);
  const loadHistory = useCallback(async () => {
    try { setPast((await api<{ history: HistoryItem[] }>("/history?limit=50")).history); } catch { /* ignore */ }
  }, []);
  const checkDocker = useCallback(async () => {
    try { setDocker(await api<DockerState>("/status")); } catch { /* ignore */ }
    refresh();
  }, [refresh]);

  useEffect(() => { checkDocker(); loadHistory(); }, [checkDocker, loadHistory]);
  useEffect(() => {
    const t = setInterval(() => { if (!document.hidden) refresh(); }, 4000);
    return () => clearInterval(t);
  }, [refresh]);
  useEffect(() => {
    const poll = async () => { if (!document.hidden) { try { setStats(await api("/stats")); } catch { /* ignore */ } } };
    poll();
    const t = setInterval(poll, 5000);
    return () => clearInterval(t);
  }, []);

  // Live port-conflict check while typing
  useEffect(() => {
    const p = Number(hostPort);
    if (!hostPort || !Number.isInteger(p)) { setPortCheck(null); return; }
    const t = setTimeout(async () => {
      try { setPortCheck(await api<PortCheck>(`/port-check?port=${p}`)); } catch { setPortCheck(null); }
    }, 350);
    return () => clearTimeout(t);
  }, [hostPort, apps.length]);

  useEffect(() => { consoleRef.current?.scrollTo({ top: consoleRef.current.scrollHeight }); }, [job?.lines.length]);
  useEffect(() => {
    const el = logRef.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 80) el.scrollTo({ top: el.scrollHeight });
  }, [logLines.length]);

  const fail = (e: unknown) => showToast(e instanceof Error ? e.message : String(e), "error");

  const watchJob = (jobId: string, title: string) => {
    setJob({ title, lines: [], done: false, ok: false });
    const es = new EventSource(`/api/docker/jobs/${jobId}/events`);
    es.addEventListener("line", (e) => {
      const { line } = JSON.parse((e as MessageEvent).data);
      setJob((j) => j && { ...j, lines: [...j.lines.slice(-400), line] });
    });
    es.addEventListener("done", (e) => {
      const d = JSON.parse((e as MessageEvent).data);
      es.close();
      setJob((j) => j && { ...j, done: true, ok: !!d.ok });
      showToast(d.ok ? `${title} finished` : `${title} failed`, d.ok ? "success" : "error");
      refresh(); loadHistory();
    });
    es.onerror = () => {
      es.close();
      setJob((j) => (j && !j.done ? { ...j, done: true, ok: false, lines: [...j.lines, "Lost the connection to Ghost Vault."] } : j));
    };
  };

  const deploy = async () => {
    try {
      const { jobId } = await send("/apps", "POST", {
        image, hostPort, containerPort, env: envText, exposeLan, autoUpdate, updateEveryHours: Number(everyHours),
      });
      watchJob(jobId, "Deploy");
    } catch (e) { fail(e); }
  };

  const pullOnly = async () => {
    try { watchJob((await send("/pull", "POST", { image })).jobId, "Download"); } catch (e) { fail(e); }
  };

  const lifecycle = async (a: AppView, action: "start" | "stop" | "restart") => {
    setPending(a.id + action);
    try { await send(`/apps/${a.id}/${action}`); showToast(`${ACTION_LABEL[action]} ${a.image}`); }
    catch (e) { fail(e); }
    finally { setPending(null); refresh(); loadHistory(); }
  };

  const update = async (a: AppView) => {
    try { watchJob((await send(`/apps/${a.id}/update`)).jobId, "Update"); } catch (e) { fail(e); }
  };

  const remove = async (a: AppView) => {
    if (!window.confirm(`Remove ${a.image}? The app stops and its container is deleted. Data stored inside the container is lost.`)) return;
    try { await send(`/apps/${a.id}`, "DELETE"); showToast(`Removed ${a.image}`); } catch (e) { fail(e); }
    refresh(); loadHistory();
  };

  const saveAuto = async (a: AppView, auto: boolean, hours: number) => {
    try { await send(`/apps/${a.id}`, "PATCH", { autoUpdate: auto, updateEveryHours: hours }); } catch (e) { fail(e); }
    refresh(); loadHistory();
  };

  // Live logs
  useEffect(() => {
    if (!logApp) return;
    setLogLines([]); setLogLive(true);
    const es = new EventSource(`/api/docker/apps/${logApp.id}/logs/stream`);
    es.addEventListener("line", (e) => {
      const { line } = JSON.parse((e as MessageEvent).data);
      setLogLines((l) => [...l.slice(-1500), line]);
    });
    es.addEventListener("done", () => { es.close(); setLogLive(false); });
    es.onerror = () => { es.close(); setLogLive(false); };
    return () => es.close();
  }, [logApp?.id]);

  const dockerOk = docker?.running === true;
  const canDeploy = dockerOk && image.trim().length > 0 && portCheck?.available !== false && (!job || job.done);

  return (
    <div className="dm-view">
      <div>
        <h2>Deploy apps from Docker Hub</h2>
        <p className="dm-sub">
          Enter a Docker Hub image, choose the port it listens on inside the container and the port to use on this computer, then press Deploy. Use the Wi-Fi option below to let other devices open it. No terminal needed.
        </p>
      </div>

      {docker && !dockerOk && (
        <div className="dm-banner" role="alert">
          <AlertCircle size={20} />
          <div>
            <strong>{docker.installed ? "Docker isn't running" : "Docker isn't installed"}</strong>
            <p>{docker.message}</p>
          </div>
          <button className="btn-secondary" onClick={checkDocker}><RefreshCw size={14} /> Check again</button>
        </div>
      )}

      <section className="dm-panel" aria-label="Deploy a new app">
        <div className="dm-form-grid">
          <div className="dm-field dm-span">
            <label htmlFor="dm-image">Docker Hub image</label>
            <input id="dm-image" className="dm-input" placeholder="username/my-frontend:latest" value={image}
              onChange={(e) => setImage(e.target.value)} spellCheck={false} autoComplete="off" />
            <span className="dm-hint">Leave off the tag and Docker uses <code>latest</code>.</span>
          </div>
          <div className="dm-field">
            <label htmlFor="dm-host">Port on this computer</label>
            <input id="dm-host" className="dm-input" inputMode="numeric" value={hostPort}
              onChange={(e) => setHostPort(e.target.value.replace(/\D/g, ""))} />
            {portCheck && (portCheck.available
              ? <span className="dm-hint dm-good"><Check size={13} /> Port {hostPort} is free</span>
              : <span className="dm-hint dm-bad">
                  {portCheck.reason}{" "}
                  {portCheck.suggestion && (
                    <button type="button" className="dm-link" onClick={() => setHostPort(String(portCheck.suggestion))}>
                      Use {portCheck.suggestion}
                    </button>
                  )}
                </span>)}
          </div>
          <div className="dm-field">
            <label htmlFor="dm-cport">Port inside the app</label>
            <input id="dm-cport" className="dm-input" inputMode="numeric" value={containerPort}
              onChange={(e) => setContainerPort(e.target.value.replace(/\D/g, ""))} />
            <span className="dm-hint">Most web apps use 80.</span>
          </div>
        </div>

        <details className="dm-more">
          <summary>More options</summary>
          <div className="dm-form-grid">
            <div className="dm-field dm-span">
              <label htmlFor="dm-env">Environment variables, one per line</label>
              <textarea id="dm-env" className="dm-input" rows={3} placeholder={"API_URL=https://example.com\nMODE=production"}
                value={envText} onChange={(e) => setEnvText(e.target.value)} spellCheck={false} />
            </div>
            <label className="dm-check dm-span">
              <input type="checkbox" checked={exposeLan} onChange={(e) => setExposeLan(e.target.checked)} />
              <span>Let other devices on my Wi-Fi open this app. Off by default: only this computer can. This publishes the port on the computer's network interfaces; your firewall may still need to allow it.</span>
            </label>
            <label className="dm-check dm-span">
              <input type="checkbox" checked={autoUpdate} onChange={(e) => setAutoUpdate(e.target.checked)} />
              <span>
                Update automatically every{" "}
                <select className="dm-input dm-inline" value={everyHours} onChange={(e) => setEveryHours(e.target.value)} disabled={!autoUpdate}>
                  <option value="6">6 hours</option><option value="24">day</option><option value="168">week</option>
                </select>
              </span>
            </label>
          </div>
        </details>

        <div className="dm-row">
          <button className="btn-primary" onClick={deploy} disabled={!canDeploy}><Rocket size={15} /> Deploy app</button>
          <button className="btn-secondary" onClick={pullOnly} disabled={!dockerOk || !image.trim() || (!!job && !job.done)}>
            <Download size={15} /> Only download the image
          </button>
        </div>

        {job && (
          <div className="dm-job">
            <div className="dm-job-head">
              <strong>{job.title}</strong>
              <span className={job.done ? (job.ok ? "dm-good" : "dm-bad") : "dm-hint"}>
                {job.done ? (job.ok ? "Finished" : "Failed") : "Working…"}
              </span>
              {job.done && <button className="dm-icon" aria-label="Dismiss" onClick={() => setJob(null)}><X size={14} /></button>}
            </div>
            <pre className="dm-console" ref={consoleRef} aria-live="polite">{job.lines.join("\n") || "Starting…"}</pre>
          </div>
        )}
      </section>

      <section aria-label="Your apps">
        <div className="dm-section-head">
          <h3>Your apps ({apps.length})</h3>
          <button className="btn-secondary" onClick={() => { setShowHistory((s) => !s); loadHistory(); }}>
            <History size={14} /> {showHistory ? "Hide history" : "Deployment history"}
          </button>
        </div>

        {apps.length === 0 && (
          <div className="dm-empty">Nothing deployed yet. Enter an image above and press Deploy app.</div>
        )}

        <div className="dm-apps">
          {apps.map((a) => {
            const st = STATE_LABEL[a.state] ?? STATE_LABEL.unknown;
            const s = stats[a.container];
            const isRunning = a.state === "running";
            return (
              <article className="dm-app" key={a.id}>
                <header>
                  <div className="dm-app-title">
                    <strong title={a.image}>{a.image}</strong>
                    <span className={`dm-chip dm-${st.tone}`}>{st.text}</span>
                  </div>
                  <p className="dm-hint">{a.statusText}</p>
                </header>

                <dl className="dm-meta">
                  <div><dt>Address</dt><dd>
                    {isRunning ? <a href={a.url} target="_blank" rel="noreferrer">{a.url} <ExternalLink size={12} /></a> : a.url}
                  </dd></div>
                  {!!(a.lanUrls?.length || a.lanUrl) && (
                    <div><dt>On your Wi-Fi</dt><dd className="dm-lan-links">
                      {(a.lanUrls?.length ? a.lanUrls : [a.lanUrl!]).map((url) => (
                        <a key={url} href={url} target="_blank" rel="noreferrer">{url} <ExternalLink size={12} /></a>
                      ))}
                    </dd></div>
                  )}
                  <div><dt>CPU</dt><dd>{isRunning && s ? `${s.cpu.toFixed(1)}%` : "not running"}</dd></div>
                  <div><dt>Memory</dt><dd>{isRunning && s ? `${s.memUsed} of ${s.memLimit}` : "not running"}</dd></div>
                </dl>

                <label className="dm-check">
                  <input type="checkbox" checked={a.autoUpdate} onChange={(e) => saveAuto(a, e.target.checked, a.updateEveryHours)} />
                  <span>Update automatically (last checked {ago(a.lastCheckedAt)})</span>
                </label>

                <div className="dm-actions">
                  {isRunning ? (
                    <>
                      <button className="btn-secondary dm-sm" disabled={pending !== null} onClick={() => lifecycle(a, "stop")}><Square size={13} /> Stop</button>
                      <button className="btn-secondary dm-sm" disabled={pending !== null} onClick={() => lifecycle(a, "restart")}><RotateCw size={13} /> Restart</button>
                    </>
                  ) : (
                    <button className="btn-primary dm-sm" disabled={pending !== null || !dockerOk} onClick={() => lifecycle(a, "start")}>
                      <Play size={13} /> {a.state === "missing" ? "Recreate and start" : "Start"}
                    </button>
                  )}
                  <button className="btn-secondary dm-sm" disabled={!dockerOk || (!!job && !job.done)} onClick={() => update(a)}><Download size={13} /> Update</button>
                  <button className="btn-secondary dm-sm" disabled={!dockerOk || a.state === "missing"} onClick={() => setLogApp(a)}><ScrollText size={13} /> Logs</button>
                  <button className="btn-secondary dm-sm dm-danger" disabled={!dockerOk} onClick={() => remove(a)}><Trash2 size={13} /> Remove</button>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {showHistory && (
        <section className="dm-panel" aria-label="Deployment history">
          <h3>Deployment history</h3>
          {past.length === 0 ? <p className="dm-hint">Nothing yet.</p> : (
            <ul className="dm-history">
              {past.map((h) => (
                <li key={h.id}>
                  <span className={h.ok ? "dm-good" : "dm-bad"}>{h.ok ? <Check size={13} /> : <X size={13} />}</span>
                  <span className="dm-h-main"><strong>{ACTION_LABEL[h.action] ?? h.action}</strong> {h.image}
                    {h.detail && <em> {h.detail}</em>}</span>
                  <time dateTime={h.createdAt}>{new Date(h.createdAt).toLocaleString()}</time>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {logApp && (
        <div className="modal-overlay" onClick={() => setLogApp(null)}>
          <div className="modal-card dm-wide" role="dialog" aria-label={`Logs for ${logApp.image}`} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Logs for {logApp.image}</h3>
              <span className={logLive ? "dm-good" : "dm-hint"}>{logLive ? "Live" : "Stream ended"}</span>
              <button className="dm-icon" aria-label="Close logs" onClick={() => setLogApp(null)}><X size={16} /></button>
            </div>
            <pre className="dm-console dm-logs" ref={logRef}>{logLines.join("\n") || "Waiting for output…"}</pre>
          </div>
        </div>
      )}
    </div>
  );
}
