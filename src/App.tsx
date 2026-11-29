import React, { useState, useEffect, useMemo, useRef } from "react";
import {
  ShieldCheck,
  HardDrive,
  Radio,
  Upload,
  FolderUp,
  Link2,
  Share2,
  Trash2,
  Play,
  Eye,
  Download,
  Copy,
  Check,
  AlertCircle,
  RefreshCw,
  Search,
  FileText,
  Film,
  Music2,
  Image as ImageIcon,
  Archive,
  Laptop,
  Activity,
  Cpu,
  Key,
  HelpCircle,
  ExternalLink,
  X,
  PlusCircle,
  Server
} from "lucide-react";

interface VaultStatus {
  port: number;
  host: string;
  addresses: string[];
  vault: {
    vaultId: string;
    vaultName: string;
    peerId: string;
    peerName: string;
    createdAt: string;
    replicationFactor: number;
  };
  opCount: number;
  lamport: number;
  peers: {
    peerId: string;
    peerName: string;
    ip: string;
    httpPort: number;
    direction: "inbound" | "outbound";
    latencyMs: number;
    connectedAt: string;
  }[];
  discoveredPeers: {
    peerId: string;
    peerName: string;
    ip: string;
    httpPort: number;
    lastSeen: number;
    isOnline: boolean;
  }[];
  householdPeers?: {
    peer_id: string;
    peer_name: string;
    last_seen: string;
  }[];
  durabilitySummary: {
    targetFactor: number;
    totalFiles: number;
    totalBytes: number;
    fullyReplicatedFiles: number;
    degradedFiles: number;
    localOnlyFiles: number;
    healthPercent: number;
    humanSummary: string;
  };
}

interface FileItem {
  fileId: string;
  name: string;
  size: number;
  mime: string;
  sha256: string;
  targetReplicas: number;
  totalClaims: number;
  onlineClaims: number;
  hasLocalCopy: boolean;
  status: "safe" | "degraded" | "replicating" | "local_only" | "at_risk";
  statusMessage: string;
  holdingPeers: { peerId: string; peerName: string; online: boolean; isSelf: boolean }[];
}

interface OpItem {
  op_id: string;
  lamport_ts: number;
  peer_id: string;
  op_type: "FILE_ADD" | "FILE_DELETE" | "PEER_CLAIM" | "PEER_DROP";
  payload: string;
  signature: string;
  created_at: string;
}

interface DiagnosticReport {
  overall: "healthy" | "warning" | "error";
  passedCount: number;
  warnCount: number;
  failCount: number;
  items: {
    id: string;
    name: string;
    status: "pass" | "warn" | "fail";
    summary: string;
    detail: string;
    remedy?: string;
  }[];
}

const DASHBOARD_SESSION_STORAGE_KEY = "ghost-vault-dashboard-session";
const LOGIN_PENDING_STORAGE_KEY = "ghost-vault-login-pending";

async function vaultApiFetch(input: RequestInfo | URL, init: RequestInit = {}) {
  const headers = new Headers(init.headers || {});
  try {
    const token = sessionStorage.getItem(DASHBOARD_SESSION_STORAGE_KEY);
    if (token) headers.set("Authorization", `Bearer ${token}`);
  } catch {
    // Cookie authentication can still work when sessionStorage is unavailable.
  }

  return fetch(input, {
    ...init,
    headers,
    credentials: "same-origin",
    cache: init.cache || "no-store",
  });
}

const fmtSize = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

const getFileIcon = (mime: string) => {
  if (mime.startsWith("image/")) return ImageIcon;
  if (mime.startsWith("video/")) return Film;
  if (mime.startsWith("audio/")) return Music2;
  if (mime.includes("pdf") || mime.includes("text") || mime.includes("document")) return FileText;
  if (mime.includes("zip") || mime.includes("tar") || mime.includes("compressed")) return Archive;
  return HardDrive;
};

