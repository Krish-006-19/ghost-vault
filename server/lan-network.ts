import net from "node:net";
import os from "node:os";

const VIRTUAL_INTERFACE = /(^lo$|docker|veth|virbr|bridge|vmnet|virtualbox|vbox|wsl|hyper-v|tailscale|zerotier|wireguard|(^|[^a-z])(tun|tap|utun)[0-9]*|vpn)/i;

export function isUsableIPv4(address: string): boolean {
  if (net.isIP(address) !== 4) return false;
  const octets = address.split(".").map(Number);
  if (octets[0] === 0 || octets[0] === 127 || octets[0] >= 224) return false;
  if (octets[0] === 169 && octets[1] === 254) return false;
  return true;
}

export function isPrivateIPv4(address: string): boolean {
  if (!isUsableIPv4(address)) return false;
  const [first, second] = address.split(".").map(Number);
  return first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

function priority(address: string): number {
  if (address.startsWith("192.168.")) return 0;
  if (address.startsWith("10.")) return 1;
  return 2;
}

/**
 * Finds private IPv4 addresses on active-looking, non-virtual host interfaces.
 * Do not call this inside Docker: the container cannot see the host adapters.
 */
export function getNativeLanAddresses(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): string[] {
  const found: { address: string; interfaceName: string }[] = [];
  for (const [interfaceName, records] of Object.entries(interfaces)) {
    if (!records || VIRTUAL_INTERFACE.test(interfaceName)) continue;
    for (const record of records) {
      if (record.internal || record.family !== "IPv4" || !isPrivateIPv4(record.address)) continue;
      found.push({ address: record.address, interfaceName });
    }
  }
  found.sort((a, b) =>
    priority(a.address) - priority(b.address) ||
    a.interfaceName.localeCompare(b.interfaceName) ||
    a.address.localeCompare(b.address)
  );
  return [...new Set(found.map(item => item.address))];
}
