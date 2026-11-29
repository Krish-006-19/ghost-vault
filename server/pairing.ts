import crypto from "node:crypto";
import QRCode from "qrcode";
import os from "node:os";
import net from "node:net";
import { getDatabase, getVaultMeta, updateVaultIdentity } from "./db.ts";
import type { PairCodeRecord } from "./db.ts";

export interface PairSession {
  code: string;
  formattedCode: string;
  expiresAt: string;
  attemptsLeft: number;
  qrCodeUrl: string;
  ticket: string; // base64 encoded payload for instant join
}

function usableIPv4(address: string): boolean {
  if (net.isIP(address) !== 4) return false;
  const octets = address.split(".").map(Number);
  if (octets[0] === 0 || octets[0] === 127 || octets[0] >= 224) return false;
  if (octets[0] === 169 && octets[1] === 254) return false;
  return true;
}

export function getLanAddresses(): string[] {
  const configured: string[] = [];
  const physical: string[] = [];
  const virtual: string[] = [];
  const ifaces = os.networkInterfaces();

  // A bridge-networked container sees its own Docker address, not the host's
  // Wi-Fi address. Let the operator supply the host address for QR/pairing
  // links; only accept a usable literal IPv4 address.
  const configuredHost = String(process.env.GHOST_PUBLIC_ADDRESS || "").trim();
  if (usableIPv4(configuredHost)) configured.push(configuredHost);

  for (const [name, list] of Object.entries(ifaces)) {
    const isVirtual = /vethernet|wsl|hyper-v|docker|vmware|virtualbox|tap|tun/i.test(name);
    for (const item of list || []) {
      if (item.family !== "IPv4" || item.internal || !usableIPv4(item.address)) continue;
      if (isVirtual) virtual.push(item.address);
      else physical.push(item.address);
    }
  }

  // Prefer common private LAN ranges and keep the order stable when multiple
  // adapters have the same priority (for example Wi-Fi and Ethernet).
  const priority = (address: string) => {
    if (address.startsWith("192.168.")) return 0;
    if (address.startsWith("10.")) return 1;
    const [first, second] = address.split(".").map(Number);
    if (first === 172 && second >= 16 && second <= 31) return 2;
    return 3;
  };
  physical.sort((a, b) => priority(a) - priority(b));

  const combined = [...new Set([...configured, ...(physical.length ? physical : virtual)])];
  return combined.length > 0 ? combined : ["127.0.0.1"];
}

export async function createPairCode(): Promise<PairSession> {
  const db = getDatabase();
  const meta = getVaultMeta();

  // Generate 6-digit numeric code: 100000 - 999999
  const num = crypto.randomInt(100000, 1000000);
  const code = String(num);
  const formattedCode = `${code.slice(0, 3)} ${code.slice(3)}`;

  const now = new Date();
  const expiresAt = new Date(now.getTime() + 5 * 60 * 1000).toISOString(); // 5 minutes

  const addresses = getLanAddresses();
  const configuredPublicPort = Number(process.env.GHOST_PUBLIC_PORT || meta.httpPort);
  const publicPort = Number.isInteger(configuredPublicPort) && configuredPublicPort >= 1 && configuredPublicPort <= 65535
    ? configuredPublicPort
    : meta.httpPort;
  const ticketObj = {
    v: 1,
    vaultId: meta.vaultId,
    vaultName: meta.vaultName,
    vaultSecret: meta.vaultSecret,
    hostPeerId: meta.peerId,
    hostPeerName: meta.peerName,
    port: publicPort,
    addresses,
    code,
    exp: expiresAt
  };

  const ticket = Buffer.from(JSON.stringify(ticketObj)).toString("base64url");

  // Save in database with 5 attempts max
  db.prepare(`
    INSERT OR REPLACE INTO pair_codes (code, vault_token, created_at, expires_at, attempts_left)
    VALUES (?, ?, ?, ?, 5)
  `).run(code, ticket, now.toISOString(), expiresAt);

  // Generate QR code for mobile devices
  const qrCodeUrl = await QRCode.toDataURL(ticket, {
    width: 256,
    margin: 1,
    color: {
      dark: "#0df0a4",
      light: "#0a0f18"
    }
  });

  return {
    code,
    formattedCode,
    expiresAt,
    attemptsLeft: 5,
    qrCodeUrl,
    ticket
  };
}

