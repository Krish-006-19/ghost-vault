import dgram from "node:dgram";
import os from "node:os";
import crypto from "node:crypto";
import { getVaultMeta } from "./db.ts";

export interface DiscoveredPeer {
  peerId: string;
  peerName: string;
  ip: string;
  httpPort: number;
  lastSeen: number;
  isOnline: boolean;
  missedBeacons: number;
}

type PeerCallback = (peer: DiscoveredPeer) => void;
type PeerOfflineCallback = (peerId: string) => void;

export class DiscoveryService {
  private socket: dgram.Socket | null = null;
  private beaconTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;
  // `peers` contains only devices already advertising the same vault hash and
  // is the only set exposed to the sync layer. `lanPeers` also keeps other
  // devices visible so a newly initialized device can discover a pairing host.
  private peers: Map<string, DiscoveredPeer> = new Map();
  private lanPeers: Map<string, DiscoveredPeer> = new Map();
  private onDiscoveredListeners: Set<PeerCallback> = new Set();
  private onOfflineListeners: Set<PeerOfflineCallback> = new Set();
  private discoveryPort = 41234;
  private isRunning = false;

  public getKnownPeers(): DiscoveredPeer[] {
    return Array.from(this.peers.values());
  }

  public getOnlinePeers(): DiscoveredPeer[] {
    return Array.from(this.peers.values()).filter(p => p.isOnline);
  }

  /** Devices visible on this LAN, including other vaults (pairing discovery only). */
  public getLanPeers(): DiscoveredPeer[] {
    return Array.from(this.lanPeers.values()).filter(p => p.isOnline);
  }

  public onPeerFound(listener: PeerCallback) {
    this.onDiscoveredListeners.add(listener);
    return () => this.onDiscoveredListeners.delete(listener);
  }

  public onPeerGone(listener: PeerOfflineCallback) {
    this.onOfflineListeners.add(listener);
    return () => this.onOfflineListeners.delete(listener);
  }

  public start(port = 41234) {
    if (this.isRunning) return;
    this.discoveryPort = port;
    this.isRunning = true;

    try {
      this.socket = dgram.createSocket({ type: "udp4", reuseAddr: true });

      this.socket.on("error", err => {
        console.warn(`[Discovery] UDP socket error: ${err.message}`);
      });

      this.socket.on("message", (msg, rinfo) => {
        this.handleMessage(msg, rinfo.address);
      });

      this.socket.on("listening", () => {
        try {
          this.socket?.setBroadcast(true);
        } catch {}
        console.log(`[Discovery] Listening on UDP 0.0.0.0:${this.discoveryPort}`);
      });

      this.socket.bind(this.discoveryPort);
    } catch (err) {
      console.warn(`[Discovery] Could not bind UDP discovery socket: ${(err as Error).message}`);
    }

    // Send beacon every 2 seconds
    this.sendBeacon();
    this.beaconTimer = setInterval(() => this.sendBeacon(), 2000);

    // Check for offline peers every 1 second (3 missed beacons = 6s)
    this.pruneTimer = setInterval(() => this.checkPeerLiveness(), 1000);
  }

  public stop() {
    this.isRunning = false;
    if (this.beaconTimer) clearInterval(this.beaconTimer);
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    if (this.socket) {
      try {
        this.socket.close();
      } catch {}
      this.socket = null;
    }
  }

  private getVaultHash(): string {
    const meta = getVaultMeta();
    return crypto.createHmac("sha256", meta.vaultSecret).update(meta.vaultId).digest("hex").slice(0, 16);
  }

  private getBroadcastAddresses(): string[] {
    const addresses = new Set<string>(["255.255.255.255", "127.0.0.1"]);
    const interfaces = os.networkInterfaces();

    for (const name of Object.keys(interfaces)) {
      if (/vethernet|wsl|hyper-v|docker|vmware|virtualbox|tap|tun/i.test(name)) continue;
      const netList = interfaces[name];
      if (!netList) continue;
      for (const net of netList) {
        if (net.family === "IPv4" && !net.internal) {
          // Calculate subnet broadcast address
          const ipParts = net.address.split(".").map(Number);
          const maskParts = net.netmask.split(".").map(Number);
          if (ipParts.length === 4 && maskParts.length === 4) {
            const broadcastParts = ipParts.map((part, idx) => (part | (~maskParts[idx] & 255)));
            addresses.add(broadcastParts.join("."));
          }
        }
      }
    }
    return Array.from(addresses);
  }

