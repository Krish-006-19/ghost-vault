const $ = (id) => document.getElementById(id);
const state = {
  running: false,
  accessCode: null,
  qrKey: "",
  hostAddress: "",
  publicPort: null,
  qrBusy: false,
};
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

function getHostHelperInstructions() {
  const platform = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent;
  if (/Win/i.test(platform)) {
    return {
      name: "Windows",
      command: "irm https://raw.githubusercontent.com/Krish-006-19/vaulter/main/scripts/start-vaulter-lan.ps1 | iex",
      instructions: "Run this command in Windows PowerShell on the computer hosting Docker. The launcher downloads the matching Windows helper, verifies its SHA-256 checksum, and starts it. Keep the PowerShell window open."
    };
  }
  if (/Mac|iPhone|iPad/i.test(platform)) {
    return {
      name: "macOS",
      command: "curl -fsSL https://raw.githubusercontent.com/Krish-006-19/vaulter/main/scripts/start-vaulter-lan.sh | sh",
      instructions: "Run this command in Terminal on the Mac hosting Docker. The launcher detects Intel vs Apple Silicon, downloads the matching helper, verifies its SHA-256 checksum, and starts it. Keep Terminal open."
    };
  }
  if (/Linux|X11|Ubuntu/i.test(platform)) {
    return {
      name: "Linux",
      command: "curl -fsSL https://raw.githubusercontent.com/Krish-006-19/vaulter/main/scripts/start-vaulter-lan.sh | sh",
      instructions: "Run this command in a terminal on the Linux computer hosting Docker. The launcher detects amd64 vs ARM64, downloads the matching helper, verifies its SHA-256 checksum, and starts it. Keep the terminal open."
    };
  }
  return {
    name: "your host OS",
    command: "https://github.com/Krish-006-19/vaulter/releases/latest",
    instructions: "Open the latest Vaulter Release, download the helper matching this computer's operating system and CPU architecture, then run it on the host computer outside Docker."
  };
}

function configureLanHelperInstructions() {
  const setup = getHostHelperInstructions();
  $("lan-helper-instructions").textContent = setup.instructions;
  $("lan-helper-command").textContent = setup.command;
  $("copy-lan-helper-command").textContent = "Copy " + setup.name + " setup command";
}

function render(data) {
  const vault = data.vault;
  const running = vault.state === "running";
  const starting = vault.state === "starting";
  const stopping = vault.state === "stopping";
  state.running = running;
  state.accessCode = vault.accessCode;
  state.publicPort = vault.publicPort || vault.port;

  $("public-port-label").textContent = `:${vault.publicPort || vault.port}`;
  $("footer-vault-port").textContent = `:${vault.publicPort || vault.port}`;
  $("state-label").textContent = starting ? "Starting vault…" : stopping ? "Stopping vault…" : running ? "Vault is on" : "Vault is off";
  $("state-detail").textContent = running
    ? `Your household dashboard is listening on port ${vault.publicPort || vault.port}.`
    : starting || stopping ? "The host is preparing the service. Keep this page open."
      : "Your files remain safely stored. Start the vault when you need access.";
  $("state-dot").className = `state-dot ${running ? "running" : starting || stopping ? "" : "stopped"}`;
  $("state-badge").textContent = starting ? "Starting" : stopping ? "Stopping" : running ? "Running" : "Stopped";
  $("state-badge").className = `state-badge${running ? " running" : ""}`;
  $("start-button").disabled = running || starting || stopping;
  $("stop-button").disabled = !running || stopping;
  $("open-button").hidden = !running;
  $("open-button").href = running && vault.accessCode
    ? `${vault.localUrl}/?access_code=${encodeURIComponent(vault.accessCode)}` : "#";
  $("connect-card").hidden = !running;
  $("access-code").textContent = running && vault.accessCode ? vault.accessCode : "••••••••";

  const network = data.network || {};
  const suggested = network.publicAddress || "";
  const hostIpInput = $("host-ip");
  state.hostAddress = suggested;
  // Always overwrite the display, including clearing it when the address is lost.
  hostIpInput.value = suggested;
  $("network-status").textContent = suggested
    ? (network.requiresHostHelper
      ? "Host LAN address detected by the companion helper."
      : `Detected host LAN address: ${suggested}`)
    : network.requiresHostHelper
      ? "Host helper not connected. Run the one-time PowerShell setup below."
      : "No private LAN IPv4 address detected. Connect this computer to Wi-Fi or Ethernet.";
  $("lan-helper-setup").hidden = !(network.requiresHostHelper && !suggested);
  if (network.requiresHostHelper && !suggested) configureLanHelperInstructions();

  $("saved-badge").textContent = data.storage.initialized ? "Existing vault data found" : "Ready for first use";
  $("action-note").textContent = running
    ? "The host control panel stays open. Turn off the Vault here when finished."
    : "Only the Vault service stops. The control panel and persistent storage remain available.";
  $("activity-log").textContent = (data.logs || []).join("\n") || "No activity yet.";
  const log = $("activity-log");
  log.scrollTop = log.scrollHeight;

  if (!running || !suggested) {
    state.qrKey = "";
    $("qr-image").hidden = true;
    $("qr-image").removeAttribute("src");
    $("qr-link").hidden = true;
    $("qr-link").removeAttribute("href");
    $("qr-link").textContent = "";
    $("qr-placeholder").hidden = false;
    $("qr-placeholder").querySelector("strong").textContent = running
      ? "Waiting for host LAN address"
      : "Your QR code appears here";
    $("qr-placeholder").querySelector("small").textContent = running
      ? "Connect the host to Wi-Fi/Ethernet and wait for address detection."
      : "Turn on the Vault to generate a connection QR code.";
    $("qr-button").disabled = !running || !suggested;
  } else {
    $("qr-placeholder").querySelector("strong").textContent = "Your QR code appears here";
    $("qr-placeholder").querySelector("small").textContent = "Scan to open this host's Vault.";
    $("qr-button").disabled = false;
    const key = `${suggested}|${state.publicPort}|${state.accessCode}`;
    if (key !== state.qrKey && !state.qrBusy) void generateQr(false);
  }
}

