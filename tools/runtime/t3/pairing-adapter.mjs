// Controlled pairing authorization adapter for the pinned T3 server.
//
// MemoFlow keeps the desktop T3 server on loopback unless remote access is
// explicitly enabled, and only ever delegates a caller-supplied restricted
// scope set: the standard upstream client scope set, access management scopes
// and the desktop bootstrap credential never leave the local desktop profile.

import { fetchServiceActivitySnapshot } from './service-activity.mjs';

export const LOOPBACK_HOST = '127.0.0.1';
export const REMOTE_WILDCARD_HOST = '0.0.0.0';
export const PAIRING_LINK_SUBJECT = 'one-time-token';
export const DESKTOP_BOOTSTRAP_SUBJECT = 'desktop-bootstrap';
export const BROWSER_SESSION_METHOD = 'browser-session-cookie';

/**
 * Exact AuthStandardClientScopes from the pinned T3 contracts. Pairing grants
 * must declare a narrower set explicitly instead of falling back to this.
 */
export const T3_STANDARD_CLIENT_SCOPES = Object.freeze([
  'orchestration:read',
  'orchestration:operate',
  'settings:write',
  'providers:manage',
  'environment:maintain',
  'preview:operate',
  'diagnostics:read',
  'terminal:read',
  'terminal:operate',
  'source-control:write',
  'filesystem:read',
  'filesystem:write',
  'relay:read',
  'access:read',
  'access:write',
  'relay:write',
]);

const T3_KNOWN_SCOPES = new Set([...T3_STANDARD_CLIENT_SCOPES, 'review:write', 'relay:configure']);

// A paired mobile client must never be able to mint further grants or change
// the environment/T3 Connect exposure it came through.
const T3_MANAGEMENT_SCOPES = new Set([
  'access:read',
  'access:write',
  'environment:maintain',
  'relay:configure',
]);

/** Mobile pairing scopes: C-a-3a issues exactly read + operate. */
export const MOBILE_PAIRING_SCOPES = Object.freeze(['orchestration:read', 'orchestration:operate']);

const MOBILE_PAIRING_SCOPE_SET = new Set(MOBILE_PAIRING_SCOPES);

/**
 * Exact set check for the mobile pairing signing entry. Rejects extra
 * management scopes, a missing read scope, duplicates and forged operate.
 */
export function assertMobilePairingScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.length !== MOBILE_PAIRING_SCOPES.length) {
    throw new PairingAdapterError(
      'PAIRING_SCOPE_REJECTED',
      'Mobile pairing requires exactly orchestration:read and orchestration:operate',
    );
  }
  if (
    scopes.some((scope) => typeof scope !== 'string' || !MOBILE_PAIRING_SCOPE_SET.has(scope)) ||
    new Set(scopes).size !== MOBILE_PAIRING_SCOPES.length
  ) {
    throw new PairingAdapterError(
      'PAIRING_SCOPE_REJECTED',
      'Mobile pairing requires exactly orchestration:read and orchestration:operate',
    );
  }
  return Object.freeze([...scopes]);
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';

export class PairingAdapterError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PairingAdapterError';
    this.code = code;
  }
}

/**
 * Loopback is always the default listener. Remote reachability only exists
 * after an explicit `remoteAccessEnabled: true` opt-in and still keeps the
 * desktop's own control URL on loopback.
 */
export function resolveDesktopT3Network({ remoteAccessEnabled = false } = {}) {
  if (remoteAccessEnabled === true) {
    return {
      listenHost: REMOTE_WILDCARD_HOST,
      baseUrlHost: LOOPBACK_HOST,
      remoteReachable: true,
    };
  }
  return {
    listenHost: LOOPBACK_HOST,
    baseUrlHost: LOOPBACK_HOST,
    remoteReachable: false,
  };
}

