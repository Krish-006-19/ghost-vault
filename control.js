const $ = (id) => document.getElementById(id);
const state = { running: false, accessCode: null };
let toastTimer;

function toast(message, isError = false) {
  const node = $("toast");
  node.textContent = message;
  node.className = `toast show${isError ? " error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.className = "toast", 3600);
}

async function request(url, options = {}) {
  const response = await fetch(url, { cache: "no-store", ...options });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

function render(data) {
  const vault = data.vault;
  const running = vault.state === "running";
  const starting = vault.state === "starting";
  const stopping = vault.state === "stopping";
  state.running = running;
  state.accessCode = vault.accessCode;
const publicPortLabel = $("public-port-label");
const footerVaultPort = $("footer-vault-port");

if (publicPortLabel) {
  publicPortLabel.textContent = `:${vault.publicPort || vault.port}`;
}

if (footerVaultPort) {
  footerVaultPort.textContent = `:${vault.publicPort || vault.port}`;
}

  const label = starting ? "Starting vault…" : stopping ? "Stopping vault…" : running ? "Vault is on" : "Vault is off";
  $("state-label").textContent = label;
  $("state-detail").textContent = running
    ? `Your household dashboard is listening on port ${vault.publicPort || vault.port}.`
    : starting || stopping
      ? "The host is preparing the service. Keep this page open."
      : "Your files remain safely stored. Start the vault when you need access.";
  $("state-dot").className = `state-dot ${running ? "running" : starting || stopping ? "" : "stopped"}`;
  $("state-badge").textContent = starting ? "Starting" : stopping ? "Stopping" : running ? "Running" : "Stopped";
  $("state-badge").className = `state-badge${running ? " running" : ""}`;
  $("start-button").disabled = running || starting || stopping;
  $("stop-button").disabled = !running || stopping;
  $("open-button").hidden = !running;
  $("open-button").href = running && vault.accessCode
    ? `${vault.localUrl}/?access_code=${encodeURIComponent(vault.accessCode)}`
    : "#";
  $("connect-card").hidden = !running;
  $("access-code").textContent = running && vault.accessCode ? vault.accessCode : "••••••••";
  const hostIpInput = $("host-ip");

if (hostIpInput && data.network?.publicAddress && !hostIpInput.value) {
  hostIpInput.value = data.network.publicAddress;
}
  $("saved-badge").textContent = data.storage.initialized ? "Existing vault data found" : "Ready for first use";
  $("action-note").textContent = running
    ? "The host control panel stays open. Turn off the Vault here when finished."
    : "Only the Vault service stops. The control panel and persistent storage remain available.";
  $("activity-log").textContent = (data.logs || []).join("\n") || "No activity yet.";
  const log = $("activity-log");
  log.scrollTop = log.scrollHeight;
}

async function refresh() {
  try { render(await request("/api/control/status")); }
  catch (error) { $("state-detail").textContent = error.message; toast(error.message, true); }
}

$("start-button").addEventListener("click", async () => {
  // Reserve a tab synchronously in the click gesture so popup blockers do not
  // suppress it while the container starts the Vault process.
  window.vaultDashboardTab = window.open("about:blank", "_blank");
  $("start-button").disabled = true;
  $("state-label").textContent = "Starting vault…";
  try {
    const data = await request("/api/control/start", { method: "POST" });
    render(data);
    toast("Vault is on. Opening the dashboard…");
    const dashboardUrl = `${data.vault.localUrl}/?access_code=${encodeURIComponent(data.vault.accessCode || "")}`;
    if (window.vaultDashboardTab && !window.vaultDashboardTab.closed) {
      window.vaultDashboardTab.location.href = dashboardUrl;
    } else {
      toast("Vault is on. Use Open Vault dashboard to open it in a new tab.");
    }
  } catch (error) {
    if (window.vaultDashboardTab && !window.vaultDashboardTab.closed) window.vaultDashboardTab.close();
    toast(error.message, true);
  } finally { await refresh(); }
});

$("stop-button").addEventListener("click", async () => {
  if (!confirm("Turn off the Vault for everyone? Your saved files will remain on the persistent Docker volume.")) return;
  $("stop-button").disabled = true;
  try {
    render(await request("/api/control/stop", { method: "POST" }));
    toast("Vault stopped. Your files are still saved.");
  } catch (error) { toast(error.message, true); }
  finally { await refresh(); }
});

$("copy-code").addEventListener("click", async () => {
  if (!state.accessCode) return toast("Turn on the Vault first.", true);
  try { await navigator.clipboard.writeText(state.accessCode); toast("Access code copied."); }
  catch { toast(`Access code: ${state.accessCode}`); }
});

// $("qr-button").addEventListener("click", async () => {
//   const address = $("host-ip").value.trim();
//   try {
//     await request("/api/control/network-address", {
//       method: "POST",
//       headers: { "Content-Type": "application/json" },
//       body: JSON.stringify({ address }),
//     });
//     const data = await request(`/api/control/qr?address=${encodeURIComponent(address)}`);
//     $("qr-image").src = data.dataUrl;
//     $("qr-image").hidden = false;
//     $("qr-placeholder").hidden = true;
//     $("qr-link").href = data.url;
//     $("qr-link").textContent = data.url;
//     $("qr-link").hidden = false;
//     toast("QR code ready. Scan it using your phone camera.");
//   } catch (error) { toast(error.message, true); }
// });

$("refresh-button").addEventListener("click", refresh);
refresh();
setInterval(refresh, 2500);
