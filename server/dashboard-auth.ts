import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";

export const DASHBOARD_COOKIE = "ghost_vault_session";
const SESSION_SECONDS = 7 * 24 * 60 * 60;

function signature(encodedPayload: string, secret: string) {
  return crypto.createHmac("sha256", secret).update(`ghost-vault-browser-v1.${encodedPayload}`).digest("base64url");
}

export function createBrowserSession(secret: string, deviceName: string) {
  const payload = {
    version: 1,
    exp: Date.now() + SESSION_SECONDS * 1000,
    device: String(deviceName || "Family device").trim().slice(0, 64) || "Family device",
    nonce: crypto.randomBytes(16).toString("hex"),
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${signature(encoded, secret)}`;
}

export function verifyBrowserSession(token: string, secret: string, now = Date.now()) {
  const [encoded, provided, extra] = String(token || "").split(".");
  if (!encoded || !provided || extra || !/^[A-Za-z0-9_-]+$/.test(encoded) || !/^[A-Za-z0-9_-]+$/.test(provided)) return false;
  const expected = Buffer.from(signature(encoded, secret), "base64url");
  const actual = Buffer.from(provided, "base64url");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    return payload.version === 1 && Number.isSafeInteger(payload.exp) && payload.exp > now &&
      typeof payload.device === "string" && /^[a-f0-9]{32}$/.test(payload.nonce);
  } catch { return false; }
}


export function createBrowserSessionCookie(secret: string, deviceName: string) {
  const token = createBrowserSession(secret, deviceName);
  return `${DASHBOARD_COOKIE}=${encodeURIComponent(token)}; Max-Age=${SESSION_SECONDS}; Path=/; HttpOnly; SameSite=Lax`;
}

function readCookie(req: Request, name: string) {
  const cookie = String(req.headers.cookie || "");
  for (const part of cookie.split(";")) {
    const index = part.indexOf("=");
    if (index >= 0 && part.slice(0, index).trim() === name) {
      try { return decodeURIComponent(part.slice(index + 1).trim()); } catch { return ""; }
    }
  }
  return "";
}

export function sameOriginBrowserRequest(req: Request, res: Response, next: NextFunction) {
  const origin = req.headers.origin;
  if (!origin) return next(); // Native peer and command-line clients may omit Origin.
  try {
    const parsed = new URL(String(origin));
    const requestHost = String(req.headers.host || "");
    let requestUrl: URL;
    try { requestUrl = new URL(`${req.protocol}://${requestHost}`); }
    catch { return res.status(403).json({ error: "The request host is invalid. Reopen the Vault using its LAN address and port." }); }
    const normalizedOrigin = parsed.origin.toLowerCase();
    const normalizedRequestOrigin = requestUrl.origin.toLowerCase();
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || normalizedOrigin !== normalizedRequestOrigin) {
      return res.status(403).json({ error: "The access request came from a different address. Open the dashboard and enter the code on that same address." });
    }
  } catch {
    return res.status(403).json({ error: "Invalid request origin." });
  }
  next();
}

function readBearerToken(req: Request): string {
  const authorization = String(req.headers.authorization || "");
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match?.[1]?.trim() || "";
}

export function dashboardSessionGuard(secret: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const address = String(req.socket.remoteAddress || "").toLowerCase().replace(/^::ffff:/, "");
    if (address === "127.0.0.1" || address === "::1") return next();

    // Prefer the HttpOnly cookie. A tab-scoped Authorization token is also
    // accepted for mobile browsers/webviews that do not retain LAN cookies.
    const cookieToken = readCookie(req, DASHBOARD_COOKIE);
    const bearerToken = readBearerToken(req);
    if (verifyBrowserSession(cookieToken, secret) || verifyBrowserSession(bearerToken, secret)) return next();

    return res.status(401).json({
      error: "This browser is not authorised. Enter the current 8-digit code shown in the host PC's Control Panel.",
      requiresAccessCode: true,
    });
  };
}

export const browserSessionMaxAgeSeconds = SESSION_SECONDS;