const pairingAttempts = new Map<string, { failures: number; resetAt: number; blockedUntil: number }>();
const MAX_PAIRING_FAILURES = 5;
const PAIRING_WINDOW_MS = 5 * 60 * 1000;

export function verifyPairCode(
  code: string,
  requester = "unknown"
): { success: boolean; error?: string; ticket?: string; ticketObj?: any } {
  const db = getDatabase();
  const now = Date.now();
  const key = requester || "unknown";
  let state = pairingAttempts.get(key);

  if (state && state.resetAt <= now && state.blockedUntil <= now) {
    pairingAttempts.delete(key);
    state = undefined;
  }
  if (state && state.blockedUntil > now) {
    const seconds = Math.max(1, Math.ceil((state.blockedUntil - now) / 1000));
    return { success: false, error: `Too many incorrect pairing attempts. Try again in ${seconds} seconds.` };
  }

  const cleanCode = String(code ?? "").replace(/\s+/g, "");
  const row = /^\d{6}$/.test(cleanCode)
    ? db.prepare("SELECT * FROM pair_codes WHERE code = ?").get(cleanCode) as PairCodeRecord | undefined
    : undefined;

  const fail = (message: string) => {
    const current = pairingAttempts.get(key) ?? { failures: 0, resetAt: now + PAIRING_WINDOW_MS, blockedUntil: 0 };
    if (current.resetAt <= now) {
      current.failures = 0;
      current.resetAt = now + PAIRING_WINDOW_MS;
    }
    current.failures += 1;
    if (current.failures >= MAX_PAIRING_FAILURES) current.blockedUntil = now + PAIRING_WINDOW_MS;
    pairingAttempts.set(key, current);
    // Bound memory if many different LAN addresses try invalid codes.
    if (pairingAttempts.size > 5000) {
      for (const [attemptKey, attempt] of pairingAttempts) {
        if (attempt.resetAt <= now && attempt.blockedUntil <= now) pairingAttempts.delete(attemptKey);
      }
    }
    return { success: false, error: message };
  };

  if (!row) return fail("Invalid pairing code.");

  // Check expiry
  if (new Date(row.expires_at).getTime() < now) {
    db.prepare("DELETE FROM pair_codes WHERE code = ?").run(cleanCode);
    return fail("Pairing code has expired. Generate a new code.");
  }

  if (row.attempts_left <= 0) {
    db.prepare("DELETE FROM pair_codes WHERE code = ?").run(cleanCode);
    return fail("Too many failed attempts. This code is now invalid.");
  }

  try {
    const ticketObj = JSON.parse(Buffer.from(row.vault_token, "base64url").toString("utf-8"));
    // Pairing codes are one-time credentials. Remove after successful exchange.
    db.prepare("DELETE FROM pair_codes WHERE code = ?").run(cleanCode);
    pairingAttempts.delete(key);
    return { success: true, ticket: row.vault_token, ticketObj };
  } catch {
    return fail("Malformed pairing ticket.");
  }
}

export function consumePairTicket(ticketString: string, myPeerName?: string): { success: boolean; error?: string; meta?: any } {
  try {
    const raw = Buffer.from(ticketString.trim(), "base64url").toString("utf-8");
    const ticket = JSON.parse(raw);

    if (!ticket.vaultId || !ticket.vaultSecret) {
      return { success: false, error: "Invalid pairing ticket: missing vault credentials." };
    }

    // Check expiry if present
    if (ticket.exp && new Date(ticket.exp) < new Date()) {
      return { success: false, error: "This pairing ticket has expired." };
    }

    updateVaultIdentity({
      vaultId: ticket.vaultId,
      vaultName: ticket.vaultName || "Ghost Vault",
      vaultSecret: ticket.vaultSecret,
      peerName: myPeerName
    });

    const meta = getVaultMeta();
    return { success: true, meta };
  } catch (err) {
    return { success: false, error: "Failed to parse ticket: " + (err as Error).message };
  }
}
