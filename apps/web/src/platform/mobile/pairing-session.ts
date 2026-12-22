/**
 * Mobile desktop-pairing session records (#1690 B2-b2-1).
 *
 * Storage is located by `PairingScope = { serverOrigin, identityId }` — the
 * MemoFlow server the phone is signed into and the current account identity —
 * never by the desktop address. One phone keeps a single active desktop
 * pairing per MemoFlow server + identity. The desktop origin/profile/environment
 * identifiers are stored inside the record (`PairingBinding`).
 *
 * Records are versioned and mutually exclusive:
 * - `invite`: one-time credential that has not been exchanged yet;
 * - `exchange-pending`: mark written before a real exchange request; the
 *   credential is deliberately dropped so a restart can never replay it;
 * - `session`: access token + metadata returned by the handshake;
 * - `invalid`: terminal failure marker (expired / rejected / exchange-unknown).
 *
 * Legacy v1 records keep their deserialization path so an existing pairing can
 * be migrated only when its ownership of the current MemoFlow server can be
 * proved. Ambiguous records are never copied across servers and never guessed.
 */
import type { PairingBinding, PairingScope, PairingSecretRecord } from '@memoflow/app-vue/web-core';

export const PAIRING_STORAGE_NAMESPACE_V2 = 'memoflow.pairing.v2';
/** Legacy v1 keys were `memoflow.pairing.<server-origin>.<profile>`. */
export const PAIRING_STORAGE_NAMESPACE_V1 = 'memoflow.pairing';
export const PAIRING_SESSION_RECORD_VERSION = 2 as const;
export const PAIRING_LEGACY_RECORD_VERSION = 1 as const;
export const PAIRING_DEFAULT_IDENTITY = 'default';

export class PairingScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PairingScopeError';
  }
}

/** Normalize a server/desktop address to its URL origin (fallback: trimmed). */
export function normalizePairingOrigin(value: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed.length === 0) return '';
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed.replace(/\/+$/u, '');
  }
}

/**
 * True only for a resolved account identity. The placeholder `default` identity
 * must never be used to initiate a real handshake or persist a pairing session.
 */
export function isResolvedPairingIdentity(
  identityId: string | null | undefined,
): identityId is string {
  if (typeof identityId !== 'string') return false;
  const trimmed = identityId.trim();
  return trimmed.length > 0 && trimmed !== PAIRING_DEFAULT_IDENTITY;
}

/** Resolve the storage scope, refusing an unresolved (`default`/empty) identity. */
export function resolvePairingScope(input: {
  readonly serverOrigin: string | null | undefined;
  readonly identityId: string | null | undefined;
}): PairingScope | null {
  const serverOrigin = normalizePairingOrigin(input.serverOrigin ?? '');
  if (serverOrigin.length === 0) return null;
  if (!isResolvedPairingIdentity(input.identityId)) return null;
  return { serverOrigin, identityId: input.identityId.trim() };
}

/** Validate a scope for real storage access. */
export function assertPairingScope(scope: PairingScope): PairingScope {
  const serverOrigin = normalizePairingOrigin(scope.serverOrigin);
  if (serverOrigin.length === 0) {
    throw new PairingScopeError('pairing scope requires a server origin');
  }
  if (!isResolvedPairingIdentity(scope.identityId)) {
    throw new PairingScopeError('pairing scope requires a resolved account identity');
  }
  return { serverOrigin, identityId: scope.identityId.trim() };
}

/**
 * Primary secure-storage key: `memoflow.pairing.v2.<server-origin>.<identity>`.
 * Both parts are URI-encoded so origins/identities containing separators stay
 * unambiguous.
 */
export function pairingScopeKey(scope: PairingScope): string {
  const valid = assertPairingScope(scope);
  return `${PAIRING_STORAGE_NAMESPACE_V2}.${encodeURIComponent(valid.serverOrigin)}.${encodeURIComponent(valid.identityId)}`;
}