  public sendBeacon() {
    if (!this.socket) return;
    const meta = getVaultMeta();

    const packet = {
      type: "GHOST_BEACON",
      vaultHash: this.getVaultHash(),
      peerId: meta.peerId,
      peerName: meta.peerName,
      httpPort: meta.httpPort,
      ts: Date.now()
    };

    const message = Buffer.from(JSON.stringify(packet));
    const targets = this.getBroadcastAddresses();

    for (const target of targets) {
      this.socket.send(message, 0, message.length, this.discoveryPort, target, err => {
        // Broadcast send errors are ignored on non-active network interfaces
      });
    }
  }

  private handleMessage(msg: Buffer, senderIp: string) {
    try {
      const data = JSON.parse(msg.toString());
      if (data.type !== "GHOST_BEACON") return;

      const meta = getVaultMeta();
      // Ignore beacons from ourselves and malformed/untrusted discovery data.
      if (data.peerId === meta.peerId) return;
      if (typeof data.peerId !== "string" || data.peerId.length < 4 || data.peerId.length > 100) return;
      if (typeof data.vaultHash !== "string" || !/^[a-f0-9]{16}$/i.test(data.vaultHash)) return;
      if (!Number.isInteger(data.httpPort) || data.httpPort < 1 || data.httpPort > 65535) return;

      const normalizedIp = senderIp === "127.0.0.1" || senderIp === "::1" || senderIp === "::ffff:127.0.0.1"
        ? "127.0.0.1"
        : senderIp;
      const peer: DiscoveredPeer = {
        peerId: data.peerId,
        peerName: typeof data.peerName === "string" ? data.peerName.slice(0, 100) : "LAN Peer",
        ip: normalizedIp,
        httpPort: data.httpPort,
        lastSeen: Date.now(),
        isOnline: true,
        missedBeacons: 0
      };

      // Keep a LAN-only discovery entry even when the peer belongs to another
      // vault. Pairing uses this set to contact the device hosting a short code.
      this.lanPeers.set(data.peerId, peer);

      // Operation-log sync is enabled only for peers with the same vault hash.
      if (data.vaultHash !== this.getVaultHash()) return;

      const existing = this.peers.get(data.peerId);
      const isNewOrBackOnline = !existing || !existing.isOnline;
      // Use a separate object: liveness pruning runs over both maps, and a
      // shared object would mark the sync entry offline before its callback.
      this.peers.set(data.peerId, { ...peer });

      if (isNewOrBackOnline) {
        for (const listener of this.onDiscoveredListeners) {
          try { listener(peer); } catch {}
        }
      }
    } catch {
      // Ignore malformed packets
    }
  }

  private checkPeerLiveness() {
    const now = Date.now();
    for (const peers of [this.lanPeers, this.peers]) {
      for (const [peerId, peer] of peers.entries()) {
        if (peer.isOnline && now - peer.lastSeen > 6000) {
          // Missed > 3 beacons (6 seconds) -> mark asleep/offline.
          peer.isOnline = false;
          peer.missedBeacons = Math.floor((now - peer.lastSeen) / 2000);
          if (peers === this.peers) {
            for (const listener of this.onOfflineListeners) {
              try { listener(peerId); } catch {}
            }
          }
        }
      }
    }
    // Retain offline LAN entries briefly for diagnostics, then discard them so
    // arbitrary beacon senders cannot grow this map indefinitely.
    for (const [peerId, peer] of this.lanPeers.entries()) {
      if (!peer.isOnline && now - peer.lastSeen > 60_000) this.lanPeers.delete(peerId);
    }
  }
}

export const discovery = new DiscoveryService();
