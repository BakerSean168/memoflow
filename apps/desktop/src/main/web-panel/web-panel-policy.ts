import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import type { WebPanelErrorCode } from '@memoflow/desktop-contracts';

export type WebPanelUrlCheck = { ok: true; url: URL } | { ok: false; code: WebPanelErrorCode };
export type WebPanelResourceCheck = { ok: true } | { ok: false; code: WebPanelErrorCode };

export interface WebPanelPolicyOptions {
  /** Override DNS resolution (defaults to the OS resolver). */
  resolveHost?: (hostname: string) => Promise<string[]>;
  /** Lifetime of a positive/negative host DNS check. */
  cacheTtlMs?: number;
  /** Extra ports refused even on a valid HTTPS URL. */
  blockedPorts?: readonly number[];
  now?: () => number;
}

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.lan',
  '.home.arpa',
  '.ts.net',
];
const BLOCKED_HOSTNAMES = new Set(['localhost', 'metadata', 'metadata.google.internal']);
const DEFAULT_DNS_CACHE_MS = 30_000;

function blockedIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return true;
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function mappedIpv4(address: string): string | null {
  const lower = address.toLowerCase().replace(/^\[|\]$/g, '');
  const dotted = /(?:^|:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted?.[1] && (lower.startsWith('::ffff:') || lower.startsWith('0:0:0:0:0:ffff:')))
    return dotted[1];
  return null;
}

function blockedIpv6(address: string): boolean {
  const raw =
    address
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .split('%')[0] ?? '';
  const embedded = mappedIpv4(raw);
  if (embedded) return blockedIpv4(embedded);
  if (raw === '::' || raw === '::1' || raw === '0:0:0:0:0:0:0:1') return true;
  const groups = raw.split(':');
  const first = groups[0] ? Number.parseInt(groups[0], 16) : 0;
  if (!Number.isFinite(first)) return true;
  // fc00::/7 unique-local, fe80::/10 link-local, ff00::/8 multicast.
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

/** True for loopback, private, link-local, CGNAT, multicast and reserved IPs. */
export function isBlockedIp(address: string): boolean {
  const value =
    address
      .trim()
      .replace(/^\[|\]$/g, '')
      .split('%')[0] ?? '';
  const version = isIP(value);
  if (version === 4) return blockedIpv4(value);
  if (version === 6) return blockedIpv6(value);
  return true;
}

/** True for localhost/intranet names and IP literals that cannot leave the host/LAN. */
export function isBlockedHostname(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^\[|\]$/g, '');
  if (!host || host.includes('%')) return true;
  if (isIP(host)) return isBlockedIp(host);
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  // Single-label names resolve on the local network/intranet, never on the public web.
  return !host.includes('.');
}

function checkSyntax(raw: string, blockedPorts: readonly number[]): WebPanelUrlCheck {
  if (typeof raw !== 'string' || raw.length > 4096) return { ok: false, code: 'invalid-url' };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, code: 'invalid-url' };
  }
  if (url.protocol !== 'https:') return { ok: false, code: 'blocked-protocol' };
  if (url.username || url.password) return { ok: false, code: 'blocked-credentials' };
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname) return { ok: false, code: 'invalid-url' };
  if (isIP(hostname)) {
    if (isBlockedIp(hostname)) return { ok: false, code: 'blocked-local' };
  } else if (isBlockedHostname(hostname)) {
    return { ok: false, code: 'blocked-local' };
  }
  if (url.port) {
    const port = Number(url.port);
    if (!Number.isInteger(port) || port <= 0 || port > 65535)
      return { ok: false, code: 'invalid-url' };
    if (blockedPorts.includes(port)) return { ok: false, code: 'blocked-port' };
  }
  return { ok: true, url };
}

/** Synchronous top-level/navigation validation (no DNS lookup). */
export function checkWebPanelNavigation(
  raw: string,
  options: Pick<WebPanelPolicyOptions, 'blockedPorts'> = {},
): WebPanelUrlCheck {
  return checkSyntax(raw, options.blockedPorts ?? []);
}

/**
 * Subresource policy: HTTPS only, plus binary `data:`/`blob:` documents that
 * cannot reach the network. Everything else (custom protocols, http, file) is
 * refused before Chromium opens a connection.
 */
export function checkWebPanelResource(
  raw: string,
  options: Pick<WebPanelPolicyOptions, 'blockedPorts'> = {},
): WebPanelResourceCheck {
  try {
    const url = new URL(raw);
    if (url.protocol === 'data:' || url.protocol === 'blob:') return { ok: true };
  } catch {
    return { ok: false, code: 'invalid-url' };
  }
  const result = checkSyntax(raw, options.blockedPorts ?? []);
  return result.ok ? { ok: true } : { ok: false, code: result.code };
}

export function createWebPanelPolicy(options: WebPanelPolicyOptions = {}) {
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_DNS_CACHE_MS;
  const blockedPorts = options.blockedPorts ?? [];
  const now = options.now ?? Date.now;
  const resolveHost =
    options.resolveHost ??
    (async (hostname: string) =>
      (await dns.lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address));
  const cache = new Map<string, { until: number; result: WebPanelUrlCheck }>();

  async function validateHost(result: Extract<WebPanelUrlCheck, { ok: true }>) {
    const hostname = result.url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (isIP(hostname)) return result;
    const cached = cache.get(hostname);
    if (cached && cached.until > now()) return cached.result;
    let outcome: WebPanelUrlCheck;
    try {
      const addresses = await resolveHost(hostname);
      outcome =
        addresses.length > 0 && addresses.every((address) => !isBlockedIp(address))
          ? result
          : { ok: false, code: 'blocked-private' };
    } catch {
      // Fail closed: an unresolvable/blocked lookup cannot prove a public target.
      outcome = { ok: false, code: 'blocked-dns' };
    }
    if (cacheTtlMs > 0) cache.set(hostname, { until: now() + cacheTtlMs, result: outcome });
    return outcome;
  }

  async function validate(raw: string): Promise<WebPanelUrlCheck> {
    const syntax = checkSyntax(raw, blockedPorts);
    if (!syntax.ok) return syntax;
    return validateHost(syntax);
  }

  /**
   * Validate a subresource/frame URL. DNS is checked for hostnames; `data:`
   * and `blob:` documents stay local to the page and need no lookup.
   */
  async function validateResource(raw: string): Promise<WebPanelResourceCheck> {
    const syntax = checkWebPanelResource(raw, { blockedPorts });
    if (!syntax.ok) return syntax;
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:') return { ok: true };
    } catch {
      return { ok: false, code: 'invalid-url' };
    }
    const checked = checkSyntax(raw, blockedPorts);
    if (!checked.ok) return { ok: false, code: checked.code };
    const host = await validateHost(checked);
    return host.ok ? { ok: true } : { ok: false, code: host.code };
  }

  return { validate, validateResource };
}

export type WebPanelPolicy = ReturnType<typeof createWebPanelPolicy>;