/** True for old v1 keys and false for the v2 namespace. */
export function isLegacyPairingStorageKey(key: string): boolean {
  return (
    key.startsWith(`${PAIRING_STORAGE_NAMESPACE_V1}.`) &&
    !key.startsWith(`${PAIRING_STORAGE_NAMESPACE_V2}.`)
  );
}

/** Split a legacy v1 key into its encoded desktop-origin and profile parts. */
export function parseLegacyPairingStorageKey(
  key: string,
): { readonly desktopOrigin: string; readonly profile: string } | null {
  if (!isLegacyPairingStorageKey(key)) return null;
  const rest = key.slice(`${PAIRING_STORAGE_NAMESPACE_V1}.`.length);
  // Encoded origins contain unescaped dots (hostnames), so split on the last
  // separator: the legacy profile segment is the trailing component.
  const separator = rest.lastIndexOf('.');
  if (separator <= 0) return null;
  const encodedOrigin = rest.slice(0, separator);
  const encodedProfile = rest.slice(separator + 1);
  if (encodedOrigin.length === 0 || encodedProfile.length === 0) return null;
  try {
    return {
      desktopOrigin: decodeURIComponent(encodedOrigin),
      profile: decodeURIComponent(encodedProfile),
    };
  } catch {
    return null;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function readBinding(value: Record<string, unknown>): PairingBinding | null {
  for (const field of ['baseUrl', 'environmentId', 'identityId', 'profileId', 'grantId'] as const) {
    if (!isNonEmptyString(value[field])) return null;
  }
  if (value.label !== undefined && !isNonEmptyString(value.label)) return null;
  return {
    baseUrl: normalizePairingOrigin(value.baseUrl as string),
    environmentId: value.environmentId as string,
    identityId: value.identityId as string,
    profileId: value.profileId as string,
    grantId: value.grantId as string,
    ...(value.label !== undefined ? { label: value.label as string } : {}),
  };
}

function hasExclusiveSecretFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  const secretFields = [
    'credential',
    'expiresAt',
    'startedAt',
    'accessToken',
    'tokenType',
    'scopes',
    'sessionExpiresAt',
    'sessionId',
    'reason',
  ] as const;
  for (const field of secretFields) {
    const present = value[field] !== undefined;
    if (present && !allowed.includes(field)) return false;
  }
  return true;
}

/** Serialize a versioned v2 record (mutually exclusive kinds, strict fields). */
export function serializePairingSecretRecord(record: PairingSecretRecord): string {
  const binding = {
    baseUrl: normalizePairingOrigin(record.baseUrl),
    environmentId: record.environmentId,
    identityId: record.identityId,
    profileId: record.profileId,
    grantId: record.grantId,
    ...(record.label !== undefined ? { label: record.label } : {}),
  };
  switch (record.kind) {
    case 'invite':
      return JSON.stringify({
        version: PAIRING_SESSION_RECORD_VERSION,
        kind: 'invite',
        ...binding,
        credential: record.credential,
        expiresAt: record.expiresAt,
      });
    case 'exchange-pending':
      return JSON.stringify({
        version: PAIRING_SESSION_RECORD_VERSION,
        kind: 'exchange-pending',
        ...binding,
        startedAt: record.startedAt,
      });
    case 'session':
      return JSON.stringify({
        version: PAIRING_SESSION_RECORD_VERSION,
        kind: 'session',
        ...binding,
        accessToken: record.accessToken,
        tokenType: 'Bearer',
        scopes: [...record.scopes],
        sessionExpiresAt: record.sessionExpiresAt,
        ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
      });
    case 'invalid':
      return JSON.stringify({
        version: PAIRING_SESSION_RECORD_VERSION,
        kind: 'invalid',
        ...binding,
        reason: record.reason,
      });
  }
}

/** Parse a v2 record; malformed, mixed-kind or unknown-version JSON returns null. */
export function deserializePairingSecretRecord(
  raw: string | null | undefined,
): PairingSecretRecord | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  if (value.version !== PAIRING_SESSION_RECORD_VERSION) return null;
  const binding = readBinding(value);
  if (!binding) return null;
  switch (value.kind) {
    case 'invite': {
      if (!hasExclusiveSecretFields(value, ['credential', 'expiresAt'])) return null;
      if (!isNonEmptyString(value.credential) || !isNonEmptyString(value.expiresAt)) return null;
      if (!Number.isFinite(Date.parse(value.expiresAt as string))) return null;
      return {
        version: 2,
        kind: 'invite',
        ...binding,
        credential: value.credential,
        expiresAt: value.expiresAt,
      };
    }
    case 'exchange-pending': {
      if (!hasExclusiveSecretFields(value, ['startedAt'])) return null;
      if (!isNonEmptyString(value.startedAt)) return null;
      if (!Number.isFinite(Date.parse(value.startedAt as string))) return null;
      return { version: 2, kind: 'exchange-pending', ...binding, startedAt: value.startedAt };
    }
    case 'session': {
      if (
        !hasExclusiveSecretFields(value, [
          'accessToken',
          'tokenType',
          'scopes',
          'sessionExpiresAt',
          'sessionId',
        ])
      ) {
        return null;
      }
      if (!isNonEmptyString(value.accessToken)) return null;
      if (value.tokenType !== 'Bearer') return null;
      if (!Array.isArray(value.scopes) || !value.scopes.every((scope) => isNonEmptyString(scope))) {
        return null;
      }
      if (!isNonEmptyString(value.sessionExpiresAt)) return null;
      if (!Number.isFinite(Date.parse(value.sessionExpiresAt as string))) return null;
      if (value.sessionId !== undefined && !isNonEmptyString(value.sessionId)) return null;
      return {
        version: 2,
        kind: 'session',
        ...binding,
        accessToken: value.accessToken,
        tokenType: 'Bearer',
        scopes: [...(value.scopes as string[])],
        sessionExpiresAt: value.sessionExpiresAt,
        ...(value.sessionId !== undefined ? { sessionId: value.sessionId as string } : {}),
      };
    }
    case 'invalid': {
      if (!hasExclusiveSecretFields(value, ['reason'])) return null;
      if (
        value.reason !== 'expired' &&
        value.reason !== 'rejected' &&
        value.reason !== 'exchange-unknown'
      ) {
        return null;
      }
      return { version: 2, kind: 'invalid', ...binding, reason: value.reason };
    }
    default:
      return null;
  }
}

