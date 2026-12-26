// Desktop native remote access mode selection and origin publishing (#1690 C-a-3c-1).
//
// Follows upstream T3 Code's native remote access scheme directly:
//   - Server mode is always `'desktop'`.
//   - Default exposure is `'local-only'` on `127.0.0.1` (`desktop-managed-local`).
//   - Explicit opt-in enables `'network-accessible'` on `0.0.0.0` (`remote-reachable`),
//     exposing the built-in full T3 Server directly without a relay whitelist.
//   - Desktop's own control/login origin always stays on loopback (`127.0.0.1`).
//   - Re-pairing uses upstream T3's native `/pair#token=<credential>` flow.
//   - No custom transport, plaintext, or permission-narrowing policy is added here.

import { networkInterfaces } from 'node:os';
import {
  BROWSER_SESSION_METHOD,
  PAIRING_LINK_SUBJECT,
  isRemoteBrowserClientSession,
  resolveDesktopT3Network,
} from './pairing-adapter.mjs';

export const DESKTOP_SERVER_MODE = 'desktop';

export const MOBILE_WEB_ACCESS_MODES = Object.freeze({
  LOCAL_ONLY: 'local-only',
  NETWORK_ACCESSIBLE: 'network-accessible',
});

export const NATIVE_REMOTE_AUTH_POLICIES = Object.freeze({
  LOCAL: 'desktop-managed-local',
  REMOTE: 'remote-reachable',
});

export { BROWSER_SESSION_METHOD, PAIRING_LINK_SUBJECT, isRemoteBrowserClientSession };

const IPV4_OCTET = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;

function isIpv4(address) {
  const parts = address.split('.');
  return parts.length === 4 && parts.every((part) => IPV4_OCTET.test(part));
}

function assertValidPort(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError('Native remote origin requires a valid TCP port');
  }
}

/**
 * Resolve the desktop T3 server exposure mode using upstream T3 conventions.
 * Fails closed to loopback unless `remoteAccessEnabled === true`.
 */
export function resolveMobileWebAccess({ remoteAccessEnabled = false } = {}) {
  const network = resolveDesktopT3Network({ remoteAccessEnabled: remoteAccessEnabled === true });
  return Object.freeze({
    mode: network.remoteReachable
      ? MOBILE_WEB_ACCESS_MODES.NETWORK_ACCESSIBLE
      : MOBILE_WEB_ACCESS_MODES.LOCAL_ONLY,
    serverMode: DESKTOP_SERVER_MODE,
    listenHost: network.listenHost,
    baseUrlHost: network.baseUrlHost,
    remoteReachable: network.remoteReachable,
    authPolicy: network.remoteReachable
      ? NATIVE_REMOTE_AUTH_POLICIES.REMOTE
      : NATIVE_REMOTE_AUTH_POLICIES.LOCAL,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  });
}

/**
 * Build the bootstrap JSON payload written to T3 Server fd 3.
 * Preserves upstream `mode: 'desktop'` and passes only the resolved bind host.
 */
export function buildDesktopBootstrapPayload({
  access,
  port,
  t3Home,
  shellEnvironmentPrepared = false,
  desktopBootstrapToken,
  desktopBootstrapSecret,
  desktopReadinessSecret,
}) {
  if (!access || typeof access !== 'object') {
    throw new TypeError('Mobile web access configuration is required');
  }
  assertValidPort(port);
  return {
    mode: access.serverMode,
    shellEnvironmentPrepared,
    noBrowser: true,
    port,
    t3Home,
    host: access.listenHost,
    desktopBootstrapToken,
    desktopBootstrapSecret,
    desktopReadinessSecret,
    tailscaleServeEnabled: access.tailscaleServeEnabled === true,
    tailscaleServePort: access.tailscaleServePort ?? 443,
  };
}

/**
 * Non-loopback, non-link-local IPv4 addresses suitable for LAN direct access.
 * Mirrors `apps/desktop/src/main/runtime/t3-lan-addresses.ts`.
 */
export function collectReachableLanIpv4Addresses(interfaces = networkInterfaces()) {
  const addresses = new Set();
  for (const entries of Object.values(interfaces ?? {})) {
    if (!entries) continue;
    for (const entry of entries) {
      const isV4 = entry.family === 'IPv4' || entry.family === 4;
      if (!isV4 || entry.internal) continue;
      const address = typeof entry.address === 'string' ? entry.address.trim() : '';
      if (!isIpv4(address)) continue;
      if (address.startsWith('127.')) continue;
      if (address.startsWith('169.254.')) continue;
      if (address === '0.0.0.0') continue;
      addresses.add(address);
    }
  }
  return [...addresses].sort();
}

/**
 * Publish the reachable native T3 Server origin descriptor for a running Profile.
 * When remote access is disabled, no bind or LAN origins are published.
 */
export function publishNativeRemoteOrigin({ access, port, interfaces = networkInterfaces() }) {
  if (!access || typeof access !== 'object') {
    throw new TypeError('Mobile web access configuration is required');
  }
  assertValidPort(port);
  const localOrigin = `http://${access.baseUrlHost}:${port}`;
  if (access.remoteReachable !== true) {
    return Object.freeze({
      enabled: false,
      mode: MOBILE_WEB_ACCESS_MODES.LOCAL_ONLY,
      authPolicy: NATIVE_REMOTE_AUTH_POLICIES.LOCAL,
      port,
      localOrigin,
      bindOrigin: undefined,
      reachableOrigins: Object.freeze([]),
    });
  }
  const bindOrigin = `http://${access.listenHost}:${port}`;
  const reachableOrigins = Object.freeze(
    collectReachableLanIpv4Addresses(interfaces).map((address) => `http://${address}:${port}`),
  );
  return Object.freeze({
    enabled: true,
    mode: access.mode,
    authPolicy: access.authPolicy,
    port,
    localOrigin,
    bindOrigin,
    reachableOrigins,
  });
}

/**
 * Format an upstream T3 native browser pairing URL.
 * The one-time credential stays in the URL hash fragment so it is never sent
 * as an HTTP query parameter.
 */
export function buildNativePairingUrl(origin, credential) {
  if (typeof origin !== 'string' || origin.trim().length === 0) {
    throw new TypeError('Pairing origin is required');
  }
  if (typeof credential !== 'string' || credential.trim().length === 0) {
    throw new TypeError('Pairing credential is required');
  }
  const url = new URL(origin);
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    throw new TypeError('Pairing origin must be an http(s) URL without embedded credentials');
  }
  return `${url.origin}/pair#token=${encodeURIComponent(credential)}`;
}
