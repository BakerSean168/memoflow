/**
 * Restricted mobile pairing HTTP transport (#1690 B2-b2-2).
 *
 * The phone WebView runs under `https://localhost` and must never perform a
 * cross-origin browser `fetch` with a pairing credential or bearer token.
 * Instead this module exposes exactly four fixed T3 environment operations to
 * the native `MobileLan` plugin:
 *
 * - `describe`      GET  `/.well-known/t3/environment`
 * - `exchange`      POST `/oauth/token`
 * - `session`       GET  `/api/auth/session`
 * - `issueRpcTicket` POST `/api/auth/websocket-ticket/rpc`
 *
 * The plugin is not a generic URL/method proxy: it validates that the target
 * is a private LAN literal, pins the origin established by `describe`, rejects
 * all redirects and never logs or echoes credentials, tokens or query strings.
 *
 * Plain HTTP on the LAN has no transport confidentiality; this module does not
 * claim otherwise and production transport protection is a separate decision.
 */
import { getCapacitorGlobal } from './capacitor';

export const PAIRING_ROUTES = Object.freeze({
  describe: '/.well-known/t3/environment',
  exchange: '/oauth/token',
  session: '/api/auth/session',
  issueRpcTicket: '/api/auth/websocket-ticket/rpc',
} as const);

export const PAIRING_OAUTH_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const PAIRING_OAUTH_SUBJECT_TOKEN_TYPE =
  'urn:t3:params:oauth:token-type:environment-bootstrap';
export const PAIRING_OAUTH_ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
/** Requested and expected read / operate scopes (#1690 C-a-3a). */
export const PAIRING_OAUTH_READ_SCOPE = 'orchestration:read';
export const PAIRING_OAUTH_OPERATE_SCOPE = 'orchestration:operate';
export const PAIRING_OAUTH_SCOPES = Object.freeze([
  PAIRING_OAUTH_READ_SCOPE,
  PAIRING_OAUTH_OPERATE_SCOPE,
] as const);
/** Space-delimited scopes requested in the OAuth token-exchange form. */
export const PAIRING_OAUTH_SCOPE = PAIRING_OAUTH_SCOPES.join(' ');
export const PAIRING_OAUTH_CLIENT_DEVICE_TYPE = 'mobile';
export const PAIRING_OAUTH_CLIENT_LABEL = 'MemoFlow mobile';

export type PairingHttpErrorCode =
  | 'invalid-input'
  | 'invalid-target'
  | 'permission-denied'
  | 'aborted'
  | 'timeout'
  | 'network-error'
  | 'redirect-rejected'
  | 'http-status'
  | 'invalid-response'
  | 'native-unavailable';

/** Sanitized transport failure. Messages are fixed strings and never contain secrets. */
export class PairingHttpError extends Error {
  readonly code: PairingHttpErrorCode;
  readonly status?: number;

