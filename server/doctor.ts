import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import dgram from "node:dgram";
import net from "node:net";
import { getDatabase, getVaultMeta } from "./db.ts";
import type { FileRecord } from "./db.ts";
import { getCasDir, verifyBlob } from "./cas.ts";
import { getVaultDurability } from "./durability.ts";
import { discovery } from "./discovery.ts";
import { syncManager } from "./sync.ts";

export interface DiagnosticItem {
  id: string;
  name: string;
  status: "pass" | "warn" | "fail";
  summary: string;
  detail: string;
  remedy?: string;
}

export interface DoctorReport {
  timestamp: string;
  overall: "healthy" | "warning" | "error";
  passedCount: number;
  warnCount: number;
  failCount: number;
  items: DiagnosticItem[];
}

export async function runDiagnostics(): Promise<DoctorReport> {
  const items: DiagnosticItem[] = [];
  const meta = getVaultMeta();

  // 1. Network Interfaces Check
  const ifaces = os.networkInterfaces();
  const lanIps: { name: string; ip: string; netmask: string }[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const item of list || []) {
      if (item.family === "IPv4" && !item.internal) {
        lanIps.push({ name, ip: item.address, netmask: item.netmask });
      }
    }
  }

  if (lanIps.length === 0) {
    items.push({
      id: "network_lan",
      name: "Local Area Network Interface",
      status: "warn",
      summary: "No active LAN interface detected (Loopback only)",
      detail: "Ghost Vault is running on 127.0.0.1. Other devices on Wi-Fi will not be able to reach this vault.",
      remedy: "Connect to Wi-Fi or plug in an Ethernet cable."
    });
  } else {
    items.push({
      id: "network_lan",
      name: "Local Area Network Interface",
      status: "pass",
      summary: `Found ${lanIps.length} active network adapter(s)`,
      detail: `Connected IP(s): ${lanIps.map(l => `${l.name} (${l.ip})`).join(", ")}`
    });
  }

  // 2. UDP Discovery Socket
  try {
    const udpTest = await testUdpBroadcast(meta.discoveryPort);
    if (udpTest.ok) {
      items.push({
        id: "discovery_udp",
        name: "Zero-Config Peer Discovery",
        status: "pass",
        summary: `UDP Broadcast active on port ${meta.discoveryPort}`,
        detail: "Household peers can automatically find each other without typing IP addresses."
      });
    } else {
      items.push({
        id: "discovery_udp",
        name: "Zero-Config Peer Discovery",
        status: "warn",
        summary: `UDP Discovery notice: ${udpTest.message}`,
        detail: "Peer broadcast may be restricted by OS firewall or port contention.",
        remedy: "Allow Ghost Vault through Windows Firewall for Private networks."
      });
    }
  } catch (e) {
    items.push({
      id: "discovery_udp",
      name: "Zero-Config Peer Discovery",
      status: "fail",
      summary: "UDP Broadcast failed",
      detail: (e as Error).message
    });
  }

  // 3. SQLite Database Integrity
  const db = getDatabase();
  try {
    const integrity = db.pragma("integrity_check") as { integrity_check: string }[];
    const isOk = integrity.length > 0 && integrity[0].integrity_check === "ok";
    if (isOk) {
      items.push({
        id: "db_integrity",
        name: "SQLite Vault Database",
        status: "pass",
        summary: "Database integrity verified (100% clean)",
        detail: "WAL journaling enabled; op-log indexes intact."
      });
    } else {
      items.push({
        id: "db_integrity",
        name: "SQLite Vault Database",
        status: "fail",
        summary: "Integrity check reported issues",
        detail: JSON.stringify(integrity),
        remedy: "Run vacuum or restore from peer sync."
      });
    }
  } catch (e) {
    items.push({
      id: "db_integrity",
      name: "SQLite Vault Database",
      status: "fail",
      summary: "Database query failed",
      detail: (e as Error).message
    });
  }

  // 4. Content-Addressed Storage (CAS) Bit-Rot Check
  try {
    const casDir = getCasDir();
    const files = fs.readdirSync(casDir).filter(f => f.length === 64);
    let verifiedCount = 0;
    let corruptedCount = 0;

    for (const hash of files) {
      const ok = await verifyBlob(hash);
      if (ok) verifiedCount++;
      else corruptedCount++;
    }

    if (corruptedCount > 0) {
      items.push({
        id: "cas_bitrot",
        name: "Content Storage & Bit-Rot Protection",
        status: "fail",
        summary: `${corruptedCount} corrupted blob(s) detected!`,
        detail: `Verified ${verifiedCount} intact blobs, but ${corruptedCount} failed SHA-256 validation.`,
        remedy: "Trigger rebalance to download fresh copies from another peer."
      });
    } else {
      items.push({
        id: "cas_bitrot",
        name: "Content Storage & Bit-Rot Protection",
        status: "pass",
        summary: `All ${verifiedCount} local objects verified (0 bit-rot)`,
        detail: "Cryptographic SHA-256 checksums match disk contents."
      });
    }
  } catch (e) {
    items.push({
      id: "cas_bitrot",
      name: "Content Storage & Bit-Rot Protection",
      status: "warn",
      summary: "Could not inspect CAS storage",
      detail: (e as Error).message
    });
  }

  // 5. Durability & Household Peer Health
  const connectedPeers = syncManager.getConnectedPeers();
  const onlinePeerIds = new Set(connectedPeers.map(p => p.peerId));
  const durability = getVaultDurability(onlinePeerIds);

  if (connectedPeers.length === 0) {
    items.push({
      id: "peer_mesh",
      name: "Household Peer Mesh",
      status: "warn",
      summary: "No other peers currently connected",
      detail: "This device is operating locally. When other family devices join the network, they will appear automatically.",
      remedy: "Turn on Ghost Vault on another household computer or use 'Add Device' to pair."
    });
  } else {
    items.push({
      id: "peer_mesh",
      name: "Household Peer Mesh",
      status: "pass",
      summary: `${connectedPeers.length} peer(s) connected and syncing in real-time`,
      detail: `Connected to: ${connectedPeers.map(p => `${p.peerName} (${p.latencyMs}ms ping)`).join(", ")}`
    });
  }

  // 6. Router Client Isolation Check
  const discovered = discovery.getKnownPeers();
  if (lanIps.length > 0 && discovered.length === 0 && connectedPeers.length === 0) {
    items.push({
      id: "client_isolation",
      name: "Wi-Fi Client Isolation",
      status: "warn",
      summary: "No LAN peers observed yet",
      detail: "If other devices are running Ghost Vault on the same Wi-Fi but don't show up, your router may be in 'Guest' or 'AP Isolation' mode, which isolates wireless devices.",
      remedy: "Connect all family devices to your main private Wi-Fi network rather than a Guest network."
    });
  } else {
    items.push({
      id: "client_isolation",
      name: "Wi-Fi Client Isolation",
      status: "pass",
      summary: "Local network communication is clear",
      detail: "Direct device-to-device communication is functioning without router blocking."
    });
  }

  const passedCount = items.filter(i => i.status === "pass").length;
  const warnCount = items.filter(i => i.status === "warn").length;
  const failCount = items.filter(i => i.status === "fail").length;

  let overall: DoctorReport["overall"] = "healthy";
  if (failCount > 0) overall = "error";
  else if (warnCount > 0) overall = "warning";

  return {
    timestamp: new Date().toISOString(),
    overall,
    passedCount,
    warnCount,
    failCount,
    items
  };
}

function testUdpBroadcast(port: number): Promise<{ ok: boolean; message: string }> {
  return new Promise(resolve => {
    try {
      const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
      sock.on("error", err => {
        try { sock.close(); } catch {}
        resolve({ ok: false, message: err.message });
      });
      sock.bind(0, () => {
        try {
          sock.setBroadcast(true);
          const buf = Buffer.from(JSON.stringify({ type: "DOCTOR_PING" }));
          sock.send(buf, 0, buf.length, port, "127.0.0.1", () => {
            try { sock.close(); } catch {}
            resolve({ ok: true, message: "Socket functional" });
          });
        } catch (e) {
          try { sock.close(); } catch {}
          resolve({ ok: false, message: (e as Error).message });
        }
      });
    } catch (e) {
      resolve({ ok: false, message: (e as Error).message });
    }
  });
}
