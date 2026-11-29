import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dgram from "node:dgram";
import crypto from "node:crypto";
import { initDatabase, getVaultMeta, getDatabase, type OpRecord } from "../server/db.ts";
import { createFileAddOp, createFileDeleteOp, getAllOps, getOpsPage, verifyOpSignature, signOp, applyRemoteOp } from "../server/oplog.ts";
import { storeBufferAsBlob, hasBlob, verifyBlob } from "../server/cas.ts";
import { runDiagnostics } from "../server/doctor.ts";
import { createPairCode, verifyPairCode } from "../server/pairing.ts";
import { DiscoveryService } from "../server/discovery.ts";
import { createBrowserSession, createBrowserSessionCookie, verifyBrowserSession, dashboardSessionGuard, sameOriginBrowserRequest, DASHBOARD_COOKIE } from "../server/dashboard-auth.ts";

async function runTests() {
  console.log("1. Testing SQLite Vault Identity...");
  const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ghost-vault-integration-"));
  initDatabase(testDataDir);
  const meta = getVaultMeta();
  console.log("   Testing LAN browser sessions...");
  const browserToken = createBrowserSession(meta.vaultSecret, "Integration phone");
  assert.equal(verifyBrowserSession(browserToken, meta.vaultSecret), true);
  const cookieHeader = createBrowserSessionCookie(meta.vaultSecret, "Mobile Safari");
  const cookiePair = cookieHeader.split(";")[0];
  const cookieValue = decodeURIComponent(cookiePair.slice(cookiePair.indexOf("=") + 1));
  assert.ok(cookiePair.startsWith(`${DASHBOARD_COOKIE}=`));
  assert.match(cookieHeader, /HttpOnly/i);
  assert.match(cookieHeader, /SameSite=Lax/i);
  assert.match(cookieHeader, /Path=\//i);
  assert.equal(verifyBrowserSession(cookieValue, meta.vaultSecret), true, "the emitted mobile browser cookie must contain a valid signed session");
  assert.equal(verifyBrowserSession(browserToken, "wrong-vault-secret"), false);
  assert.equal(verifyBrowserSession(browserToken, meta.vaultSecret, Date.now() + 8 * 24 * 60 * 60 * 1000), false);
  const runAccessGuard = (remoteAddress: string, cookie = "") => {
    const req = { socket: { remoteAddress }, headers: { cookie: cookie ? `ghost_vault_session=${cookie}` : "" } } as any;
    const res: any = { statusCode: 200, body: null, status(code: number) { this.statusCode = code; return this; }, json(body: unknown) { this.body = body; return this; } };
    let nextCalled = false;
    dashboardSessionGuard(meta.vaultSecret)(req, res, () => { nextCalled = true; });
    return { statusCode: res.statusCode, nextCalled };
  };
  assert.equal(runAccessGuard("192.168.1.55").statusCode, 401, "unapproved LAN clients must be blocked");
  assert.equal(runAccessGuard("192.168.1.55", browserToken).nextCalled, true, "approved browser sessions must be accepted");
  assert.equal(runAccessGuard("::ffff:127.0.0.1").nextCalled, true, "local host access should remain available");
  const runOriginGuard = (origin: string, host = "192.168.1.20:6060") => {
    const req = { protocol: "http", headers: { origin, host } } as any;
    const res: any = { statusCode: 200, body: null, status(code: number) { this.statusCode = code; return this; }, json(body: unknown) { this.body = body; return this; } };
    let nextCalled = false;
    sameOriginBrowserRequest(req, res, () => { nextCalled = true; });
    return { statusCode: res.statusCode, body: res.body, nextCalled };
  };
  assert.equal(runOriginGuard("http://192.168.1.20:6060").nextCalled, true, "mobile LAN form submissions using an IPv4 address and mapped port must pass same-origin validation");
  assert.equal(runOriginGuard("http://192.168.1.21:6060").statusCode, 403, "foreign origins must remain blocked");
  assert.equal(runOriginGuard("http://192.168.1.20").statusCode, 403, "a different port must not be treated as the same origin");
  assert.equal(runOriginGuard("http://[::1]:6060", "[::1]:6060").nextCalled, true, "IPv6 loopback same-origin requests must pass");
  console.log(`   Vault: ${meta.vaultName} (${meta.vaultId}), Peer: ${meta.peerName}`);

  console.log("2. Testing Content-Addressed Storage (CAS)...");
  const testBuffer = Buffer.from("Hello Ghost Vault! Decentralized and local-first.");
  const { sha256, size } = await storeBufferAsBlob(testBuffer);
  console.log(`   Stored blob: ${sha256} (${size} bytes)`);
  const exists = hasBlob(sha256);
  const intact = await verifyBlob(sha256);
  console.log(`   Blob exists: ${exists}, Bit-rot check passed: ${intact}`);

  console.log("3. Testing Operation Log (Op-Log) & Cryptographic Signatures...");
  const fileId = "integration-file-1";
  const op = createFileAddOp({
    fileId,
    name: "family-photo.jpg",
    size,
    mime: "image/jpeg",
    sha256
  });
  console.log(`   Created Op: ${op.op_id} (Lamport #${op.lamport_ts}, Type: ${op.op_type})`);
  console.log(`   HMAC Signature: ${op.signature.slice(0, 16)}...`);
  const allOps = getAllOps(10);
  assert.ok(allOps.length >= 2, "file creation and replica claim should be recorded");
  assert.equal(verifyOpSignature(op, meta.vaultSecret), true);
  assert.equal(verifyOpSignature({ ...op, signature: "bad" }, meta.vaultSecret), false);
  const firstPage = getOpsPage(0, "", 1);
  assert.equal(firstPage.length, 1, "operation-log pagination should honor its page size");

  const deleteOp = createFileDeleteOp(fileId);
  assert.ok(deleteOp, "file deletion should find the requested file row");
  const deleted = getDatabase().prepare("SELECT deleted FROM files WHERE file_id = ?").get(fileId) as { deleted: number };
  assert.equal(deleted.deleted, 1, "file deletion should update the materialized file state");

  const remotePayload = JSON.stringify({ sha256: "f".repeat(64), peerId: "peer_remote_test", peerName: "Remote Test", updatedAt: new Date().toISOString() });
  const remoteOp: OpRecord = {
    op_id: "op_remote_integration_test",
    lamport_ts: getAllOps(100).reduce((max, item) => Math.max(max, item.lamport_ts), 0) + 1,
    peer_id: "peer_remote_test",
    op_type: "PEER_CLAIM",
    payload: remotePayload,
    signature: "",
    created_at: new Date().toISOString(),
  };
  remoteOp.signature = signOp(remoteOp.op_id, remoteOp.lamport_ts, remoteOp.peer_id, remoteOp.op_type, remoteOp.payload, meta.vaultSecret);
  assert.equal(applyRemoteOp(remoteOp).applied, true, "a valid remote operation should be applied");
  assert.equal(applyRemoteOp(remoteOp).reason, "already_exists", "remote operations should be idempotent");
  assert.equal(applyRemoteOp({ ...remoteOp, signature: "bad" }).reason, "invalid_signature", "invalid remote signatures should be rejected");
  console.log(`   Op-log count: ${getAllOps(100).length}`);

  console.log("4. Testing LAN discovery separates pairing peers from sync peers...");
  const portProbe = dgram.createSocket("udp4");
  const discoveryPort = await new Promise<number>((resolve, reject) => {
    portProbe.once("error", reject);
    portProbe.bind(0, "127.0.0.1", () => {
      const address = portProbe.address();
      if (typeof address === "string") return reject(new Error("Unexpected UDP pipe address"));
      const selected = address.port;
      portProbe.close(() => resolve(selected));
    });
  });
  const discoveryTest = new DiscoveryService();
  const beaconSender = dgram.createSocket("udp4");
  try {
    discoveryTest.start(discoveryPort);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const localHash = crypto.createHmac("sha256", meta.vaultSecret).update(meta.vaultId).digest("hex").slice(0, 16);
    const foreignHash = localHash === "a".repeat(16) ? "b".repeat(16) : "a".repeat(16);
    const sendBeacon = (peerId: string, vaultHash: string) => new Promise<void>((resolve, reject) => {
      const packet = Buffer.from(JSON.stringify({ type: "GHOST_BEACON", vaultHash, peerId, peerName: peerId, httpPort: 6060, ts: Date.now() }));
      beaconSender.send(packet, discoveryPort, "127.0.0.1", (err) => err ? reject(err) : resolve());
    });
    await sendBeacon("peer_foreign_test", foreignHash);
    await sendBeacon("peer_same_test", localHash);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(discoveryTest.getLanPeers().some((peer) => peer.peerId === "peer_foreign_test"));
    assert.ok(discoveryTest.getLanPeers().some((peer) => peer.peerId === "peer_same_test"));
    assert.equal(discoveryTest.getKnownPeers().some((peer) => peer.peerId === "peer_foreign_test"), false);
    assert.ok(discoveryTest.getKnownPeers().some((peer) => peer.peerId === "peer_same_test"));
  } finally {
    beaconSender.close();
    discoveryTest.stop();
  }

  console.log("5. Testing Zero-Config Device Pairing (6-digit code)...");
  const pairSession = await createPairCode();
  console.log(`   Generated code: ${pairSession.formattedCode}`);
  const verifyResult = verifyPairCode(pairSession.code, "integration-test");
  assert.equal(verifyResult.success, true);
  assert.equal(verifyPairCode(pairSession.code, "integration-test").success, false, "pairing codes must be one-time");
  console.log(`   Code verification result: ${verifyResult.success ? "SUCCESS" : "FAILED"}`);

  console.log("6. Testing Ghost Doctor Diagnostics Suite...");
  const report = await runDiagnostics();
  console.log(`   Overall: ${report.overall.toUpperCase()}`);
  console.log(`   Passed items: ${report.passedCount}, Warnings: ${report.warnCount}, Failures: ${report.failCount}`);
  for (const item of report.items) {
    console.log(`     - [${item.status.toUpperCase()}] ${item.name}: ${item.summary}`);
  }

  console.log("\n✅ ALL DISTRIBUTED SYSTEMS LOGIC TESTS PASSED SUCCESSFULLY!\n");
}

runTests().catch(err => {
  console.error("Test failed:", err);
  process.exit(1);
});
