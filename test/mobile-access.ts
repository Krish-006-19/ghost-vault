import assert from "node:assert/strict";
import {
  DASHBOARD_COOKIE,
  createBrowserSessionCookie,
  verifyBrowserSession,
  dashboardSessionGuard,
  sameOriginBrowserRequest,
} from "../server/dashboard-auth.ts";

const secret = "a".repeat(64);
const emittedCookie = createBrowserSessionCookie(secret, "Krish's phone");
const cookiePair = emittedCookie.split(";")[0];
const token = decodeURIComponent(cookiePair.slice(cookiePair.indexOf("=") + 1));

assert.ok(cookiePair.startsWith(`${DASHBOARD_COOKIE}=`));
assert.match(emittedCookie, /HttpOnly/i);
assert.match(emittedCookie, /SameSite=Lax/i);
assert.match(emittedCookie, /Path=\//i);
assert.equal(verifyBrowserSession(token, secret), true);

function invokeOriginGuard(origin: string, host: string, protocol = "http") {
  const req = { protocol, headers: { origin, host } } as any;
  const res: any = {
    statusCode: 200,
    body: null,
    status(code: number) { this.statusCode = code; return this; },
    json(body: unknown) { this.body = body; return this; },
  };
  let nextCalled = false;
  sameOriginBrowserRequest(req, res, () => { nextCalled = true; });
  return { statusCode: res.statusCode, nextCalled };
}

assert.equal(invokeOriginGuard("http://192.168.1.20:6060", "192.168.1.20:6060").nextCalled, true);
assert.equal(invokeOriginGuard("http://192.168.1.21:6060", "192.168.1.20:6060").statusCode, 403);
assert.equal(invokeOriginGuard("http://192.168.1.20", "192.168.1.20:6060").statusCode, 403);
assert.equal(invokeOriginGuard("http://[::1]:6060", "[::1]:6060").nextCalled, true);

const req = {
  socket: { remoteAddress: "192.168.1.55" },
  headers: { cookie: emittedCookie },
} as any;
const res: any = {
  statusCode: 200,
  body: null,
  status(code: number) { this.statusCode = code; return this; },
  json(body: unknown) { this.body = body; return this; },
};
let authenticated = false;
dashboardSessionGuard(secret)(req, res, () => { authenticated = true; });
assert.equal(authenticated, true, "a mobile browser must be able to return the cookie and access dashboard APIs");

const bearerReq = {
  socket: { remoteAddress: "192.168.1.55" },
  headers: { authorization: `Bearer ${token}` },
} as any;
const bearerRes: any = {
  statusCode: 200,
  body: null,
  status(code: number) { this.statusCode = code; return this; },
  json(body: unknown) { this.body = body; return this; },
};
let bearerAuthenticated = false;
dashboardSessionGuard(secret)(bearerReq, bearerRes, () => { bearerAuthenticated = true; });
assert.equal(bearerAuthenticated, true, "a mobile browser must be able to use a tab-scoped bearer session when cookies are blocked");

console.log("Mobile access tests passed: cookie and bearer session round-trip, IPv4/IPv6 origin and dashboard authorization.");