export function validateRestrictedPairingScopes(scopes) {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new PairingAdapterError(
      'PAIRING_SCOPE_REJECTED',
      'Pairing requires an explicit restricted scope list',
    );
  }
  const normalized = scopes.map((scope) => {
    if (typeof scope !== 'string' || !T3_KNOWN_SCOPES.has(scope)) {
      throw new PairingAdapterError(
        'PAIRING_SCOPE_REJECTED',
        'Pairing scope is not a known T3 environment scope',
      );
    }
    return scope;
  });
  if (new Set(normalized).size !== normalized.length) {
    throw new PairingAdapterError('PAIRING_SCOPE_REJECTED', 'Pairing scopes must be unique');
  }
  if (T3_STANDARD_CLIENT_SCOPES.every((scope) => normalized.includes(scope))) {
    throw new PairingAdapterError(
      'PAIRING_SCOPE_REJECTED',
      'Pairing cannot issue the full T3 standard client scope set',
    );
  }
  for (const scope of normalized) {
    if (T3_MANAGEMENT_SCOPES.has(scope)) {
      throw new PairingAdapterError(
        'PAIRING_SCOPE_REJECTED',
        `Pairing cannot delegate management scope '${scope}'`,
      );
    }
  }
  return Object.freeze(normalized);
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new PairingAdapterError('PAIRING_INPUT_INVALID', `${field} is required`);
  }
  return value;
}

function normalizeLabel(label) {
  if (label === undefined) return undefined;
  if (typeof label !== 'string' || label.trim().length === 0) {
    throw new PairingAdapterError('PAIRING_INPUT_INVALID', 'Pairing label must be non-empty');
  }
  return label.trim();
}

function toIsoString(value) {
  if (typeof value === 'string') {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new Error('Invalid timestamp');
    return date.toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (value && typeof value === 'object') {
    if (typeof value.toISOString === 'function') {
      const iso = value.toISOString();
      if (typeof iso === 'string') return iso;
    }
    if (typeof value.epochMillis === 'number' && Number.isFinite(value.epochMillis)) {
      return new Date(value.epochMillis).toISOString();
    }
    if (typeof value.toDate === 'function') {
      const date = value.toDate();
      if (date instanceof Date && !Number.isNaN(date.getTime())) return date.toISOString();
    }
  }
  throw new Error('Invalid timestamp');
}

function normalizeScopeList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((scope) => typeof scope === 'string');
}

function normalizeClientMetadata(value) {
  if (!value || typeof value !== 'object') return Object.freeze({});
  const metadata = {};
  for (const field of ['label', 'ipAddress', 'userAgent', 'deviceType', 'os', 'browser']) {
    if (typeof value[field] === 'string' && value[field].trim().length > 0) {
      metadata[field] = value[field];
    }
  }
  return Object.freeze(metadata);
}

/**
 * Upstream T3 tags paired browser sessions created from a one-time pairing
 * token with `method: 'browser-session-cookie'` and `subject: 'one-time-token'`.
 * Desktop local sessions use `subject: 'desktop-bootstrap'` and must never be
 * treated as remote paired browser sessions.
 */
export function isRemoteBrowserClientSession(session) {
  return (
    Boolean(session) &&
    typeof session === 'object' &&
    session.method === BROWSER_SESSION_METHOD &&
    session.subject === PAIRING_LINK_SUBJECT &&
    session.current !== true
  );
}

function normalizeClientSessionRow(row, binding) {
  if (!row || typeof row !== 'object') throw new Error('Invalid client session');
  const sessionId = requireString(row.sessionId, 'client session id');
  const subject = requireString(row.subject, 'client session subject');
  const method = requireString(row.method, 'client session method');
  const scopes = normalizeScopeList(row.permissions !== undefined ? row.permissions : row.scopes);
  const issuedAt = toIsoString(row.issuedAt);
  const expiresAt = toIsoString(row.expiresAt);
  const lastConnectedAt =
    row.lastConnectedAt === null || row.lastConnectedAt === undefined
      ? null
      : toIsoString(row.lastConnectedAt);
  const connected = row.connected === true;
  const current = row.current === true;
  const isBrowserSession = method === BROWSER_SESSION_METHOD;
  const isRemoteBrowserSession = isRemoteBrowserClientSession({ method, subject, current });
  return {
    sessionId,
    subject,
    method,
    scopes: Object.freeze(scopes),
    client: normalizeClientMetadata(row.client),
    issuedAt,
    expiresAt,
    lastConnectedAt,
    connected,
    current,
    isBrowserSession,
    isRemoteBrowserSession,
    profileId: binding.profileId,
    identityId: binding.identityId,
    environmentId: binding.environmentId,
  };
}