async function generateQr(showToast = true) {
  if (!state.running || !state.accessCode) {
    if (showToast) toast("Turn on the Vault first.", true);
    return;
  }
  if (!state.hostAddress) {
    if (showToast) toast("Waiting for the host LAN address to be detected.", true);
    return;
  }
  if (state.qrBusy) return;
  state.qrBusy = true;
  $("qr-button").disabled = true;
  try {
    // The server chooses the registered host LAN address. The browser cannot
    // override the destination encoded in the QR.
    const data = await request("/api/control/qr");
    $("qr-image").src = data.dataUrl;
    $("qr-image").hidden = false;
    $("qr-placeholder").hidden = true;
    $("qr-link").href = data.url;
    $("qr-link").textContent = data.url;
    $("qr-link").hidden = false;
    state.qrKey = `${data.address}|${data.port}|${state.accessCode}`;
    if (showToast) toast("Connection QR code refreshed.");
  } catch (error) {
    $("network-status").textContent = error.message;
    $("qr-image").hidden = true;
    $("qr-link").hidden = true;
    $("qr-placeholder").hidden = false;
    if (showToast) toast(error.message, true);
  } finally {
    state.qrBusy = false;
    $("qr-button").disabled = !state.running || !state.hostAddress;
  }
}

async function refresh() {
  try { render(await request("/api/control/status")); }
  catch (error) {
    $("state-detail").textContent = error.message;
    toast(error.message, true);
  }
}

$("start-button").addEventListener("click", async () => {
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
  } finally {
    await refresh();
  }
});

$("stop-button").addEventListener("click", async () => {
  if (!confirm("Turn off the Vault for everyone? Your saved files will remain on the persistent Docker volume.")) return;
  $("stop-button").disabled = true;
  try {
    render(await request("/api/control/stop", { method: "POST" }));
    toast("Vault stopped. Your files are still saved.");
  } catch (error) {
    toast(error.message, true);
  } finally {
    await refresh();
  }
});

$("copy-code").addEventListener("click", async () => {
  if (!state.accessCode) return toast("Turn on the Vault first.", true);
  try {
    await navigator.clipboard.writeText(state.accessCode);
    toast("Access code copied.");
  } catch {
    toast(`Access code: ${state.accessCode}`);
  }
});

$("qr-button").addEventListener("click", () => generateQr(true));
$("copy-lan-helper-command").addEventListener("click", async () => {
  const command = $("lan-helper-command").textContent.trim();
  try {
    await navigator.clipboard.writeText(command);
    toast("LAN helper setup command copied. Run it in the host computer's terminal.");
  } catch {
    toast("Copy the PowerShell command shown in the setup panel.", true);
  }
});
$("refresh-button").addEventListener("click", refresh);
void refresh();
setInterval(() => { void refresh(); }, 5000);