/** Legacy v1 invite record (kept only for read/migration). */
export interface LegacyPairingCredentialRecord {
  readonly version: 1;
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly credential: string;
  readonly label?: string;
  readonly expiresAt: string;
}

/** Parse a legacy v1 record; corrupt or incomplete JSON returns null. */
export function deserializeLegacyPairingCredential(
  raw: string | null | undefined,
): LegacyPairingCredentialRecord | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  if (value.version !== PAIRING_LEGACY_RECORD_VERSION) return null;
  for (const field of [
    'baseUrl',
    'environmentId',
    'identityId',
    'profileId',
    'grantId',
    'credential',
    'expiresAt',
  ] as const) {
    if (!isNonEmptyString(value[field])) return null;
  }
  if (value.label !== undefined && !isNonEmptyString(value.label)) return null;
  return {
    version: 1,
    baseUrl: normalizePairingOrigin(value.baseUrl as string),
    environmentId: value.environmentId as string,
    identityId: value.identityId as string,
    profileId: value.profileId as string,
    grantId: value.grantId as string,
    credential: value.credential as string,
    ...(value.label !== undefined ? { label: value.label as string } : {}),
    expiresAt: value.expiresAt as string,
  };
}

export type PairingLegacyMigrationOutcome =
  | { readonly status: 'none' }
  | { readonly status: 'needs-repair'; readonly legacyKey: string }
  | {
      readonly status: 'migrated';
      readonly legacyKey: string;
      readonly record: PairingSecretRecord;
    };