  constructor(code: PairingHttpErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'PairingHttpError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export interface PairingEnvironmentDescriptor {
  readonly environmentId: string;
  readonly label: string;
  readonly serverVersion: string;
  readonly orchestrationProtocolVersion: number;
  readonly capabilities: Readonly<Record<string, unknown>>;
}

export interface PairingAccessToken {
  readonly accessToken: string;
  readonly tokenType: 'Bearer';
  readonly scopes: readonly string[];
  readonly expiresInSeconds: number;
}

export interface PairingSessionState {
  readonly authenticated: boolean;
  readonly scopes?: readonly string[];
  readonly permissions?: readonly string[];
  readonly sessionId?: string;
  readonly expiresAt?: string;
}

export interface PairingRpcTicket {
  readonly ticket: string;
  readonly expiresAt: string;
}

export interface PairingHttpTransport {
  describe(baseUrl: string, signal?: AbortSignal): Promise<PairingEnvironmentDescriptor>;
  exchange(
    baseUrl: string,
    credential: string,
    signal?: AbortSignal,
    scopes?: readonly string[],
  ): Promise<PairingAccessToken>;
  session(baseUrl: string, accessToken: string, signal?: AbortSignal): Promise<PairingSessionState>;
  issueRpcTicket(
    baseUrl: string,
    accessToken: string,
    signal?: AbortSignal,
  ): Promise<PairingRpcTicket>;
  /**
   * Ask the desktop relay to revoke the client session behind this phone's own
   * access token. No other client/session id can be named. Optional so existing
   * test doubles keep working; production bridges provide it.
   */
  revokeSelf?(baseUrl: string, accessToken: string, signal?: AbortSignal): Promise<boolean>;
}

export interface PairingLanNativeResponse {
  readonly status: number;
  readonly data?: unknown;
}

export interface PairingLanDescribeInput {
  readonly baseUrl: string;
  readonly requestId: string;
}

export interface PairingLanExchangeInput {
  readonly baseUrl: string;
  readonly body: string;
  readonly requestId: string;
  /** Fixed entry purpose: the restricted token-exchange form only. */
  readonly purpose?: 'pairing-exchange';
}

export interface PairingLanRevokeInput {
  readonly baseUrl: string;
  readonly accessToken: string;
  readonly requestId: string;
  /** Fixed entry purpose: revoke the phone's own client session only. */
  readonly purpose: 'clients-revoke';
  /** Never present: callers cannot name another client/session. */
  readonly sessionId?: never;
  readonly clientId?: never;
}

export interface PairingLanTokenInput {
  readonly baseUrl: string;
  readonly accessToken: string;
  readonly requestId: string;
}

export interface PairingLanAbortInput {
  readonly requestId: string;
}

/** Bridge contract mirrored by `MobileLanPlugin.java`. No generic URL/method method exists. */
export interface PairingLanBridge {
  describe(input: PairingLanDescribeInput): Promise<PairingLanNativeResponse>;
  exchange(input: PairingLanExchangeInput): Promise<PairingLanNativeResponse>;
  session(input: PairingLanTokenInput): Promise<PairingLanNativeResponse>;
  issueRpcTicket(input: PairingLanTokenInput): Promise<PairingLanNativeResponse>;
  /** Fixed-purpose revoke of the phone's own client session via the relay; no client/session id. */
  revokeSelf?(input: PairingLanRevokeInput): Promise<PairingLanNativeResponse>;
  abort?(input: PairingLanAbortInput): Promise<void> | void;
  requestLocalNetworkPermission?():
    | Promise<{ readonly granted?: boolean } | undefined>
    | { readonly granted?: boolean }
    | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => isNonEmptyString(entry));
}

function parseIpv4(value: string): number[] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return null;
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    octets.push(octet);
  }
  return octets;
}

function parseIpv6(value: string): number[] | null {
  if (value.length === 0 || value.includes('%')) return null;
  const doubleColonIndex = value.indexOf('::');
  if (doubleColonIndex !== -1 && value.indexOf('::', doubleColonIndex + 2) !== -1) return null;
  const sections = doubleColonIndex === -1 ? [value] : value.split('::');
  const parseSection = (section: string): number[] | null => {
    if (section.length === 0) return [];
    const groups = section.split(':');
    const bytes: number[] = [];
    for (let index = 0; index < groups.length; index += 1) {
      const group = groups[index]!;
      if (group.includes('.')) {
        if (index !== groups.length - 1) return null;
        const ipv4 = parseIpv4(group);
        if (!ipv4) return null;
        bytes.push(ipv4[0]!, ipv4[1]!, ipv4[2]!, ipv4[3]!);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/u.test(group)) return null;
      const parsed = Number.parseInt(group, 16);
      bytes.push((parsed >> 8) & 0xff, parsed & 0xff);
    }
    return bytes;
  };
  const head = parseSection(sections[0] ?? '');
  if (!head) return null;
  if (doubleColonIndex === -1) return head.length === 16 ? head : null;
  const tail = parseSection(sections[1] ?? '');
  if (!tail) return null;
  if (head.length + tail.length >= 16) return null;
  return [...head, ...new Array<number>(16 - head.length - tail.length).fill(0), ...tail];
}

