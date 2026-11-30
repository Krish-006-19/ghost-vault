import assert from "node:assert/strict";
import os from "node:os";
import { getNativeLanAddresses, isPrivateIPv4, isUsableIPv4 } from "../server/lan-network.ts";

for (const address of ["192.168.1.10", "10.0.0.8", "172.16.2.5", "172.31.255.1", "8.8.8.8"]) {
  assert.equal(isUsableIPv4(address), true, `${address} should be a usable IPv4 address`);
}
for (const address of ["not-an-ip", "999.1.1.1", "0.0.0.0", "127.0.0.1", "169.254.1.2", "224.0.0.1", "::1"]) {
  assert.equal(isUsableIPv4(address), false, `${address} should be rejected`);
}
for (const address of ["192.168.1.10", "10.0.0.8", "172.16.2.5", "172.31.255.1"]) {
  assert.equal(isPrivateIPv4(address), true, `${address} should be accepted as private LAN IPv4`);
}
for (const address of ["8.8.8.8", "172.32.0.1", "192.167.1.10", "169.254.1.2"]) {
  assert.equal(isPrivateIPv4(address), false, `${address} should not be accepted as private LAN IPv4`);
}

const fixture = {
  "Wi-Fi": [{ address: "192.168.1.21", family: "IPv4", internal: false }],
  "Ethernet": [{ address: "10.0.0.10", family: "IPv4", internal: false }],
  "docker0": [{ address: "172.17.0.1", family: "IPv4", internal: false }],
  "utun3": [{ address: "10.8.0.2", family: "IPv4", internal: false }],
  "lo": [{ address: "127.0.0.1", family: "IPv4", internal: true }],
} as unknown as NodeJS.Dict<os.NetworkInterfaceInfo[]>;

assert.deepEqual(getNativeLanAddresses(fixture), ["192.168.1.21", "10.0.0.10"]);
assert.deepEqual(getNativeLanAddresses({}), []);
console.log("LAN network tests passed: IPv4 validation and native interface filtering.");