function normalizeGrantRow(row, binding) {
  if (!row || typeof row !== 'object') throw new Error('Invalid pairing link');
  // `permissions` is the complete set; `scopes` is the legacy compatibility
  // field. Prefer permissions when present (an empty array is a real grant of
  // nothing and must not be bypassed by a stale scopes list).
  const scopes = normalizeScopeList(row.permissions !== undefined ? row.permissions : row.scopes);
  const createdAt = toIsoString(row.createdAt);
  const expiresAt = toIsoString(row.expiresAt);
  const label = typeof row.label === 'string' && row.label.length > 0 ? row.label : undefined;
  const subject =
    typeof row.subject === 'string' && row.subject.length > 0 ? row.subject : undefined;
  return {
    id: requireString(row.id, 'pairing link id'),
    scopes: Object.freeze(scopes),
    ...(label ? { label } : {}),
    ...(subject ? { subject } : {}),
    createdAt,
    expiresAt,
    profileId: binding.profileId,
    identityId: binding.identityId,
    environmentId: binding.environmentId,
  };
}

/**
 * Binds managed pairing grants to one Profile, its verified account identity
 * and the T3 environmentId, while keeping the upstream one-time-token grant
 * store as the single source of truth.
 */
export function createPairingAdapter({ binding, upstream, isActive = () => true }) {
  if (!binding || typeof binding !== 'object') {
    throw new PairingAdapterError('PAIRING_INPUT_INVALID', 'Pairing binding is required');
  }
  const normalizedBinding = Object.freeze({
    profileId: requireString(binding.profileId, 'profileId'),
    identityId: requireString(binding.identityId, 'identityId'),
    environmentId: requireString(binding.environmentId, 'environmentId'),
  });
  if (!upstream || typeof upstream !== 'object') {
    throw new PairingAdapterError('PAIRING_INPUT_INVALID', 'Pairing upstream is required');
  }
  for (const method of ['issueOneTimeToken', 'listActive', 'revoke']) {
    if (typeof upstream[method] !== 'function') {
      throw new PairingAdapterError(
        'PAIRING_INPUT_INVALID',
        `Pairing upstream is missing ${method}`,
      );
    }
  }
  if (typeof isActive !== 'function') {
    throw new PairingAdapterError('PAIRING_INPUT_INVALID', 'Pairing active guard is required');
  }

  let disposed = false;
  let disposing;
  /**
   * C-a-3a lifecycle map: grantId -> consumed client sessionId. The desktop
   * records the phone's session id when it confirms the session (the phone
   * sends it through the relay's fixed-purpose session confirmation), so
   * revoking the pairing link also revokes the exchanged client session.
   */
  const exchangedSessions = new Map();
  /** Live client sessions revoked through the fixed revoke-self route. */
  const revokedSessions = new Set();

  const currentlyActive = () => {
    try {
      return isActive() === true;
    } catch {
      return false;
    }
  };

  const assertUnlocked = () => {
    if (disposed) {
      throw new PairingAdapterError('PAIRING_CLOSED', 'Pairing adapter is closed');
    }
    if (!currentlyActive()) {
      throw new PairingAdapterError(
        'PROFILE_UNAVAILABLE',
        'Pairing requires the current unlocked Profile',
      );
    }
  };

  async function createGrant(input) {
    assertUnlocked();
    if (!input || typeof input !== 'object') {
      throw new PairingAdapterError('PAIRING_SCOPE_REJECTED', 'Pairing input is required');
    }
    const scopes = validateRestrictedPairingScopes(input.scopes);
    const label = normalizeLabel(input.label);
    const issued = await upstream.issueOneTimeToken({
      scopes: [...scopes],
      ...(label ? { label } : {}),
    });
    if (!issued || typeof issued !== 'object') {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid pairing credential',
      );
    }
    const id = requireString(issued.id, 'pairing credential id');
    const credential = requireString(issued.credential, 'pairing credential');
    let expiresAt;
    try {
      expiresAt = toIsoString(issued.expiresAt);
    } catch {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid pairing credential expiry',
      );
    }
    return {
      id,
      credential,
      scopes,
      ...(label ? { label } : {}),
      profileId: normalizedBinding.profileId,
      identityId: normalizedBinding.identityId,
      environmentId: normalizedBinding.environmentId,
      expiresAt,
    };
  }

  async function listGrants() {
    assertUnlocked();
    const rows = await upstream.listActive();
    if (!Array.isArray(rows)) {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid grant list',
      );
    }
    return rows
      .filter((row) => !row.subject?.startsWith?.('mcp-approval:'))
      .map((row) => normalizeGrantRow(row, normalizedBinding));
  }

  function registerExchangedSession(grantId, sessionId) {
    const linkId = requireString(grantId, 'pairing credential id');
    const sid = requireString(sessionId, 'client session id');
    exchangedSessions.set(linkId, sid);
    return true;
  }

  function sessionIdForGrant(grantId) {
    return exchangedSessions.get(grantId) ?? null;
  }

  async function listClientSessions() {
    assertUnlocked();
    if (typeof upstream.listClientSessions !== 'function') {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'Pairing upstream does not support listing client sessions',
      );
    }
    const rows = await upstream.listClientSessions();
    if (!Array.isArray(rows)) {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid client session list',
      );
    }
    return rows.map((row) => normalizeClientSessionRow(row, normalizedBinding));
  }

  async function revokeClientSession(sessionId) {
    assertUnlocked();
    if (typeof upstream.revokeClientSession !== 'function') {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'Pairing upstream does not support client session revocation',
      );
    }
    const sid = requireString(sessionId, 'client session id');
    const revoked = await upstream.revokeClientSession(sid);
    if (typeof revoked !== 'boolean') {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid revoke result',
      );
    }
    if (revoked) {
      revokedSessions.add(sid);
      for (const [grantId, mappedSessionId] of exchangedSessions) {
        if (mappedSessionId === sid) exchangedSessions.delete(grantId);
      }
    }
    return revoked;
  }

  /**
   * Fixed-purpose revoke for the phone itself: resolve the session behind its
   * own access token and revoke only that session. Never accepts a caller
   * supplied session id, so no other client can be targeted.
   */
  async function revokeOwnSession(accessToken) {
    assertUnlocked();
    if (typeof upstream.revokeSelf !== 'function') {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'Pairing upstream does not support self revocation',
      );
    }
    const token = requireString(accessToken, 'accessToken');
    const revoked = await upstream.revokeSelf(token);
    if (typeof revoked !== 'boolean') {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid revoke result',
      );
    }
    if (revoked) {
      for (const [grantId, sessionId] of exchangedSessions) {
        if (sessionId === upstream.sessionIdForToken?.(token)) exchangedSessions.delete(grantId);
      }
    }
    return revoked;
  }

  async function revokeGrant(id) {
    assertUnlocked();
    const linkId = requireString(id, 'pairing credential id');
    // A grant the phone already exchanged no longer exists as an active link;
    // the upstream link revoke answers false but the associated client
    // session must still be revoked (C-a-3a).
    const exchangedSessionId = exchangedSessions.get(linkId);
    let revoked = await upstream.revoke(linkId);
    if (typeof revoked !== 'boolean') {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid revoke result',
      );
    }
    if (exchangedSessionId && typeof upstream.revokeClientSession === 'function') {
      try {
        const sessionRevoked = await upstream.revokeClientSession(exchangedSessionId);
        if (sessionRevoked === true) revoked = true;
      } catch {
        // The link is revoked; the session sweep on dispose retries it.
      }
      exchangedSessions.delete(linkId);
    }
    return revoked;
  }

  async function revokeRemoteBrowserSessionsInternal(skipSessionIds = new Set()) {
    let revoked = 0;
    let failed = 0;
    if (
      typeof upstream.listClientSessions !== 'function' ||
      typeof upstream.revokeClientSession !== 'function'
    ) {
      return { revoked, failed };
    }
    try {
      const sessions = await upstream.listClientSessions();
      if (!Array.isArray(sessions)) {
        return { revoked, failed: failed + 1 };
      }
      for (const session of sessions) {
        if (!isRemoteBrowserClientSession(session)) continue;
        const sid = session.sessionId;
        if (typeof sid !== 'string' || sid.length === 0) {
          failed += 1;
          continue;
        }
        if (skipSessionIds.has(sid)) continue;
        skipSessionIds.add(sid);
        try {
          if ((await upstream.revokeClientSession(sid)) === true) {
            revoked += 1;
            revokedSessions.add(sid);
          } else {
            failed += 1;
          }
        } catch {
          failed += 1;
        }
      }
    } catch {
      failed += 1;
    }
    return { revoked, failed };
  }

  async function revokeRemoteBrowserSessions() {
    assertUnlocked();
    return revokeRemoteBrowserSessionsInternal();
  }

  async function revokeUnfinishedGrants() {
    let revoked = 0;
    let failed = 0;
    const revokedSessionIds = new Set();
    try {
      const rows = await upstream.listActive();
      if (!Array.isArray(rows)) {
        failed += 1;
      } else {
        // Sessions exchanged from links that are gone (consumed) must be
        // revoked too: the link row no longer lists them, but the client
        // session it minted stays alive until revoked here.
        for (const [linkId, sessionId] of [...exchangedSessions]) {
          if (typeof upstream.revokeClientSession !== 'function') continue;
          try {
            const sessionRevoked = await upstream.revokeClientSession(sessionId);
            if (sessionRevoked === true) {
              revoked += 1;
              revokedSessions.add(sessionId);
            }
            revokedSessionIds.add(sessionId);
            exchangedSessions.delete(linkId);
          } catch {
            failed += 1;
          }
        }
        for (const row of rows) {
          if (!row || typeof row.id !== 'string' || row.id.length === 0) {
            failed += 1;
            continue;
          }
          try {
            if ((await upstream.revoke(row.id)) === true) revoked += 1;
            else failed += 1;
          } catch {
            failed += 1;
          }
        }
      }
    } catch {
      failed += 1;
    }
    const remoteReport = await revokeRemoteBrowserSessionsInternal(revokedSessionIds);
    return { revoked: revoked + remoteReport.revoked, failed: failed + remoteReport.failed };
  }

  async function revokeAll() {
    assertUnlocked();
    return revokeUnfinishedGrants();
  }

  function dispose() {
    if (disposing) return disposing;
    disposed = true;
    disposing = (async () => {
      const report = await revokeUnfinishedGrants();
      try {
        if (typeof upstream.close === 'function') await upstream.close();
      } catch {
        return { revoked: report.revoked, failed: report.failed + 1 };
      }
      return report;
    })();
    return disposing;
  }

  /**
   * Idle sleep closes the local connection without signing out paired clients:
   * persistent grants and sessions stay in the T3 profile data for the wake.
   */
  function detach() {
    if (disposing) return disposing;
    disposed = true;
    disposing = (async () => {
      try {
        if (typeof upstream.close === 'function') await upstream.close();
      } catch {
        return { revoked: 0, failed: 1 };
      }
      return { revoked: 0, failed: 0 };
    })();
    return disposing;
  }

  return {
    profileId: normalizedBinding.profileId,
    identityId: normalizedBinding.identityId,
    environmentId: normalizedBinding.environmentId,
    get disposed() {
      return disposed;
    },
    createGrant,
    listGrants,
    listClientSessions,
    revokeGrant,
    revokeAll,
    revokeRemoteBrowserSessions,
    dispose,
    detach,
    registerExchangedSession,
    sessionIdForGrant,
    revokeClientSession,
    revokeOwnSession,
  };
}