function isPrivateIpv4(octets: readonly number[]): boolean {
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isPrivateIpv6(bytes: readonly number[]): boolean {
  if (bytes.length !== 16) return false;
  const isAllZero = bytes.every((byte) => byte === 0);
  if (isAllZero) return false;
  const isLoopback = bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
  if (isLoopback) return false;
  const mappedPrefix =
    bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  if (mappedPrefix) return false;
  // Unique local addresses fc00::/7. Everything else is link-local, multicast or public.
  return (bytes[0]! & 0xfe) === 0xfc;
}

/** True only for RFC1918 IPv4 / ULA IPv6 literals (no DNS hostnames). */
export function isPrivateLanHost(host: string): boolean {
  const normalized = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (normalized.includes(':')) {
    const bytes = parseIpv6(normalized);
    return bytes !== null && isPrivateIpv6(bytes);
  }
  const octets = parseIpv4(normalized);
  return octets !== null && isPrivateIpv4(octets);
}

export interface NormalizedPairingTarget {
  /** Origin without a trailing slash (`http://192.168.1.20:4001`). */
  readonly origin: string;
  /** Canonical base URL used for fixed route construction. */
  readonly baseUrl: string;
}

/**
 * Validate an invite target before any native request. Rejects non-http(s)
 * schemes, embedded credentials, paths/queries/fragments, abnormal ports,
 * loopback/unspecified/link-local and public hosts or DNS names.
 */
export function normalizePairingTarget(baseUrl: string): NormalizedPairingTarget {
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) {
    throw new PairingHttpError('invalid-target', 'Pairing target is required');
  }
  if (/[\u0000-\u0020\u007f]/u.test(baseUrl)) {
    throw new PairingHttpError('invalid-target', 'Pairing target is invalid');
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new PairingHttpError('invalid-target', 'Pairing target is invalid');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PairingHttpError('invalid-target', 'Pairing target must use http or https');
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new PairingHttpError('invalid-target', 'Pairing target must be a plain origin');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new PairingHttpError('invalid-target', 'Pairing target must not include a path');
  }
  if (parsed.port !== '') {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new PairingHttpError('invalid-target', 'Pairing target port is invalid');
    }
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || !isPrivateLanHost(hostname)) {
    throw new PairingHttpError('invalid-target', 'Pairing target must be a private LAN address');
  }
  return { origin: parsed.origin, baseUrl: parsed.origin };
}

/**
 * Encode the fixed OAuth token-exchange form body for the mobile device type.
 * The requested scope set is fixed to read + operate (space-delimited).
 */
export function encodePairingOAuthExchangeBody(
  credential: string,
  scopes: readonly string[] = PAIRING_OAUTH_SCOPES,
): string {
  if (!isNonEmptyString(credential)) {
    throw new PairingHttpError('invalid-input', 'Pairing credential is required');
  }
  if (
    !Array.isArray(scopes) ||
    scopes.length !== PAIRING_OAUTH_SCOPES.length ||
    !PAIRING_OAUTH_SCOPES.every((scope) => scopes.includes(scope)) ||
    new Set(scopes).size !== scopes.length
  ) {
    throw new PairingHttpError('invalid-input', 'Pairing scope request is invalid');
  }
  return new URLSearchParams({
    grant_type: PAIRING_OAUTH_GRANT_TYPE,
    subject_token: credential,
    subject_token_type: PAIRING_OAUTH_SUBJECT_TOKEN_TYPE,
    requested_token_type: PAIRING_OAUTH_ACCESS_TOKEN_TYPE,
    scope: scopes.join(' '),
    client_label: PAIRING_OAUTH_CLIENT_LABEL,
    client_device_type: PAIRING_OAUTH_CLIENT_DEVICE_TYPE,
  }).toString();
}

function mapBridgeError(error: unknown): PairingHttpError {
  if (error instanceof PairingHttpError) return error;
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : '';
  switch (code) {
    case 'REDIRECT_REJECTED':
      return new PairingHttpError('redirect-rejected', 'Pairing request redirect was rejected');
    case 'LOCAL_NETWORK_PERMISSION_DENIED':
      return new PairingHttpError('permission-denied', 'Local network permission is required');
    case 'INVALID_TARGET':
    case 'TARGET_NOT_INVITED':
      return new PairingHttpError('invalid-target', 'Pairing target was rejected');
    case 'NETWORK_TIMEOUT':
      return new PairingHttpError('timeout', 'Pairing request timed out');
    case 'INVALID_RESPONSE':
      return new PairingHttpError('invalid-response', 'Pairing response was invalid');
    case 'NETWORK_ERROR':
      return new PairingHttpError('network-error', 'Pairing request failed');
    case 'PLUGIN_UNAVAILABLE':
      return new PairingHttpError('native-unavailable', 'Native LAN transport is unavailable');
    default:
      return new PairingHttpError('network-error', 'Pairing request failed');
  }
}

function createRequestId(): string {
  requestCounter += 1;
  return `pairing-${requestCounter}-${Date.now().toString(36)}`;
}
let requestCounter = 0;

function abortedError(): PairingHttpError {
  return new PairingHttpError('aborted', 'Pairing request aborted');
}