/**
 * Decide whether a legacy v1 entry belongs to the current MemoFlow server and
 * identity. Migration requires an explicit address match (legacy desktop origin
 * equals the current MemoFlow server origin) plus matching identity; anything
 * else is ambiguous and must prompt re-pairing rather than guess a server.
 */
export function migrateLegacyPairingCredential(input: {
  readonly legacyKey: string;
  readonly legacy: LegacyPairingCredentialRecord;
  readonly scope: PairingScope;
  readonly now?: number;
}): PairingLegacyMigrationOutcome {
  const scope = assertPairingScope(input.scope);
  const keyParts = parseLegacyPairingStorageKey(input.legacyKey);
  const legacyOrigin = normalizePairingOrigin(input.legacy.baseUrl);
  if (keyParts === null) return { status: 'none' };
  // Legacy v1 keys were keyed by `(desktop origin, account profile)`; the
  // trailing profile segment is the identity filter for the current account.
  const matchesIdentity = keyParts.profile === scope.identityId;
  if (!matchesIdentity) return { status: 'none' };
  // Ownership of the current MemoFlow server is only provable when the legacy
  // desktop origin explicitly equals the current server origin. Otherwise the
  // entry is ambiguous and must prompt re-pairing (never guess/cross-migrate).
  const matchesServer =
    legacyOrigin === scope.serverOrigin &&
    normalizePairingOrigin(keyParts.desktopOrigin) === scope.serverOrigin;
  if (!matchesServer) return { status: 'needs-repair', legacyKey: input.legacyKey };

  const binding: PairingBinding = {
    baseUrl: legacyOrigin,
    environmentId: input.legacy.environmentId,
    identityId: input.legacy.identityId,
    profileId: input.legacy.profileId,
    grantId: input.legacy.grantId,
    ...(input.legacy.label !== undefined ? { label: input.legacy.label } : {}),
  };
  const now = input.now ?? Date.now();
  const expiresAtMillis = Date.parse(input.legacy.expiresAt);
  const record: PairingSecretRecord =
    !Number.isFinite(expiresAtMillis) || expiresAtMillis <= now
      ? { version: 2, kind: 'invalid', ...binding, reason: 'expired' }
      : {
          version: 2,
          kind: 'invite',
          ...binding,
          credential: input.legacy.credential,
          expiresAt: input.legacy.expiresAt,
        };
  return { status: 'migrated', legacyKey: input.legacyKey, record };
}

/** Build a v2 invite record from a validated invite payload (v1 shape). */
export function pairingSecretFromInvite(invite: {
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly credential: string;
  readonly label?: string;
  readonly expiresAt: string;
}): PairingSecretRecord {
  return {
    version: 2,
    kind: 'invite',
    baseUrl: normalizePairingOrigin(invite.baseUrl),
    environmentId: invite.environmentId,
    identityId: invite.identityId,
    profileId: invite.profileId,
    grantId: invite.grantId,
    ...(invite.label !== undefined ? { label: invite.label } : {}),
    credential: invite.credential,
    expiresAt: invite.expiresAt,
  };
}

/**
 * Transition an invite record to `exchange-pending`: the one-time credential is
 * dropped so a restart while a real handshake is in flight cannot replay it.
 */
export function beginPairingExchange(
  record: PairingSecretRecord,
  startedAt: string = new Date().toISOString(),
): PairingSecretRecord {
  return {
    version: 2,
    kind: 'exchange-pending',
    baseUrl: record.baseUrl,
    environmentId: record.environmentId,
    identityId: record.identityId,
    profileId: record.profileId,
    grantId: record.grantId,
    ...(record.label !== undefined ? { label: record.label } : {}),
    startedAt,
  };
}