/**
 * Client for the locked upstream auth management surface:
 *   POST /oauth/token                         (exchange desktop bootstrap credential)
 *   POST /api/auth/pairing-token              (issue restricted one-time-token)
 *   POST /api/auth/pairing-links/revoke       (revoke grant)
 *   RPC subscribeAuthAccess                   (list active grants, `access:read`)
 *
 * The desktop bootstrap credential and the admin bearer token stay private to
 * this closure; only newly minted restricted pairing credentials are returned.
 */
export function createLockedUpstreamPairingTransport({
  httpBaseUrl,
  credential,
  expectedEnvironmentId,
  fetchImpl = globalThis.fetch,
  listActiveImpl,
  listClientSessionsImpl,
  listAccessSnapshotImpl,
  activitySnapshotImpl,
  now = () => Date.now(),
} = {}) {
  requireString(httpBaseUrl, 'httpBaseUrl');
  if (typeof credential !== 'function') requireString(credential, 'credential');
  requireString(expectedEnvironmentId, 'expectedEnvironmentId');
  if (typeof fetchImpl !== 'function') {
    throw new PairingAdapterError('PAIRING_INPUT_INVALID', 'fetch is required');
  }
  const baseUrl = new URL(httpBaseUrl);
  if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
    throw new PairingAdapterError('PAIRING_INPUT_INVALID', 'httpBaseUrl must be HTTP');
  }
  const controller = new AbortController();
  let closed = false;
  let bearer;
  let bearerExpiresAt = 0;
  let bearerPromise;
  let lastSubjectToken;

  function assertOpen() {
    if (closed) {
      throw new PairingAdapterError('PAIRING_CLOSED', 'Pairing transport is closed');
    }
  }

  async function requestJson(path, init) {
    assertOpen();
    const response = await fetchImpl(new URL(path, baseUrl).toString(), {
      redirect: 'error',
      ...init,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS)]),
    });
    if (!response.ok) {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_FAILED',
        `T3 pairing request failed (${response.status})`,
      );
    }
    return response.json();
  }

  async function exchangeBearer() {
    // The desktop bootstrap credential is derived from a time window, so a
    // caller-supplied source must be resolved on every exchange instead of
    // treating the credential captured at startup as permanently valid.
    const subjectToken = requireString(
      typeof credential === 'function' ? await credential() : credential,
      'credential',
    );
    lastSubjectToken = subjectToken;
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: subjectToken,
      subject_token_type: 'urn:t3:params:oauth:token-type:environment-bootstrap',
      requested_token_type: ACCESS_TOKEN_TYPE,
      client_label: 'MemoFlow desktop pairing',
      client_device_type: 'desktop',
    });
    const result = await requestJson('/oauth/token', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body,
    });
    if (
      !result ||
      typeof result !== 'object' ||
      typeof result.access_token !== 'string' ||
      result.access_token.length === 0 ||
      result.token_type !== 'Bearer'
    ) {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid access token',
      );
    }
    if (result.issued_token_type !== ACCESS_TOKEN_TYPE) {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an unexpected token type',
      );
    }
    const expiresIn =
      typeof result.expires_in === 'number' && Number.isFinite(result.expires_in)
        ? result.expires_in
        : 0;
    bearer = result.access_token;
    bearerExpiresAt = now() + Math.max(0, expiresIn) * 1000;
    return bearer;
  }

  async function ensureBearer() {
    assertOpen();
    if (bearer && bearerExpiresAt > now() + 30_000) return bearer;
    if (!bearerPromise) {
      bearerPromise = exchangeBearer().finally(() => {
        bearerPromise = undefined;
      });
    }
    return bearerPromise;
  }

  async function issueOneTimeToken(input) {
    assertOpen();
    const scopes = validateRestrictedPairingScopes(input?.scopes);
    const label = normalizeLabel(input?.label);
    const token = await ensureBearer();
    const issued = await requestJson('/api/auth/pairing-token', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        scopes: [...scopes],
        ...(label ? { label } : {}),
      }),
    });
    if (!issued || typeof issued !== 'object') {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid pairing credential',
      );
    }
    if (issued.credential === lastSubjectToken || issued.credential === token) {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 pairing response returned a desktop credential',
      );
    }
    const id = requireString(issued.id, 'pairing credential id');
    const pairingCredential = requireString(issued.credential, 'pairing credential');
    let expiresAt;
    try {
      expiresAt = toIsoString(issued.expiresAt);
    } catch {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid pairing credential expiry',
      );
    }
    return {
      id,
      credential: pairingCredential,
      ...(label ? { label } : {}),
      expiresAt,
    };
  }

  async function fetchAccessSnapshot() {
    assertOpen();
    const token = await ensureBearer();
    const snapshot = await (listAccessSnapshotImpl ?? defaultFetchAccessSnapshotViaLockedRpc)({
      httpBaseUrl: baseUrl.origin,
      bearerToken: token,
      expectedEnvironmentId,
      signal: controller.signal,
      fetchImpl,
    });
    if (!snapshot || typeof snapshot !== 'object') {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid access snapshot',
      );
    }
    return snapshot;
  }

  async function listActive() {
    assertOpen();
    const token = await ensureBearer();
    const rows = listActiveImpl
      ? await listActiveImpl({
          httpBaseUrl: baseUrl.origin,
          bearerToken: token,
          expectedEnvironmentId,
          signal: controller.signal,
          fetchImpl,
        })
      : (await fetchAccessSnapshot()).pairingLinks;
    if (!Array.isArray(rows)) {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid grant list',
      );
    }
    return rows.map((row) => {
      if (!row || typeof row !== 'object') throw new Error('Invalid pairing link');
      const scopes = normalizeScopeList(
        row.permissions !== undefined ? row.permissions : row.scopes,
      );
      return {
        id: requireString(row.id, 'pairing link id'),
        scopes,
        ...(typeof row.label === 'string' && row.label.length > 0 ? { label: row.label } : {}),
        ...(typeof row.subject === 'string' && row.subject.length > 0
          ? { subject: row.subject }
          : {}),
        createdAt: toIsoString(row.createdAt),
        expiresAt: toIsoString(row.expiresAt),
      };
    });
  }

  async function listClientSessions() {
    assertOpen();
    const token = await ensureBearer();
    const rows = listClientSessionsImpl
      ? await listClientSessionsImpl({
          httpBaseUrl: baseUrl.origin,
          bearerToken: token,
          expectedEnvironmentId,
          signal: controller.signal,
          fetchImpl,
        })
      : (await fetchAccessSnapshot()).clientSessions;
    if (!Array.isArray(rows)) {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid client session list',
      );
    }
    return rows.map((row) => {
      if (!row || typeof row !== 'object') throw new Error('Invalid client session');
      const scopes = normalizeScopeList(
        row.permissions !== undefined ? row.permissions : row.scopes,
      );
      return {
        sessionId: requireString(row.sessionId, 'client session id'),
        subject: requireString(row.subject, 'client session subject'),
        method: requireString(row.method, 'client session method'),
        scopes,
        client: normalizeClientMetadata(row.client),
        issuedAt: toIsoString(row.issuedAt),
        expiresAt: toIsoString(row.expiresAt),
        lastConnectedAt:
          row.lastConnectedAt === null || row.lastConnectedAt === undefined
            ? null
            : toIsoString(row.lastConnectedAt),
        connected: row.connected === true,
        current: row.current === true,
      };
    });
  }

  async function revokeClientSession(sessionId) {
    assertOpen();
    const sid = requireString(sessionId, 'client session id');
    const token = await ensureBearer();
    const result = await requestJson('/api/auth/clients/revoke', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ sessionId: sid }),
    });
    if (!result || typeof result !== 'object' || typeof result.revoked !== 'boolean') {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid client session revoke result',
      );
    }
    return result.revoked;
  }

  async function revoke(id) {
    assertOpen();
    const linkId = requireString(id, 'pairing credential id');
    const token = await ensureBearer();
    const result = await requestJson('/api/auth/pairing-links/revoke', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: linkId }),
    });
    if (!result || typeof result !== 'object' || typeof result.revoked !== 'boolean') {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid revoke result',
      );
    }
    return result.revoked;
  }

  async function inspectServiceActivity(options = {}) {
    assertOpen();
    const token = await ensureBearer();
    const timeout = AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS);
    const signal = options.signal
      ? AbortSignal.any([controller.signal, options.signal, timeout])
      : AbortSignal.any([controller.signal, timeout]);
    const snapshot = await (activitySnapshotImpl ?? fetchServiceActivitySnapshot)({
      httpBaseUrl: baseUrl.origin,
      bearerToken: token,
      expectedEnvironmentId,
      signal,
      fetchImpl,
    });
    if (!snapshot || typeof snapshot !== 'object') {
      throw new PairingAdapterError(
        'PAIRING_UPSTREAM_INVALID',
        'T3 returned an invalid service activity snapshot',
      );
    }
    return snapshot;
  }

  async function close() {
    closed = true;
    controller.abort();
    bearer = undefined;
    bearerExpiresAt = 0;
    bearerPromise = undefined;
    lastSubjectToken = undefined;
  }

  return {
    issueOneTimeToken,
    listActive,
    listClientSessions,
    revoke,
    revokeClientSession,
    inspectServiceActivity,
    close,
    get environmentId() {
      return expectedEnvironmentId;
    },
  };
}