async function invokeBridge<T>(
  bridge: PairingLanBridge,
  signal: AbortSignal | undefined,
  requestId: string,
  call: () => Promise<T>,
): Promise<T> {
  if (signal?.aborted) throw abortedError();
  const run = Promise.resolve()
    .then(call)
    .catch((error: unknown) => {
      throw mapBridgeError(error);
    });
  if (!signal) return run;

  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      try {
        void Promise.resolve(bridge.abort?.({ requestId })).catch(() => undefined);
      } catch {
        // Abort is best effort; local rejection already stops the caller.
      }
      reject(abortedError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([run, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function readSuccessResponse(response: PairingLanNativeResponse): Record<string, unknown> {
  if (!isRecord(response) || !Number.isInteger(response.status)) {
    throw new PairingHttpError('invalid-response', 'Pairing response was invalid');
  }
  const status = response.status as number;
  if (status >= 300 && status < 400) {
    throw new PairingHttpError('redirect-rejected', 'Pairing request redirect was rejected');
  }
  if (status < 200 || status >= 300) {
    throw new PairingHttpError('http-status', 'Pairing request failed', status);
  }
  if (!isRecord(response.data)) {
    throw new PairingHttpError('invalid-response', 'Pairing response was invalid');
  }
  return response.data;
}

function parseAccessToken(data: Record<string, unknown>): PairingAccessToken {
  const accessToken = data.access_token;
  const issuedTokenType = data.issued_token_type;
  const tokenType = data.token_type;
  const expiresIn = data.expires_in;
  const scope = data.scope;
  if (
    !isNonEmptyString(accessToken) ||
    issuedTokenType !== PAIRING_OAUTH_ACCESS_TOKEN_TYPE ||
    tokenType !== 'Bearer' ||
    typeof expiresIn !== 'number' ||
    !Number.isFinite(expiresIn) ||
    expiresIn < 0 ||
    !isNonEmptyString(scope)
  ) {
    throw new PairingHttpError('invalid-response', 'Pairing token response was invalid');
  }
  // Token scope is whitespace-delimited; split on single spaces exactly and
  // compare each entry, never substring-match. Keep the granted set verbatim
  // (no local scope synthesis).
  const scopes = scope.split(' ').filter((entry) => entry.length > 0);
  if (
    scopes.length === 0 ||
    scopes.some((entry) => !/^[\u0021\u0023-\u005b\u005d-\u007e]+$/u.test(entry))
  ) {
    throw new PairingHttpError('invalid-response', 'Pairing token scope was invalid');
  }
  if (!scopes.includes(PAIRING_OAUTH_READ_SCOPE)) {
    throw new PairingHttpError('invalid-response', 'Pairing token scope was not granted');
  }
  return {
    accessToken,
    tokenType: 'Bearer',
    scopes,
    expiresInSeconds: expiresIn,
  };
}

function parseEnvironmentDescriptor(data: Record<string, unknown>): PairingEnvironmentDescriptor {
  const environmentId = data.environmentId;
  const label = data.label;
  const serverVersion = data.serverVersion;
  const protocol = data.orchestrationProtocolVersion ?? 1;
  const capabilities = data.capabilities;
  if (
    !isNonEmptyString(environmentId) ||
    !isNonEmptyString(label) ||
    !isNonEmptyString(serverVersion) ||
    typeof protocol !== 'number' ||
    !Number.isInteger(protocol) ||
    protocol < 1 ||
    !isRecord(capabilities)
  ) {
    throw new PairingHttpError('invalid-response', 'Pairing environment response was invalid');
  }
  return {
    environmentId,
    label,
    serverVersion,
    orchestrationProtocolVersion: protocol,
    capabilities: { ...capabilities },
  };
}

function parseSessionState(data: Record<string, unknown>): PairingSessionState {
  const authenticated = data.authenticated;
  if (typeof authenticated !== 'boolean') {
    throw new PairingHttpError('invalid-response', 'Pairing session response was invalid');
  }
  if (!authenticated) return { authenticated: false };
  const scopes = data.scopes;
  const permissions = data.permissions;
  const sessionId = data.sessionId;
  const expiresAt = data.expiresAt;
  if (scopes !== undefined && !isStringArray(scopes)) {
    throw new PairingHttpError('invalid-response', 'Pairing session response was invalid');
  }
  if (permissions !== undefined && !isStringArray(permissions)) {
    throw new PairingHttpError('invalid-response', 'Pairing session response was invalid');
  }
  if (sessionId !== undefined && !isNonEmptyString(sessionId)) {
    throw new PairingHttpError('invalid-response', 'Pairing session response was invalid');
  }
  if (
    expiresAt !== undefined &&
    (!isNonEmptyString(expiresAt) || !Number.isFinite(Date.parse(expiresAt)))
  ) {
    throw new PairingHttpError('invalid-response', 'Pairing session response was invalid');
  }
  return {
    authenticated: true,
    ...(scopes !== undefined ? { scopes: [...scopes] } : {}),
    ...(permissions !== undefined ? { permissions: [...permissions] } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

function parseRpcTicket(data: Record<string, unknown>): PairingRpcTicket {
  const ticket = data.ticket;
  const expiresAt = data.expiresAt;
  if (
    !isNonEmptyString(ticket) ||
    !isNonEmptyString(expiresAt) ||
    !Number.isFinite(Date.parse(expiresAt))
  ) {
    throw new PairingHttpError('invalid-response', 'Pairing ticket response was invalid');
  }
  return { ticket, expiresAt };
}

/** Resolve `Capacitor.Plugins.MobileLan`; absent on plain web and unsupported shells. */
export function resolvePairingLanBridge(): PairingLanBridge | null {
  const candidate = getCapacitorGlobal()?.Plugins?.MobileLan;
  if (!isRecord(candidate)) return null;
  if (
    typeof candidate.describe !== 'function' ||
    typeof candidate.exchange !== 'function' ||
    typeof candidate.session !== 'function' ||
    typeof candidate.issueRpcTicket !== 'function'
  ) {
    return null;
  }
  return candidate as unknown as PairingLanBridge;
}

/**
 * Build the restricted transport over the native bridge. Returns null when the
 * plugin is absent so the caller can fail closed before any network attempt.
 */
export function createPairingHttpTransport(
  bridge: PairingLanBridge | null = resolvePairingLanBridge(),
): PairingHttpTransport | null {
  if (!bridge) return null;

  return {
    async describe(baseUrl, signal) {
      const target = normalizePairingTarget(baseUrl);
      const requestId = createRequestId();
      const response = await invokeBridge(bridge, signal, requestId, () =>
        bridge.describe({ baseUrl: target.baseUrl, requestId }),
      );
      return parseEnvironmentDescriptor(readSuccessResponse(response));
    },

    async exchange(baseUrl, credential, signal) {
      const target = normalizePairingTarget(baseUrl);
      const body = encodePairingOAuthExchangeBody(credential);
      const requestId = createRequestId();
      const response = await invokeBridge(bridge, signal, requestId, () =>
        bridge.exchange({ baseUrl: target.baseUrl, body, requestId }),
      );
      return parseAccessToken(readSuccessResponse(response));
    },

    async session(baseUrl, accessToken, signal) {
      const target = normalizePairingTarget(baseUrl);
      if (!isNonEmptyString(accessToken)) {
        throw new PairingHttpError('invalid-input', 'Pairing access token is required');
      }
      const requestId = createRequestId();
      const response = await invokeBridge(bridge, signal, requestId, () =>
        bridge.session({ baseUrl: target.baseUrl, accessToken, requestId }),
      );
      return parseSessionState(readSuccessResponse(response));
    },

    async issueRpcTicket(baseUrl, accessToken, signal) {
      const target = normalizePairingTarget(baseUrl);
      if (!isNonEmptyString(accessToken)) {
        throw new PairingHttpError('invalid-input', 'Pairing access token is required');
      }
      const requestId = createRequestId();
      const response = await invokeBridge(bridge, signal, requestId, () =>
        bridge.issueRpcTicket({ baseUrl: target.baseUrl, accessToken, requestId }),
      );
      return parseRpcTicket(readSuccessResponse(response));
    },
    async revokeSelf(baseUrl, accessToken, signal) {
      const target = normalizePairingTarget(baseUrl);
      if (!isNonEmptyString(accessToken)) {
        throw new PairingHttpError('invalid-input', 'Pairing access token is required');
      }
      if (typeof bridge.revokeSelf !== 'function') {
        throw new PairingHttpError('native-unavailable', 'Native LAN transport is unavailable');
      }
      const requestId = createRequestId();
      const response = await invokeBridge(bridge, signal, requestId, () =>
        bridge.revokeSelf!({
          baseUrl: target.baseUrl,
          accessToken,
          requestId,
          purpose: 'clients-revoke',
        }),
      );
      const data = readSuccessResponse(response);
      if (typeof data.revoked !== 'boolean') {
        throw new PairingHttpError('invalid-response', 'Pairing revoke response was invalid');
      }
      return data.revoked;
    },
  };
}

/**
 * Wrap the native permission request. The result only exposes a boolean; a
 * rejected platform call is treated as "not granted" so pairing stays blocked.
 */
export function createPairingLocalNetworkPermissionRequester(
  bridge: PairingLanBridge | null = resolvePairingLanBridge(),
): (() => Promise<{ readonly granted: boolean }>) | null {
  if (!bridge || typeof bridge.requestLocalNetworkPermission !== 'function') return null;
  return async () => {
    try {
      const result = await bridge.requestLocalNetworkPermission!();
      return { granted: result?.granted === true };
    } catch {
      return { granted: false };
    }
  };
}