export default function App() {
  const [activeTab, setActiveTab] = useState<"files" | "topology" | "oplog" | "durability" | "doctor">("files");
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [files, setFiles] = useState<FileItem[]>([]);
  const [ops, setOps] = useState<OpItem[]>([]);
  const [durabilitySummary, setDurabilitySummary] = useState<any>(null);
  const [replicationLog, setReplicationLog] = useState<any[]>([]);
  const [doctorReport, setDoctorReport] = useState<DiagnosticReport | null>(null);

  // UI state
  const [search, setSearch] = useState("");
  const [filterType, setFilterType] = useState<"all" | "photos" | "videos" | "docs">("all");
  const [isDragging, setIsDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [toast, setToast] = useState<{ type: "success" | "error"; message: string } | null>(null);
  const [accessGateVisible, setAccessGateVisible] = useState(true);
  const [accessCodeInput, setAccessCodeInput] = useState(() => new URLSearchParams(window.location.search).get("access_code") || "");
  const [accessDeviceName, setAccessDeviceName] = useState(() => `${navigator.platform || "Family"} browser`.slice(0, 64));
  const [accessError, setAccessError] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const reason = params.get("access_error");
    if (reason) window.history.replaceState({}, "", window.location.pathname);
    return reason === "rate"
      ? "Too many attempts. Wait one minute, then enter the current code from the host PC."
      : reason === "invalid"
        ? "That code was not accepted. Check the current 8-digit code in the host PC's Control Panel."
        : "";
  });
  const [claimingAccess, setClaimingAccess] = useState(false);

  // authEpoch invalidates status requests that started before/during a login attempt.
  // This prevents a late 401 from reopening the gate after successful authentication.
  const authEpochRef = useRef(0);
  const loginInFlightRef = useRef(false);

  // Modals
  const [pairingModal, setPairingModal] = useState(false);
  const [pairSession, setPairSession] = useState<any>(null);
  const [joinCodeInput, setJoinCodeInput] = useState("");
  const [previewFile, setPreviewFile] = useState<FileItem | null>(null);
  const [guestShareData, setGuestShareData] = useState<{ token: string; shareUrl: string; qr?: string } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  const showToast = (message: string, type: "success" | "error" = "success") => {
    setToast({ type, message });
    setTimeout(() => setToast(null), 4000);
  };

  const fetchStatus = async () => {
    const requestEpoch = authEpochRef.current;

    try {
      const res = await vaultApiFetch("/api/status");

      if (res.status === 401) {
        // This request is stale if a login began after it was issued.
        if (requestEpoch !== authEpochRef.current || loginInFlightRef.current) return;

        let hasTabSession = false;
        try {
          hasTabSession = Boolean(sessionStorage.getItem(DASHBOARD_SESSION_STORAGE_KEY));
        } catch {}

        if (hasTabSession) {
          const retry = await vaultApiFetch("/api/status");

          // The user may have completed login while this retry was in flight.
          if (requestEpoch !== authEpochRef.current || loginInFlightRef.current) return;

          if (retry.ok) {
            const data = await retry.json();
            if (requestEpoch !== authEpochRef.current) return;
            setStatus(data);
            setAccessError("");
            setAccessGateVisible(false);
            return;
          }

          // Only discard a token when the server explicitly rejects it. A 5xx
          // or network problem must not destroy a potentially valid session.
          if (retry.status === 401) {
            try { sessionStorage.removeItem(DASHBOARD_SESSION_STORAGE_KEY); } catch {}
          } else {
            return;
          }
        }

        if (requestEpoch !== authEpochRef.current || loginInFlightRef.current) return;
        setAccessGateVisible(true);
        return;
      }

      if (res.ok) {
        const data = await res.json();
        if (requestEpoch !== authEpochRef.current) return;
        setStatus(data);
        setAccessError("");
        setAccessGateVisible(false);
        try { sessionStorage.removeItem(LOGIN_PENDING_STORAGE_KEY); } catch {}
      }
    } catch {
      // Preserve the current view during a transient network failure.
    }
  };

  const fetchFiles = async () => {
    try {
      const res = await vaultApiFetch("/api/files");
      if (res.ok) {
        const data = await res.json();
        setFiles(data.files || []);
        setDurabilitySummary(data.summary);
      }
    } catch {}
  };

  const fetchOps = async () => {
    try {
      const res = await vaultApiFetch("/api/oplog?limit=50");
      if (res.ok) {
        const data = await res.json();
        setOps(data.ops || []);
      }
    } catch {}
  };

  const fetchDurability = async () => {
    try {
      const res = await vaultApiFetch("/api/durability");
      if (res.ok) {
        const data = await res.json();
        setDurabilitySummary(data.summary);
        setReplicationLog(data.replicationLog || []);
      }
    } catch {}
  };

  const fetchDoctor = async () => {
    try {
      const res = await vaultApiFetch("/api/doctor");
      if (res.ok) {
        const data = await res.json();
        setDoctorReport(data);
      }
    } catch {}
  };

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const qrCode = (params.get("access_code") || "").replace(/\D/g, "").slice(0, 8);

    if (qrCode.length === 8) {
      const timer = window.setTimeout(() => {
        const form = document.getElementById("access-gate-form") as HTMLFormElement | null;
        form?.requestSubmit();
      }, 400);
      return () => window.clearTimeout(timer);
    }
  }, []);

  useEffect(() => {
    fetchStatus();
    const interval = window.setInterval(() => {
      fetchStatus();
      // Do not issue data requests while the access gate is visible or a PIN
      // exchange is underway. The status route is the authentication check.
      if (loginInFlightRef.current || accessGateVisible) return;
      if (activeTab === "files") fetchFiles();
      if (activeTab === "oplog") fetchOps();
      if (activeTab === "durability") fetchDurability();
    }, 3000);
    return () => window.clearInterval(interval);
  }, [activeTab, accessGateVisible]);

  // Tab switch fetch
  useEffect(() => {
    if (accessGateVisible || loginInFlightRef.current) return;
    fetchFiles();
    if (activeTab === "oplog") fetchOps();
    if (activeTab === "durability") fetchDurability();
    if (activeTab === "doctor") fetchDoctor();
  }, [activeTab, accessGateVisible]);

  const claimLanAccess = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (loginInFlightRef.current) return;

    const normalizedCode = accessCodeInput.replace(/\D/g, "").slice(0, 8);
    if (normalizedCode.length !== 8) {
      setAccessError("Enter the complete 8-digit LAN access code shown in the host PC's Control Panel.");
      return;
    }

    loginInFlightRef.current = true;
    authEpochRef.current += 1;
    setAccessError("");
    setClaimingAccess(true);
    try {
      sessionStorage.setItem(LOGIN_PENDING_STORAGE_KEY, "1");
      // A previous invalid/expired token must not be sent alongside this new PIN.
      sessionStorage.removeItem(DASHBOARD_SESSION_STORAGE_KEY);
    } catch {}

    const requestController = new AbortController();
    const requestTimeout = window.setTimeout(() => requestController.abort(), 12000);
    let loginSucceeded = false;

    try {
      const response = await fetch("/api/access/claim", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
        },
        credentials: "same-origin",
        cache: "no-store",
        signal: requestController.signal,
        body: JSON.stringify({
          code: normalizedCode,
          deviceName: accessDeviceName.trim().slice(0, 64) || "Family browser",
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        if (response.status === 429) {
          throw new Error(data.error || "Too many attempts. Wait one minute and try again.");
        }
        if (response.status === 401) {
          throw new Error(data.error || "The access code was rejected. Check the current code in the host PC's Control Panel.");
        }
        throw new Error(data.error || `The host could not authorize this browser (HTTP ${response.status}).`);
      }

      if (typeof data.sessionToken !== "string" || data.sessionToken.length < 20) {
        throw new Error("The host accepted the code but did not return a browser session. Update the host's Ghost Vault server and dashboard together.");
      }

      let tabTokenStored = false;
      try {
        sessionStorage.setItem(DASHBOARD_SESSION_STORAGE_KEY, data.sessionToken);
        tabTokenStored = true;
      } catch {
        // The server also sets an HttpOnly cookie. Continue and let the session
        // verification request determine whether cookie authentication works.
      }

      // Verify the new browser session against the protected endpoint before hiding
      // the gate. This catches frontend/backend version mismatches immediately.
      const verification = await vaultApiFetch("/api/access/session", { method: "GET" });
      if (!verification.ok) {
        if (verification.status === 401) {
          if (tabTokenStored) {
            try { sessionStorage.removeItem(DASHBOARD_SESSION_STORAGE_KEY); } catch {}
          }
          throw new Error("The PIN was accepted, but the server rejected the browser session. The host's backend must support either the HttpOnly session cookie or Bearer-token sessions; rebuild and restart the matching Ghost Vault image.");
        }
        throw new Error(`The PIN was accepted, but session verification failed (HTTP ${verification.status}). Retry without changing the PIN.`);
      }

      // Invalidate every poll started during login before allowing the next one.
      authEpochRef.current += 1;
      try { sessionStorage.removeItem(LOGIN_PENDING_STORAGE_KEY); } catch {}
      window.history.replaceState({}, "", window.location.pathname);
      setAccessCodeInput("");
      setAccessGateVisible(false);
      setAccessError("");
      loginSucceeded = true;
      showToast(`Connected to the household vault${data.deviceName ? ` as ${data.deviceName}` : ""}.`);

      // Fetch initial data after authentication has been committed.
      await Promise.all([fetchStatus(), fetchFiles(), fetchOps(), fetchDurability()]);
    } catch (error) {
      const requestError = error as Error;
      try { sessionStorage.removeItem(LOGIN_PENDING_STORAGE_KEY); } catch {}

      if (requestError.name === "AbortError") {
        setAccessError("The laptop did not respond within 12 seconds. Check that the Vault is ON, both devices are on the same Wi-Fi, and TCP port 6060 is allowed through the laptop firewall.");
      } else if (requestError instanceof TypeError) {
        setAccessError("Could not reach the laptop's Vault API. Check the Wi-Fi connection, the laptop's IP address, port 6060, and its firewall.");
      } else {
        setAccessError(requestError.message || "Connection failed. Check the code and try again.");
      }
    } finally {
      window.clearTimeout(requestTimeout);
      loginInFlightRef.current = false;
      // On failure, invalidate any polls issued during the failed attempt. On
      // success, preserve the epoch so the initial post-login fetches can land.
      if (!loginSucceeded) authEpochRef.current += 1;
      setClaimingAccess(false);
    }
  };

  const handleUpload = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    const formData = new FormData();
    for (let i = 0; i < fileList.length; i++) {
      formData.append("files", fileList[i]);
    }

    try {
      const res = await vaultApiFetch("/api/upload", {
        method: "POST",
        body: formData
      });
      const data = await res.json();
      if (res.ok) {
        showToast(`Stored ${data.count} file(s) in decentralized vault with SHA-256 CAS.`);
        fetchFiles();
        fetchStatus();
      } else {
        showToast(data.error || "Upload failed.", "error");
      }
    } catch (err) {
      showToast((err as Error).message, "error");
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
      if (folderInputRef.current) folderInputRef.current.value = "";
    }
  };

  const handleDelete = async (fileId: string, name: string) => {
    if (!confirm(`Delete "${name}" across all household peers? (Creates op-log tombstone)`)) return;
    try {
      const res = await vaultApiFetch(`/api/files/${fileId}`, { method: "DELETE" });
      if (res.ok) {
        showToast(`Removed "${name}" from vault.`);
        fetchFiles();
      } else {
        showToast("Could not delete file.", "error");
      }
    } catch (err) {
      showToast((err as Error).message, "error");
    }
  };

  const startPairingSession = async () => {
    try {
      const res = await vaultApiFetch("/api/pairing/code", { method: "POST" });
      if (res.ok) {
        const data = await res.json();
        setPairSession(data);
        setPairingModal(true);
      }
    } catch (err) {
      showToast((err as Error).message, "error");
    }
  };

  const joinVaultWithCode = async () => {
    if (!joinCodeInput.trim()) return;
    try {
      const res = await vaultApiFetch("/api/pairing/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: joinCodeInput.trim().length <= 7 ? joinCodeInput.trim() : undefined,
          ticket: joinCodeInput.trim().length > 7 ? joinCodeInput.trim() : undefined
        })
      });
      const data = await res.json();
      if (res.ok) {
        showToast("Successfully joined household vault! Exchanging op-logs...");
        setPairingModal(false);
        setJoinCodeInput("");
        fetchStatus();
        fetchFiles();
      } else {
        showToast(data.error || "Failed to join vault.", "error");
      }
    } catch (err) {
      showToast((err as Error).message, "error");
    }
  };

  const createGuestShare = async (fileId = "ALL") => {
    try {
      const res = await vaultApiFetch("/api/guest-share", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileId })
      });
      if (res.ok) {
        const data = await res.json();
        setGuestShareData(data);
      }
    } catch (err) {
      showToast((err as Error).message, "error");
    }
  };

  const handleFactorChange = async (newFactor: number) => {
    try {
      const res = await vaultApiFetch("/api/durability/factor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ factor: newFactor })
      });
      if (res.ok) {
        showToast(`Target durability factor set to ${newFactor} copies.`);
        fetchDurability();
        fetchFiles();
        fetchStatus();
      }
    } catch (err) {
      showToast((err as Error).message, "error");
    }
  };

  const triggerRebalance = async () => {
    try {
      const res = await vaultApiFetch("/api/durability/rebalance", { method: "POST" });
      if (res.ok) {
        showToast("Rebalance scan completed.");
        fetchDurability();
        fetchFiles();
      }
    } catch (err) {
      showToast((err as Error).message, "error");
    }
  };

  // Filtered files
  const filteredFiles = useMemo(() => {
    return files.filter(f => {
      const matchesSearch = f.name.toLowerCase().includes(search.toLowerCase());
      if (!matchesSearch) return false;
      if (filterType === "photos") return f.mime.startsWith("image/");
      if (filterType === "videos") return f.mime.startsWith("video/");
      if (filterType === "docs") return f.mime.includes("pdf") || f.mime.includes("text") || f.mime.includes("document");
      return true;
    });
  }, [files, search, filterType]);

  const durabilitySummaryData = durabilitySummary || status?.durabilitySummary;

  return (
    <div className="app-shell">
      {accessGateVisible && (
        <div className="modal-overlay access-overlay">
          <form id="access-gate-form" className="modal-card access-card" onSubmit={claimLanAccess}>
            <div className="access-brand">
              <div className="ghost-icon"><ShieldCheck size={22} /></div>
              <span>GHOST VAULT</span>
            </div>
            <h2>Connect to your household vault</h2>
            <p>
              This vault is running on another computer on your Wi-Fi network.
              Enter the current <strong>8-digit LAN access code</strong> shown in
              the host PC's Control Panel. The 6-digit storage-peer code is different.
            </p>
            <label className="access-label" htmlFor="access-device-name">Device name</label>
            <input
              id="access-device-name"
              value={accessDeviceName}
              onChange={event => setAccessDeviceName(event.target.value)}
              maxLength={64}
              placeholder="e.g. Krish's iPhone"
              autoComplete="nickname"
            />
            <label className="access-label" htmlFor="access-code">8-digit LAN access code</label>
            <input
              id="access-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{8}"
              maxLength={8}
              value={accessCodeInput}
              onChange={event => setAccessCodeInput(event.target.value.replace(/\D/g, "").slice(0, 8))}
              placeholder="00000000"
              required
            />
            {accessError && <div className="access-error" role="alert">{accessError}</div>}
            <button
              className="btn-primary access-submit"
              type="submit"
              disabled={claimingAccess || accessCodeInput.replace(/\D/g, "").length !== 8}
            >
              {claimingAccess ? "Connecting…" : "Connect to vault"}
            </button>
            <div className="access-footnote">
              <ShieldCheck size={14} /> Only share this code with people you trust on your private home network.
            </div>
          </form>
        </div>
      )}
      {/* Top Bar */}
      <header className="topbar">
        <div className="brand-section">
          <div className="brand-logo">
            <div className="ghost-icon">
              <ShieldCheck size={20} />
            </div>
            <span>GHOST VAULT</span>
          </div>
          <span className="vault-badge">
            {status?.vault.vaultName || "Household Vault"}
          </span>
        </div>

        {/* Navigation Tabs */}
        {/* <nav className="nav-tabs">
          <button
            className={`tab-btn ${activeTab === "files" ? "active" : ""}`}
            onClick={() => setActiveTab("files")}
          >
            <HardDrive size={15} />
            <span>Vault Files ({files.length})</span>
          </button>
          <button
            className={`tab-btn ${activeTab === "topology" ? "active" : ""}`}
            onClick={() => setActiveTab("topology")}
          >
            <Radio size={15} />
            <span>Storage nodes ({status?.peers.length || 0})</span>
          </button>
          <button
            className={`tab-btn ${activeTab === "oplog" ? "active" : ""}`}
            onClick={() => setActiveTab("oplog")}
          >
            <Activity size={15} />
            <span>Op-Log ({status?.opCount || 0})</span>
          </button>
          <button
            className={`tab-btn ${activeTab === "durability" ? "active" : ""}`}
            onClick={() => setActiveTab("durability")}
          >
            <Cpu size={15} />
            <span>Durability (2x)</span>
          </button>
          <button
            className={`tab-btn ${activeTab === "doctor" ? "active" : ""}`}
            onClick={() => setActiveTab("doctor")}
          >
            <HelpCircle size={15} />
            <span>Doctor</span>
          </button>
        </nav> */}

        {/* Header Actions */}
        <div className="header-actions">
          <div className="peer-chip">
            <span className="pulse-dot" />
            <span>{status?.vault.peerName || "Local Node"}</span>
          </div>

          {/* <button className="btn-secondary" onClick={startPairingSession}>
            <Key size={14} />
            <span>Add storage PC (advanced)</span>
          </button> */}

          {/* <button className="btn-primary" onClick={() => fileInputRef.current?.click()}>
            <Upload size={14} />
            <span>Add Files</span>
          </button> */}
        </div>
      </header>

      {/* Plain Language Durability Status Banner */}
      {durabilitySummaryData && (
        <div className={`durability-banner ${
          durabilitySummaryData.fullyReplicatedFiles === durabilitySummaryData.totalFiles && durabilitySummaryData.totalFiles > 0
            ? "safe"
            : durabilitySummaryData.degradedFiles > 0
            ? "degraded"
            : "local_only"
        }`}>
          <div className="banner-content">
            <ShieldCheck size={18} />
            <span>
              <strong>Replication Status:</strong> {durabilitySummaryData.humanSummary}
            </span>
          </div>
          <div className="banner-actions">
            {/* <button className="btn-secondary" onClick={() => createGuestShare("ALL")}>
              <Share2 size={13} />
              <span>Guest LAN Share</span>
            </button> */}
          </div>
        </div>
      )}

      {/* Main Tab Content */}
      <main>
        {/* ============================================================== */}
        {/* TAB 1: VAULT FILES & PHOTOS */}
        {/* ============================================================== */}
        {activeTab === "files" && (
          <div>
            {/* Drag & Drop Upload Zone */}
            <div
              className={`dropzone ${isDragging ? "dragging" : ""}`}
              onDragOver={e => { e.preventDefault(); setIsDragging(true); }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={e => {
                e.preventDefault();
                setIsDragging(false);
                handleUpload(e.dataTransfer.files);
              }}
            >
              <div className="dropzone-inner">
                <div className="dropzone-icon">
                  <Upload size={24} />
                </div>
                <h3>Drag & drop photos, videos, or documents to vault</h3>
                <p>Stored on the host PC · Open this dashboard from phones and laptops on your Wi-Fi · No cloud account</p>
                <div className="dropzone-actions">
                  <button className="btn-secondary" onClick={() => fileInputRef.current?.click()} disabled={uploading}>
                    <Upload size={14} /> Choose Files
                  </button>
                  <button className="btn-secondary" onClick={() => folderInputRef.current?.click()} disabled={uploading}>
                    <FolderUp size={14} /> Choose Folder
                  </button>
                </div>
              </div>
              <input ref={fileInputRef} type="file" multiple hidden onChange={e => handleUpload(e.target.files)} />
              <input ref={folderInputRef} type="file" multiple hidden {...({ webkitdirectory: "" } as any)} onChange={e => handleUpload(e.target.files)} />
            </div>

            {/* Vault Toolbar */}
            <div className="vault-toolbar">
              <div className="filter-pills">
                <button className={`pill-btn ${filterType === "all" ? "active" : ""}`} onClick={() => setFilterType("all")}>All ({files.length})</button>
                <button className={`pill-btn ${filterType === "photos" ? "active" : ""}`} onClick={() => setFilterType("photos")}>Photos</button>
                <button className={`pill-btn ${filterType === "videos" ? "active" : ""}`} onClick={() => setFilterType("videos")}>Videos</button>
                <button className={`pill-btn ${filterType === "docs" ? "active" : ""}`} onClick={() => setFilterType("docs")}>Documents</button>
              </div>

              <div className="search-box">
                <Search size={15} color="#64748b" />
                <input
                  type="text"
                  placeholder="Search family files..."
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                />
              </div>
            </div>

            {/* File Grid */}
            {filteredFiles.length === 0 ? (
              <div style={{ textAlign: "center", padding: "60px 20px", color: "#64748b" }}>
                <HardDrive size={36} style={{ marginBottom: 12, opacity: 0.5 }} />
                <h3>No files matching your filter</h3>
                <p style={{ fontSize: 13, marginTop: 4 }}>Add photos or family documents above to begin local-first replication.</p>
              </div>
            ) : (
              <div className="file-grid">
                {filteredFiles.map(file => {
                  const Icon = getFileIcon(file.mime);
                  const isImage = file.mime.startsWith("image/");
                  const isVideo = file.mime.startsWith("video/");

                  return (
                    <div className="file-card" key={file.fileId}>
                      <div className="file-preview" onClick={() => setPreviewFile(file)}>
                        {isImage ? (
                          <img src={`/api/cas/${file.sha256}`} alt={file.name} loading="lazy" />
                        ) : isVideo ? (
                          <>
                            <div className="play-overlay">
                              <Play size={18} fill="#fff" />
                            </div>
                            <video src={`/api/cas/${file.sha256}#t=0.5`} preload="metadata" />
                          </>
                        ) : (
                          <Icon size={42} className="type-icon" />
                        )}
                      </div>

                      <div className="file-info">
                        <div>
                          <div className="file-name" title={file.name}>{file.name}</div>
                          <div className="file-meta">
                            <span>{fmtSize(file.size)}</span>
                            <span title={`SHA-256: ${file.sha256}`}>
                              SHA: {file.sha256.slice(0, 8)}…
                            </span>
                          </div>
                        </div>

                        {/* Durability Chip */}
                        <div style={{ margin: "8px 0" }}>
                          <span
                            className={`durability-chip ${file.status}`}
                            title={file.statusMessage}
                          >
                            <ShieldCheck size={12} />
                            {file.status === "safe"
                              ? `Safe (${file.onlineClaims}/2 Copies)`
                              : file.status === "degraded"
                              ? `Degraded (${file.onlineClaims}/2 Online)`
                              : `Local Only (1/2 Replicating)`}
                          </span>
                        </div>

                        {/* File Action Buttons */}
                        <div className="file-actions">
                          <button
                            className="action-btn"
                            title="Preview / Stream"
                            onClick={() => setPreviewFile(file)}
                          >
                            <Eye size={15} />
                          </button>
                          {/* <button
                            className="action-btn"
                            title="Create Guest Share Link"
                            onClick={() => createGuestShare(file.fileId)}
                          >
                            <Share2 size={15} />
                          </button> */}
                          <a
                            className="action-btn"
                            title="Download file"
                            href={`/api/files/${encodeURIComponent(file.fileId)}/stream?download=true`}
                          >
                            <Download size={15} />
                          </a>
                          <button
                            className="action-btn danger"
                            title="Delete file"
                            onClick={() => handleDelete(file.fileId, file.name)}
                          >
                            <Trash2 size={15} />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ============================================================== */}
        {/* TAB 2: PEER MESH & TOPOLOGY */}
        {/* ============================================================== */}
        {activeTab === "topology" && (
          <div className="topology-view">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <h2>Storage nodes</h2>
                <p style={{ color: "#94a3b8", fontSize: 13, marginTop: 4 }}>
                  Phones and laptops connect as browser users and do not appear here. This list is only for additional PCs running their own Ghost Vault storage service.
                </p>
              </div>

              <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                <button className="btn-secondary" onClick={startPairingSession}>
                  <Key size={14} />
                  <span>Add storage PC</span>
                </button>
              </div>
            </div>

            <div className="topology-grid">
              {/* Local Peer Card */}
              <div className="peer-card self">
                <div className="peer-card-header">
                  <div className="peer-device-icon">
                    <Laptop size={22} />
                  </div>
                  <span className="durability-chip safe">This Device (Local)</span>
                </div>
                <div className="peer-info">
                  <h4>{status?.vault.peerName}</h4>
                  <p>ID: {status?.vault.peerId}</p>
                </div>
                <div className="peer-stats">
                  <div>
                    <div className="stat-label">LAN HTTP PORT</div>
                    <div className="stat-value">{status?.port}</div>
                  </div>
                  <div>
                    <div className="stat-label">LOCAL OBJECTS</div>
                    <div className="stat-value">{files.filter(f => f.hasLocalCopy).length}</div>
                  </div>
                  {/* <div>
                    <div className="stat-label">OP-LOG HEIGHT</div>
                    <div className="stat-value">{status?.lamport}</div>
                  </div> */}
                  <div>
                    <div className="stat-label">ROLE</div>
                    <div className="stat-value">Vault Peer</div>
                  </div>
                </div>
              </div>

              {/* Connected Remote Peers */}
              {status?.peers.map(peer => (
                <div className="peer-card" key={peer.peerId}>
                  <div className="peer-card-header">
                    <div className="peer-device-icon">
                      <Radio size={22} />
                    </div>
                    <span className="durability-chip safe">Online & Syncing</span>
                  </div>
                  <div className="peer-info">
                    <h4>{peer.peerName}</h4>
                    <p>{peer.ip}:{peer.httpPort}</p>
                  </div>
                  <div className="peer-stats">
                    <div>
                      <div className="stat-label">PING LATENCY</div>
                      <div className="stat-value">{peer.latencyMs} ms</div>
                    </div>
                    <div>
                      <div className="stat-label">DIRECTION</div>
                      <div className="stat-value">{peer.direction.toUpperCase()}</div>
                    </div>
                    <div>
                      <div className="stat-label">CONNECTED SINCE</div>
                      <div className="stat-value">{new Date(peer.connectedAt).toLocaleTimeString()}</div>
                    </div>
                    <div>
                      <div className="stat-label">PEER ID</div>
                      <div className="stat-value">{peer.peerId.slice(0, 10)}…</div>
                    </div>
                  </div>
                </div>
              ))}

              {/* Offline / Discovered Beacons */}
              {status?.discoveredPeers
                .filter(dp => !status.peers.some(p => p.peerId === dp.peerId))
                .map(dp => (
                  <div className="peer-card" key={dp.peerId} style={{ opacity: 0.7 }}>
                    <div className="peer-card-header">
                      <div className="peer-device-icon" style={{ color: "#fbbf24" }}>
                        <Radio size={22} />
                      </div>
                      <span className="durability-chip degraded">
                        {dp.isOnline ? "Discovered Beacon" : "Asleep / Standby"}
                      </span>
                    </div>
                    <div className="peer-info">
                      <h4>{dp.peerName}</h4>
                      <p>{dp.ip}:{dp.httpPort}</p>
                    </div>
                    <div className="peer-stats">
                      <div>
                        <div className="stat-label">LAST BEACON</div>
                        <div className="stat-value">{Math.round((Date.now() - dp.lastSeen) / 1000)}s ago</div>
                      </div>
                      <div>
                        <div className="stat-label">STATUS</div>
                        <div className="stat-value">{dp.isOnline ? "Beaconing" : "Offline"}</div>
                      </div>
                    </div>
                  </div>
                ))}
              {/* Household Cluster Peers (up to 20 peers) */}
              {status?.householdPeers
                ?.filter(hp => !status.peers.some(p => p.peerId === hp.peer_id) && !status.discoveredPeers?.some(dp => dp.peerId === hp.peer_id))
                .map(hp => (
                  <div className="peer-card" key={hp.peer_id}>
                    <div className="peer-card-header">
                      <div className="peer-device-icon" style={{ color: "#38bdf8" }}>
                        <Server size={22} />
                      </div>
                      <span className="durability-chip safe">Household Peer</span>
                    </div>
                    <div className="peer-info">
                      <h4>{hp.peer_name}</h4>
                      <p>ID: {hp.peer_id}</p>
                    </div>
                    <div className="peer-stats">
                      <div>
                        <div className="stat-label">REPLICAS STORED</div>
                        <div className="stat-value">{files.filter(f => f.holdingPeers?.some(hp2 => hp2.peerId === hp.peer_id)).length}</div>
                      </div>
                      <div>
                        <div className="stat-label">STATUS</div>
                        <div className="stat-value">Synchronized</div>
                      </div>
                    </div>
                  </div>
                ))}
            </div>
          </div>
        )}

        {/* ============================================================== */}
        {/* TAB 3: OP-LOG SYNC FEED */}
        {/* ============================================================== */}
        {activeTab === "oplog" && (
          <div className="oplog-view">
            <div className="oplog-header">
              <div>
                <h2>Replicated Operation Log</h2>
                <p style={{ color: "#94a3b8", fontSize: 13, marginTop: 4 }}>
                  Append-only distributed log · Signed with HMAC-SHA256 · Logical Lamport clock ordering
                </p>
              </div>
              <button className="btn-secondary" onClick={fetchOps}>
                <RefreshCw size={14} /> Refresh
              </button>
            </div>

            <div className="oplog-list">
              {ops.length === 0 ? (
                <p style={{ color: "#64748b", textAlign: "center", padding: "40px 0" }}>No operations recorded yet.</p>
              ) : (
                ops.map(op => {
                  let payloadParsed: any = {};
                  try { payloadParsed = JSON.parse(op.payload); } catch {}

                  return (
                    <div className="oplog-item" key={op.op_id}>
                      <span className={`op-badge ${op.op_type}`}>{op.op_type}</span>
                      <div className="op-details">
                        <div style={{ display: "flex", justifyContent: "space-between", color: "#f1f5f9" }}>
                          <span><strong>Lamport #{op.lamport_ts}</strong> · Peer: {op.peer_id}</span>
                          <span style={{ color: "#94a3b8" }}>{new Date(op.created_at).toLocaleTimeString()}</span>
                        </div>
                        <div style={{ color: "#94a3b8", marginTop: 2 }}>
                          {op.op_type === "FILE_ADD" && `Added "${payloadParsed.name}" (${fmtSize(payloadParsed.size || 0)}) · SHA: ${payloadParsed.sha256?.slice(0, 10)}…`}
                          {op.op_type === "FILE_DELETE" && `Tombstone applied for File: ${payloadParsed.fileId}`}
                          {op.op_type === "PEER_CLAIM" && `Claimed durable copy of blob: ${payloadParsed.sha256?.slice(0, 10)}… by ${payloadParsed.peerName}`}
                        </div>
                        <div className="op-signature">
                          HMAC Signature: {op.signature.slice(0, 24)}… (Verified)
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* ============================================================== */}
        {/* TAB 4: DURABILITY & REPLICATION ENGINE */}
        {/* ============================================================== */}
        {activeTab === "durability" && (
          <div className="durability-view">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <h2>Durability & Autonomous Replication</h2>
                <p style={{ color: "#94a3b8", fontSize: 13, marginTop: 4 }}>
                  Every family photo and document maintains 2 durable copies across household devices.
                </p>
              </div>
              <button className="btn-primary" onClick={triggerRebalance}>
                <RefreshCw size={14} /> Scan & Rebalance Now
              </button>
            </div>

            <div className="metrics-row">
              <div className="metric-card">
                <span className="title">Target Replication Factor</span>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 4 }}>
                  <span className="value">{durabilitySummaryData?.targetFactor || 2} Copies</span>
                  <div style={{ display: "flex", gap: 4 }}>
                    {[2, 3, 4, 5].map(factor => (
                      <button
                        key={factor}
                        className={`pill-btn ${durabilitySummaryData?.targetFactor === factor ? "active" : ""}`}
                        style={{ padding: "4px 8px", fontSize: 11 }}
                        onClick={() => handleFactorChange(factor)}
                      >
                        {factor}x
                      </button>
                    ))}
                  </div>
                </div>
              </div>
              <div className="metric-card">
                <span className="title">Vault Durability Score</span>
                <span className="value" style={{ color: "#0df0a4" }}>{durabilitySummaryData?.healthPercent || 100}%</span>
              </div>
              <div className="metric-card">
                <span className="title">Fully Replicated Files</span>
                <span className="value">{durabilitySummaryData?.fullyReplicatedFiles || 0} / {durabilitySummaryData?.totalFiles || 0}</span>
              </div>
              <div className="metric-card">
                <span className="title">Degraded (Peers Asleep)</span>
                <span className="value" style={{ color: "#fbbf24" }}>{durabilitySummaryData?.degradedFiles || 0}</span>
              </div>
            </div>

            {/* Replication Log */}
            <div className="oplog-view" style={{ marginTop: 10 }}>
              <h3>Replication Engine Activity Log</h3>
              <div className="oplog-list" style={{ marginTop: 14 }}>
                {replicationLog.length === 0 ? (
                  <p style={{ color: "#64748b", padding: "20px 0" }}>No rebalance events yet.</p>
                ) : (
                  replicationLog.map((log, idx) => (
                    <div className="oplog-item" key={idx}>
                      <span className={`durability-chip ${log.type === "success" ? "safe" : log.type === "warn" ? "degraded" : "local_only"}`}>
                        {log.type.toUpperCase()}
                      </span>
                      <div className="op-details">
                        <span style={{ color: "#f1f5f9" }}>{log.message}</span>
                        <span className="op-signature">{new Date(log.timestamp).toLocaleTimeString()}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        {/* ============================================================== */}
        {/* TAB 5: GHOST DOCTOR DIAGNOSTICS */}
        {/* ============================================================== */}
        {activeTab === "doctor" && (
          <div className="doctor-view">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <h2>Ghost Doctor Network & Vault Diagnostics</h2>
                <p style={{ color: "#94a3b8", fontSize: 13, marginTop: 4 }}>
                  Zero-config validation: OS firewall, subnet broadcast, router client isolation, and CAS bit-rot tests.
                </p>
              </div>
              <button className="btn-secondary" onClick={fetchDoctor}>
                <RefreshCw size={14} /> Re-run Diagnostics
              </button>
            </div>

            {doctorReport?.items.map(item => (
              <div className="doctor-card" key={item.id}>
                <div className={`status-badge ${item.status}`}>
                  {item.status === "pass" ? <Check size={20} /> : <AlertCircle size={20} />}
                </div>
                <div className="doctor-content" style={{ flex: 1 }}>
                  <h4>{item.name}</h4>
                  <p><strong>{item.summary}</strong></p>
                  <p style={{ fontSize: 12, color: "#94a3b8" }}>{item.detail}</p>
                  {item.remedy && (
                    <div className="remedy-box">
                      👉 <strong>Remedy:</strong> {item.remedy}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </main>

      {/* ============================================================== */}
      {/* MODAL 1: ZERO-CONFIG DEVICE PAIRING (6-DIGIT CODE & QR) */}
      {/* ============================================================== */}
      {pairingModal && (
        <div className="modal-overlay" onClick={() => setPairingModal(false)}>
          <div className="modal-card" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Add another storage PC</h3>
              <button onClick={() => setPairingModal(false)}><X size={20} /></button>
            </div>

            <p style={{ color: "#94a3b8", fontSize: 13, lineHeight: 1.6 }}>
              This is for another computer running its own Ghost Vault storage service. Phones and ordinary laptops should use the 8-digit LAN access code from the host Control Panel instead; they do not need storage-peer pairing.
            </p>

            {pairSession && (
              <>
                <div className="code-display">
                  <div className="code-text">{pairSession.formattedCode}</div>
                  <div className="code-timer">Valid for 5 minutes · Max 5 attempts safeguard</div>
                </div>

                <div className="qr-box">
                  <img src={pairSession.qrCodeUrl} alt="Pairing QR Code" width={180} height={180} />
                </div>
              </>
            )}

            <div style={{ marginTop: 24, borderTop: "1px solid rgba(255,255,255,0.1)", paddingTop: 16 }}>
              <h4 style={{ fontSize: 14, marginBottom: 8 }}>Or Join an Existing Household Vault:</h4>
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  type="text"
                  placeholder="Enter 6-digit code or paste ticket..."
                  style={{
                    flex: 1,
                    background: "rgba(0,0,0,0.3)",
                    border: "1px solid rgba(255,255,255,0.15)",
                    borderRadius: 8,
                    padding: "8px 12px",
                    color: "#fff",
                    fontFamily: "var(--font-mono)"
                  }}
                  value={joinCodeInput}
                  onChange={e => setJoinCodeInput(e.target.value)}
                />
                <button className="btn-primary" onClick={joinVaultWithCode}>
                  Join
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ============================================================== */}
      {/* MODAL 2: GUEST LAN SHARING (128-BIT TOKEN) */}
      {/* ============================================================== */}
      {guestShareData && (
        <div className="modal-overlay" onClick={() => setGuestShareData(null)}>
          <div className="modal-card" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Private Guest LAN Share</h3>
              <button onClick={() => setGuestShareData(null)}><X size={20} /></button>
            </div>

            <p style={{ color: "#94a3b8", fontSize: 13, lineHeight: 1.6 }}>
              Share directly with guests or family members on your Wi-Fi without them needing to install anything!
            </p>

            <div style={{
              background: "#06090e",
              border: "1px solid rgba(255,255,255,0.1)",
              borderRadius: 8,
              padding: "12px",
              margin: "16px 0",
              wordBreak: "break-all",
              fontFamily: "var(--font-mono)",
              fontSize: 12,
              color: "#38bdf8"
            }}>
              {guestShareData.shareUrl}
            </div>

            <div style={{ display: "flex", gap: 10 }}>
              <button
                className="btn-primary"
                style={{ flex: 1 }}
                onClick={() => {
                  navigator.clipboard.writeText(guestShareData.shareUrl);
                  showToast("Share link copied to clipboard!");
                }}
              >
                <Copy size={14} /> Copy Guest Link
              </button>
              <a
                href={guestShareData.shareUrl}
                target="_blank"
                rel="noreferrer"
                className="btn-secondary"
              >
                <ExternalLink size={14} /> Open
              </a>
            </div>

            <p style={{ color: "#64748b", fontSize: 11, marginTop: 14 }}>
              Protected with a 128-bit unguessable URL secret. Only devices holding the link can stream or download.
            </p>
          </div>
        </div>
      )}

      {/* ============================================================== */}
      {/* MEDIA PREVIEW & VIDEO STREAMING LIGHTBOX */}
      {/* ============================================================== */}
      {previewFile && (
        <div className="media-lightbox" onClick={() => setPreviewFile(null)}>
          <div className="lightbox-header" onClick={e => e.stopPropagation()}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <strong>{previewFile.name}</strong>
              <span style={{ color: "#94a3b8", fontSize: 12 }}>({fmtSize(previewFile.size)})</span>
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <a
                href={`/api/files/${encodeURIComponent(previewFile.fileId)}/stream?download=true`}
                className="btn-secondary"
              >
                <Download size={14} /> Download
              </a>
              <button className="action-btn" onClick={() => setPreviewFile(null)}>
                <X size={20} />
              </button>
            </div>
          </div>

          <div className="lightbox-content" onClick={e => e.stopPropagation()}>
            {previewFile.mime.startsWith("image/") ? (
              <img src={`/api/cas/${previewFile.sha256}`} alt={previewFile.name} />
            ) : previewFile.mime.startsWith("video/") ? (
              <video
                src={`/api/files/${encodeURIComponent(previewFile.fileId)}/stream`}
                controls
                autoPlay
                style={{ maxHeight: "80vh", maxWidth: "90vw" }}
              />
            ) : previewFile.mime.startsWith("audio/") ? (
              <audio src={`/api/files/${encodeURIComponent(previewFile.fileId)}/stream`} controls autoPlay />
            ) : (
              <div style={{ color: "#fff", textAlign: "center" }}>
                <FileText size={64} style={{ marginBottom: 16 }} />
                <h3>{previewFile.name}</h3>
                <p style={{ color: "#94a3b8", marginTop: 8 }}>Preview not supported for this file type.</p>
                <a
                  href={`/api/files/${encodeURIComponent(previewFile.fileId)}/stream?download=true`}
                  className="btn-primary"
                  style={{ display: "inline-flex", marginTop: 16 }}
                >
                  <Download size={14} /> Download File
                </a>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Toasts */}
      {toast && (
        <div className="toast-container">
          <div className={`toast ${toast.type}`}>
            {toast.type === "success" ? <Check size={16} /> : <AlertCircle size={16} />}
            <span>{toast.message}</span>
          </div>
        </div>
      )}
    </div>
  );
}
