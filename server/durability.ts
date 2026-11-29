import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { getDatabase, getVaultMeta, setVaultMetaValue } from "./db.ts";
import type { FileRecord, PeerClaim } from "./db.ts";
import { hasBlob, computeFileHashAndStore, getCasDir } from "./cas.ts";
import { claimBlobOp } from "./oplog.ts";

export interface FileDurabilityInfo {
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

export interface VaultDurabilitySummary {
  targetFactor: number;
  totalFiles: number;
  totalBytes: number;
  fullyReplicatedFiles: number;
  degradedFiles: number;
  localOnlyFiles: number;
  healthPercent: number;
  humanSummary: string;
}

// Track active replication jobs in progress
const activeReplications = new Set<string>(); // set of sha256 strings
const replicationLog: { timestamp: string; message: string; type: "info" | "success" | "warn" }[] = [];

export function logRebalance(message: string, type: "info" | "success" | "warn" = "info") {
  replicationLog.unshift({ timestamp: new Date().toISOString(), message, type });
  if (replicationLog.length > 50) replicationLog.pop();
}

export function getReplicationLog() {
  return [...replicationLog];
}

export function setTargetReplicationFactor(factor: number) {
  const clean = Math.max(1, Math.min(20, Math.floor(factor)));
  setVaultMetaValue("replication_factor", String(clean));
  logRebalance(`Replication factor updated to ${clean} copies across household peers.`, "info");
  return clean;
}

/**
 * Rendezvous Hashing (Highest Random Weight - HRW)
 * Deterministically ranks peers for a given blob hash to distribute storage evenly
 * across 2 to 20+ household devices without a central coordinator.
 */
export function getDesignatedPeersForBlob(
  sha256: string,
  candidatePeers: { peerId: string; peerName: string }[],
  targetFactor: number
): { peerId: string; peerName: string }[] {
  const scored = candidatePeers.map(p => {
    const hash = crypto.createHash("sha256").update(`${sha256}:${p.peerId}`).digest("hex");
    return { ...p, score: hash };
  });

  scored.sort((a, b) => b.score.localeCompare(a.score));
  return scored.slice(0, targetFactor);
}

export function evaluateFileDurability(
  file: FileRecord,
  targetFactor: number,
  onlinePeerIds: Set<string>
): FileDurabilityInfo {
  const db = getDatabase();
  const meta = getVaultMeta();
  const hasLocal = hasBlob(file.sha256);

  const claims = db.prepare(`
    SELECT sha256, peer_id, peer_name, updated_at
    FROM peer_claims
    WHERE sha256 = ?
  `).all(file.sha256) as PeerClaim[];

  // Also include self if hasLocal is true but not yet claimed in DB
  const knownPeerIds = new Set(claims.map(c => c.peer_id));
  if (hasLocal && !knownPeerIds.has(meta.peerId)) {
    claims.push({
      sha256: file.sha256,
      peer_id: meta.peerId,
      peer_name: meta.peerName,
      updated_at: new Date().toISOString()
    });
  }

  const holdingPeers = claims.map(c => {
    const isSelf = c.peer_id === meta.peerId;
    const online = isSelf || onlinePeerIds.has(c.peer_id);
    return {
      peerId: c.peer_id,
      peerName: c.peer_name,
      online,
      isSelf
    };
  });

  const totalClaims = holdingPeers.length;
  const onlineClaims = holdingPeers.filter(p => p.online).length;

  let status: FileDurabilityInfo["status"] = "local_only";
  let statusMessage = "";

  if (activeReplications.has(file.sha256)) {
    status = "replicating";
    statusMessage = "Replicating: Downloading a durable copy from peer...";
  } else if (onlineClaims >= targetFactor) {
    status = "safe";
    const peerNames = holdingPeers.filter(p => p.online).map(p => p.peerName).join(" & ");
    statusMessage = `Protected: Durable copies verified on ${peerNames} (${onlineClaims}/${targetFactor} online).`;
  } else if (totalClaims >= targetFactor && onlineClaims < targetFactor) {
    status = "degraded";
    const offlinePeers = holdingPeers.filter(p => !p.online).map(p => p.peerName);
    const asleepName = offlinePeers[0] || "Another device";
    statusMessage = `${asleepName} is asleep. Your file is safe on ${onlineClaims} other device.`;
  } else if (totalClaims === 1 && hasLocal) {
    status = "local_only";
    if (onlinePeerIds.size === 0) {
      statusMessage = "Stored on this device only. Waiting for a second peer to come online to reach 2 copies.";
    } else {
      statusMessage = "Stored on this device. Syncing replica to household peer...";
    }
  } else {
    status = "at_risk";
    statusMessage = `Under-replicated (${onlineClaims}/${targetFactor} copies). More peers needed.`;
  }

  return {
    fileId: file.file_id,
    name: file.name,
    size: file.size,
    mime: file.mime,
    sha256: file.sha256,
    targetReplicas: targetFactor,
    totalClaims,
    onlineClaims,
    hasLocalCopy: hasLocal,
    status,
    statusMessage,
    holdingPeers
  };
}

export function getVaultDurability(onlinePeerIds: Set<string>): {
  summary: VaultDurabilitySummary;
  files: FileDurabilityInfo[];
} {
  const db = getDatabase();
  const meta = getVaultMeta();
  const targetFactor = meta.replicationFactor || 2;

  const activeFiles = db.prepare(`
    SELECT * FROM files
    WHERE deleted = 0
    ORDER BY created_at DESC
  `).all() as FileRecord[];

  const files = activeFiles.map(f => evaluateFileDurability(f, targetFactor, onlinePeerIds));

  const totalFiles = files.length;
  const totalBytes = files.reduce((acc, f) => acc + f.size, 0);
  const fullyReplicatedFiles = files.filter(f => f.status === "safe").length;
  const degradedFiles = files.filter(f => f.status === "degraded").length;
  const localOnlyFiles = files.filter(f => f.status === "local_only" || f.status === "replicating").length;

  const healthPercent = totalFiles === 0 ? 100 : Math.round((fullyReplicatedFiles / totalFiles) * 100);

  let humanSummary = "Vault is empty.";
  if (totalFiles > 0) {
    if (fullyReplicatedFiles === totalFiles) {
      humanSummary = `All ${totalFiles} files are safe with 2+ durable copies on the household LAN.`;
    } else if (fullyReplicatedFiles + degradedFiles === totalFiles) {
      humanSummary = `${fullyReplicatedFiles} files fully replicated. Some peers are asleep, but no data is at risk.`;
    } else {
      humanSummary = `${localOnlyFiles} file(s) currently awaiting a second household peer to complete 2-copy replication.`;
    }
  }

  return {
    summary: {
      targetFactor,
      totalFiles,
      totalBytes,
      fullyReplicatedFiles,
      degradedFiles,
      localOnlyFiles,
      healthPercent,
      humanSummary
    },
    files
  };
}

// Autonomous replication / rebalance loop using Rendezvous Hashing
export async function checkAndTriggerReplication(
  onlinePeers: { peerId: string; peerName: string; ip: string; httpPort: number }[]
) {
  const db = getDatabase();
  const meta = getVaultMeta();
  const targetFactor = meta.replicationFactor || 2;
  const onlinePeerMap = new Map(onlinePeers.map(p => [p.peerId, p]));

  // Candidates = Self + all connected online peers
  const allCandidates = [
    { peerId: meta.peerId, peerName: meta.peerName },
    ...onlinePeers.map(p => ({ peerId: p.peerId, peerName: p.peerName }))
  ];

  const activeFiles = db.prepare(`
    SELECT * FROM files
    WHERE deleted = 0
  `).all() as FileRecord[];

  for (const file of activeFiles) {
    const localHasIt = hasBlob(file.sha256);

    // Use Rendezvous Hashing to check if this local node is designated to store a replica
    const designated = getDesignatedPeersForBlob(file.sha256, allCandidates, targetFactor);
    const isDesignated = designated.some(p => p.peerId === meta.peerId);

    // If we are designated (or if vault has fewer online copies than target factor), and don't have it locally:
    if (!localHasIt && !activeReplications.has(file.sha256) && (isDesignated || onlinePeers.length < targetFactor)) {
      // Find which online peers claim to have this SHA-256
      const claims = db.prepare(`
        SELECT peer_id FROM peer_claims
        WHERE sha256 = ?
      `).all(file.sha256) as { peer_id: string }[];

      const availableSources = claims
        .map(c => onlinePeerMap.get(c.peer_id))
        .filter((p): p is { peerId: string; peerName: string; ip: string; httpPort: number } => Boolean(p));

      if (availableSources.length > 0) {
        // We have an online peer with this file and we need a replica!
        const source = availableSources[0];
        fetchAndStoreReplica(file, source);
      }
    }
  }
}

async function fetchAndStoreReplica(
  file: FileRecord,
  source: { peerId: string; peerName: string; ip: string; httpPort: number }
) {
  activeReplications.add(file.sha256);
  logRebalance(`Starting replication of "${file.name}" from ${source.peerName} (${source.ip}:${source.httpPort})...`, "info");

  const tempPath = path.join(getCasDir(), `temp_${Date.now()}_${file.sha256.slice(0, 8)}`);
  const fileUrl = `http://${source.ip}:${source.httpPort}/api/cas/${file.sha256}`;

  const fileStream = fs.createWriteStream(tempPath);

  const req = http.get(fileUrl, res => {
    if (res.statusCode !== 200) {
      fileStream.close();
      try { fs.unlinkSync(tempPath); } catch {}
      activeReplications.delete(file.sha256);
      logRebalance(`Replication failed for "${file.name}": HTTP ${res.statusCode} from ${source.peerName}`, "warn");
      return;
    }

    res.pipe(fileStream);

    fileStream.on("finish", async () => {
      fileStream.close();
      try {
        const { sha256, size } = await computeFileHashAndStore(tempPath);
        if (sha256.toLowerCase() === file.sha256.toLowerCase()) {
          claimBlobOp(sha256);
          logRebalance(`Successfully replicated "${file.name}" (${(size / 1024).toFixed(1)} KB) to local storage. Durability verified!`, "success");
        } else {
          logRebalance(`Hash mismatch replicated for "${file.name}": expected ${file.sha256.slice(0, 8)}, got ${sha256.slice(0, 8)}`, "warn");
        }
      } catch (err) {
        logRebalance(`Error writing replica for "${file.name}": ${(err as Error).message}`, "warn");
      } finally {
        activeReplications.delete(file.sha256);
      }
    });
  });

  req.on("error", err => {
    fileStream.close();
    try { fs.unlinkSync(tempPath); } catch {}
    activeReplications.delete(file.sha256);
    logRebalance(`Network error replicating "${file.name}" from ${source.peerName}: ${err.message}`, "warn");
  });
}
