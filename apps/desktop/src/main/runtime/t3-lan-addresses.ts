export interface NetworkInterfaceAddressLike {
  readonly address: string;
  readonly family: string | number;
  readonly internal: boolean;
}

export type NetworkInterfacesLike = Readonly<
  Record<string, readonly NetworkInterfaceAddressLike[] | undefined>
>;

const IPV4_OCTET = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;

function isIpv4(address: string): boolean {
  const parts = address.split('.');
  return parts.length === 4 && parts.every((part) => IPV4_OCTET.test(part));
}

/**
 * Non-loopback, non-link-local IPv4 addresses suitable for a LAN URL.
 * Deterministic order, no duplicates.
 */
export function collectLanIpv4Addresses(interfaces: NetworkInterfacesLike): string[] {
  const addresses = new Set<string>();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      const isV4 = entry.family === 'IPv4' || entry.family === 4;
      if (!isV4 || entry.internal) continue;
      const address = entry.address.trim();
      if (!isIpv4(address)) continue;
      if (address.startsWith('127.')) continue;
      if (address.startsWith('169.254.')) continue;
      if (address === '0.0.0.0') continue;
      addresses.add(address);
    }
  }
  return [...addresses].sort();
}

/** Candidate LAN base URLs for a T3 listener port on this machine. */
export function buildLanCandidateUrls(port: number, interfaces: NetworkInterfacesLike): string[] {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError('LAN candidate URLs require a valid TCP port');
  }
  return collectLanIpv4Addresses(interfaces).map((address) => `http://${address}:${port}`);
}