async function defaultFetchAccessSnapshotViaLockedRpc(input) {
  const Effect = await import('effect/Effect');
  const Stream = await import('effect/Stream');
  const Socket = await import('@effect/platform-node/NodeWS');
  const Auth =
    await import('../../../vendor/t3code/packages/client-runtime/src/authorization/remote.ts');
  const { fetchRemoteEnvironmentDescriptor } =
    await import('../../../vendor/t3code/packages/client-runtime/src/environment/descriptor.ts');
  const { PrimaryConnectionTarget } =
    await import('../../../vendor/t3code/packages/client-runtime/src/connection/model.ts');
  const { appendOrchestrationProtocol, orchestrationProtocolCompatibilityError } =
    await import('../../../vendor/t3code/packages/client-runtime/src/connection/compatibility.ts');
  const { layerRemoteHttpClient } =
    await import('../../../vendor/t3code/packages/client-runtime/src/rpc/http.ts');
  const RpcSession =
    await import('../../../vendor/t3code/packages/client-runtime/src/rpc/session.ts');
  const { WS_METHODS } = await import('../../../vendor/t3code/packages/contracts/src/index.ts');

  const program = Effect.gen(function* () {
    const descriptor = yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl: input.httpBaseUrl });
    if (descriptor.environmentId !== input.expectedEnvironmentId) {
      return yield* Effect.fail(new Error('T3 environment mismatch'));
    }
    const mismatch = orchestrationProtocolCompatibilityError(descriptor);
    if (mismatch) return yield* Effect.fail(mismatch);
    const wsBaseUrl = input.httpBaseUrl.replace(/^http:/, 'ws:');
    const socketUrl = yield* Auth.resolveRemoteWebSocketConnectionUrl({
      httpBaseUrl: input.httpBaseUrl,
      wsBaseUrl,
      bearerToken: input.bearerToken,
    });
    const factory = yield* RpcSession.make({ omitKeybindings: true });
    const target = new PrimaryConnectionTarget({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl: input.httpBaseUrl,
      wsBaseUrl,
    });
    const session = yield* factory.connect({
      target,
      descriptor,
      socketUrl: appendOrchestrationProtocol(socketUrl),
      httpBaseUrl: input.httpBaseUrl,
      httpAuthorization: null,
      environmentId: descriptor.environmentId,
      label: descriptor.label,
    });
    yield* session.ready;
    const head = yield* Stream.runHead(session.client[WS_METHODS.subscribeAuthAccess]({}));
    if (head._tag !== 'Some' || head.value.type !== 'snapshot') {
      return yield* Effect.fail(new Error('Missing T3 access snapshot'));
    }
    return head.value.payload;
  });

  return Effect.runPromise(
    program.pipe(
      Effect.scoped,
      Effect.provide(layerRemoteHttpClient(input.fetchImpl)),
      Effect.provide(Socket.layerWebSocketConstructor),
    ),
    { signal: input.signal },
  );
}
