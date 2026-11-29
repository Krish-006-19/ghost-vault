'use strict';
// Desktop shell: starts the Ghost Vault server, then shows it in its own window.
// Run with:  npm run desktop      (builds the UI first, then opens the window)
//
// The server runs as a separate Node process, so it needs Node 22+ on your PATH
// (or set GHOST_NODE to a node binary). See README for packaging into a one-click installer.
const { app, BrowserWindow, shell, dialog } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT || 6060);
const ORIGIN = `http://127.0.0.1:${PORT}`;

let server = null;
let win = null;
let recentOutput = [];

function ping() {
  return new Promise((resolve) => {
    const req = http.get(`${ORIGIN}/api/status`, (res) => { res.resume(); resolve(res.statusCode === 200); });
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => { req.destroy(); resolve(false); });
  });
}

async function waitForServer(timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await ping()) return true;
    if (server && server.exitCode !== null) return false;
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

function startServer() {
  server = spawn(process.env.GHOST_NODE || 'node', ['--import', 'tsx', 'server/index.ts'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const keep = (chunk) => { recentOutput = recentOutput.concat(chunk.toString().split(/\r?\n/)).filter(Boolean).slice(-15); };
  server.stdout.on('data', keep);
  server.stderr.on('data', keep);
  server.on('error', (e) => {
    recentOutput.push(e.code === 'ENOENT'
      ? 'Node.js was not found. Install Node 22 or newer from nodejs.org, then reopen Ghost Vault.'
      : e.message);
  });
}

async function createWindow() {
  win = new BrowserWindow({
    width: 1360, height: 900, minWidth: 900, minHeight: 600,
    backgroundColor: '#06090e', title: 'Ghost Vault', autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const openOutside = (url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); };
  win.webContents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; }); // "Open app" links use your browser
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(ORIGIN)) { e.preventDefault(); openOutside(url); } });
  await win.loadURL(ORIGIN);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

  app.whenReady().then(async () => {
    if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
      dialog.showErrorBox('Ghost Vault', 'The interface has not been built yet. Run "npm run desktop" (it builds first) or "npm run build".');
      return app.quit();
    }
    if (!(await ping())) startServer(); // reuse a server that is already running on this port
    if (!(await waitForServer())) {
      dialog.showErrorBox('Ghost Vault could not start', recentOutput.join('\n') || 'The server did not respond in time.');
      return app.quit();
    }
    await createWindow();
  });

  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { if (server && server.exitCode === null) server.kill(); });
}
