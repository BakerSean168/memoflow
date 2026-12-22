/**
 * Mobile pairing invite parsing and strict validation (#1690 B2-b).
 *
 * The invite format is fixed by the desktop pairing backend (B2-a1):
 * `MFPAIR1:<base64url(JSON)>` and the QR/deep-link URI
 * `memoflow://pair?code=<MFPAIR1:...>`.
 *
 * Parsing is a pure function with no Capacitor dependency so it can be unit
 * tested on every lane and reused by a future scanner or deep-link handler.
 * This module never performs network requests and never logs invite data; the
 * raw invite (and especially its credential) is only returned to the caller.
 */
import {
  MOBILE_PAIRING_INVITE_PREFIX,
  MOBILE_PAIRING_INVITE_VERSION,
  MOBILE_PAIRING_URI_PREFIX,
  decodeMobilePairingInvite,
  parseMobilePairingQrUri,
  type MobilePairingInvitePayload,
} from '@memoflow/desktop-contracts/mobile-pairing';

export const PAIRING_INVITE_PREFIX = MOBILE_PAIRING_INVITE_PREFIX;
export const PAIRING_INVITE_VERSION = MOBILE_PAIRING_INVITE_VERSION;
export const PAIRING_DEEP_LINK_PREFIX = MOBILE_PAIRING_URI_PREFIX;
export const PAIRING_INVITE_MAX_LENGTH = 8192;

export type PairingInviteErrorCode =
  | 'invalid-format'
  | 'expired'
  | 'missing-fields'
  | 'unsupported-version'
  | 'invalid-base-url';

export type PairingInviteErrorReason =
  | 'empty'
  | 'too-long'
  | 'invalid-prefix'
  | 'invalid-encoding'
  | 'invalid-json'
  | 'not-object'
  | 'missing-required-field'
  | 'invalid-field'
  | 'unsupported-version'
  | 'unknown-field'
  | 'invalid-base-url'
  | 'invalid-expires-at'
  | 'expired'
  | 'invalid-deep-link'
  | 'invalid-deep-link-code';

/**
 * Validation failure for a pairing invite. Every failure carries a distinct
 * reason so the UI can distinguish malformed input, a missing field, an
 * unsupported version and an expired invite instead of swallowing the error.
 * 配对邀请校验失败。错误原因区分格式错误、字段缺失、版本不支持与已过期。
 */
export class PairingInviteError extends Error {
  readonly code: PairingInviteErrorCode;
  readonly reason: PairingInviteErrorReason;
  readonly field?: string;

  constructor(
    code: PairingInviteErrorCode,
    reason: PairingInviteErrorReason,
    message: string,
    field?: string,
  ) {
    super(message);
    this.name = 'PairingInviteError';
    this.code = code;
    this.reason = reason;
    this.field = field;
  }
}

export interface PairingInvite {
  readonly version: 1;
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly credential: string;
  readonly label?: string;
  readonly expiresAt: string;
  readonly expiresAtMillis: number;
}

export type PairingInviteParseResult =
  | { readonly ok: true; readonly invite: PairingInvite }
  | { readonly ok: false; readonly error: PairingInviteError };

export interface ParsePairingInviteOptions {
  /** Clock injection for deterministic expiry checks; defaults to Date.now(). */
  readonly now?: number;
}

/**
 * Required non-empty fields. `label` is optional in the B2-a1 contract but is
 * part of the documented invite payload and must be non-empty when present.
 * 必填非空字段；`label` 在 B2-a1 契约中可省略，但出现在载荷里时必须非空。
 */
const REQUIRED_STRING_FIELDS = [
  'baseUrl',
  'environmentId',
  'identityId',
  'profileId',
  'grantId',
  'credential',
  'label',
  'expiresAt',
] as const;
const KNOWN_FIELDS = new Set<string>(['version', ...REQUIRED_STRING_FIELDS]);

function base64UrlDecode(encoded: string): string | null {
  const normalized = encoded.replace(/-/gu, '+').replace(/_/gu, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function inspectPayload(raw: unknown):
  | {
      version?: unknown;
      expiresAt?: unknown;
      baseUrl?: unknown;
      fields: Record<string, unknown>;
    }
  | PairingInviteError {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return new PairingInviteError(
      'invalid-format',
      'not-object',
      'Invite payload must be an object',
    );
  }
  const fields = raw as Record<string, unknown>;
  const version = fields.version;
  if (version === undefined || version === null) {
    return new PairingInviteError(
      'missing-fields',
      'missing-required-field',
      'Invite is missing version',
      'version',
    );
  }
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    return new PairingInviteError(
      'invalid-format',
      'invalid-field',
      'Invite version is invalid',
      'version',
    );
  }
  if (version !== PAIRING_INVITE_VERSION) {
    return new PairingInviteError(
      'unsupported-version',
      'unsupported-version',
      `Unsupported invite version ${version}`,
      'version',
    );
  }
  for (const key of Object.keys(fields)) {
    if (!KNOWN_FIELDS.has(key)) {
      return new PairingInviteError(
        'invalid-format',
        'unknown-field',
        `Invite contains unknown field ${key}`,
        key,
      );
    }
  }
  for (const field of REQUIRED_STRING_FIELDS) {
    const value = fields[field];
    if (field === 'baseUrl') {
      if (value === undefined || value === null) {
        return new PairingInviteError(
          'missing-fields',
          'missing-required-field',
          'Invite is missing baseUrl',
          'baseUrl',
        );
      }
      continue;
    }
    if (value === undefined || value === null) {
      return new PairingInviteError(
        'missing-fields',
        'missing-required-field',
        `Invite is missing ${field}`,
        field,
      );
    }
    if (typeof value !== 'string' || value.trim().length === 0) {
      return new PairingInviteError(
        'missing-fields',
        'invalid-field',
        `Invite field ${field} must be a non-empty string`,
        field,
      );
    }
  }
  return {
    version,
    expiresAt: fields.expiresAt,
    baseUrl: fields.baseUrl,
    fields,
  };
}

/** Decode a raw `MFPAIR1:<base64url(json)>` code into its JSON payload. */
function decodeCodeJson(code: string): unknown | PairingInviteError {
  if (typeof code !== 'string' || code.length === 0) {
    return new PairingInviteError('invalid-format', 'empty', 'Invite code is empty');
  }
  if (code.length > PAIRING_INVITE_MAX_LENGTH) {
    return new PairingInviteError('invalid-format', 'too-long', 'Invite code is too long');
  }
  if (!code.startsWith(PAIRING_INVITE_PREFIX)) {
    return new PairingInviteError(
      'invalid-format',
      'invalid-prefix',
      `Invite must start with ${PAIRING_INVITE_PREFIX}`,
    );
  }
  const encoded = code.slice(PAIRING_INVITE_PREFIX.length);
  if (encoded.length === 0 || !/^[A-Za-z0-9_-]+$/u.test(encoded) || encoded.length % 4 === 1) {
    return new PairingInviteError(
      'invalid-format',
      'invalid-encoding',
      'Invite encoding is invalid',
    );
  }
  const json = base64UrlDecode(encoded);
  if (json === null) {
    return new PairingInviteError(
      'invalid-format',
      'invalid-encoding',
      'Invite encoding is invalid',
    );
  }
  try {
    return JSON.parse(json);
  } catch {
    return new PairingInviteError(
      'invalid-format',
      'invalid-json',
      'Invite payload is not valid JSON',
    );
  }
}

function toInvite(payload: MobilePairingInvitePayload): PairingInvite {
  const expiresAtMillis = Date.parse(payload.expiresAt);
  return Object.freeze({
    version: 1 as const,
    baseUrl: payload.baseUrl,
    environmentId: payload.environmentId,
    identityId: payload.identityId,
    profileId: payload.profileId,
    grantId: payload.grantId,
    credential: payload.credential,
    ...(payload.label !== undefined ? { label: payload.label } : {}),
    expiresAt: payload.expiresAt,
    expiresAtMillis,
  });
}

function validatePayload(raw: unknown, now: number): PairingInvite {
  const inspected = inspectPayload(raw);
  if (inspected instanceof PairingInviteError) throw inspected;

  const baseUrlError = validateHttpBaseUrl(inspected.baseUrl);
  if (baseUrlError) throw baseUrlError;

  const expiresAt = inspected.expiresAt as string;
  const expiresAtMillis = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMillis)) {
    throw new PairingInviteError(
      'invalid-format',
      'invalid-expires-at',
      'Invite expiresAt is not a valid timestamp',
      'expiresAt',
    );
  }
  if (!Number.isFinite(now)) {
    throw new PairingInviteError('expired', 'expired', 'Invite has expired', 'expiresAt');
  }
  if (expiresAtMillis <= now) {
    throw new PairingInviteError('expired', 'expired', 'Invite has expired', 'expiresAt');
  }

  // Delegate the strict structural check to the shared B2-a1 contract so both
  // sides agree on version, field set, baseUrl shape, label length and expiry.
  let decoded: MobilePairingInvitePayload;
  try {
    const canonical: MobilePairingInvitePayload = {
      version: 1,
      baseUrl: inspected.baseUrl as string,
      environmentId: inspected.fields.environmentId as string,
      identityId: inspected.fields.identityId as string,
      profileId: inspected.fields.profileId as string,
      grantId: inspected.fields.grantId as string,
      credential: inspected.fields.credential as string,
      label: inspected.fields.label as string,
      expiresAt,
    };
    const contractNow = Number.isFinite(expiresAtMillis)
      ? Math.min(now, expiresAtMillis - 1, Number.MAX_SAFE_INTEGER)
      : now;
    decoded = decodeMobilePairingInvite(
      `${PAIRING_INVITE_PREFIX}${base64UrlEncode(JSON.stringify(canonical))}`,
      { now: contractNow },
    );
  } catch {
    throw new PairingInviteError('invalid-format', 'invalid-field', 'Invite payload is invalid');
  }
  return toInvite(decoded);
}

function base64UrlEncode(json: string): string {
  const bytes = new TextEncoder().encode(json);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function validateHttpBaseUrl(value: unknown): PairingInviteError | null {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return new PairingInviteError(
      'invalid-base-url',
      'invalid-base-url',
      'Invite baseUrl is invalid',
      'baseUrl',
    );
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return new PairingInviteError(
      'invalid-base-url',
      'invalid-base-url',
      'Invite baseUrl is not a valid URL',
      'baseUrl',
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return new PairingInviteError(
      'invalid-base-url',
      'invalid-base-url',
      'Invite baseUrl must use http or https',
      'baseUrl',
    );
  }
  if (url.hostname.length === 0 || url.username.length > 0 || url.password.length > 0) {
    return new PairingInviteError(
      'invalid-base-url',
      'invalid-base-url',
      'Invite baseUrl must be an http(s) origin without embedded credentials',
      'baseUrl',
    );
  }
  return null;
}

function parseCode(code: string, now: number, source: 'invite' | 'deep-link'): PairingInvite {
  const raw = decodeCodeJson(code);
  if (raw instanceof PairingInviteError) {
    if (source === 'deep-link' && raw.reason === 'invalid-prefix') {
      throw new PairingInviteError(
        'invalid-format',
        'invalid-deep-link-code',
        `Pairing link code must start with ${PAIRING_INVITE_PREFIX}`,
      );
    }
    throw raw;
  }
  return validatePayload(raw, now);
}

/**
 * Normalize user input to an invite code: strips surrounding whitespace and
 * keeps either a raw `MFPAIR1:` code or a `memoflow://pair?code=...` URI.
 * 把用户输入规范为邀请码；支持 `MFPAIR1:` 文本与 `memoflow://pair?code=...` URI。
 */
export function normalizePairingInviteInput(input: string): string {
  const trimmed = typeof input === 'string' ? input.trim() : '';
  return trimmed;
}

/** Parse and strictly validate a raw `MFPAIR1:` invite code. */
export function parsePairingInviteCode(
  code: string,
  options: ParsePairingInviteOptions = {},
): PairingInviteParseResult {
  try {
    return { ok: true, invite: parseCode(code, options.now ?? Date.now(), 'invite') };
  } catch (error) {
    if (error instanceof PairingInviteError) return { ok: false, error };
    return {
      ok: false,
      error: new PairingInviteError('invalid-format', 'invalid-json', 'Invite payload is invalid'),
    };
  }
}

/** Parse a `memoflow://pair?code=<MFPAIR1:...>` deep-link URI string. */
export function parsePairingInviteUri(
  uri: string,
  options: ParsePairingInviteOptions = {},
): PairingInviteParseResult {
  if (typeof uri !== 'string' || !uri.startsWith(PAIRING_DEEP_LINK_PREFIX)) {
    return {
      ok: false,
      error: new PairingInviteError(
        'invalid-format',
        'invalid-deep-link',
        `Pairing link must start with ${PAIRING_DEEP_LINK_PREFIX}`,
      ),
    };
  }
  const encoded = uri.slice(PAIRING_DEEP_LINK_PREFIX.length);
  if (encoded.length === 0 || encoded.includes('&') || encoded.includes('#')) {
    return {
      ok: false,
      error: new PairingInviteError(
        'invalid-format',
        'invalid-deep-link',
        'Pairing link has no invite code',
      ),
    };
  }
  let code: string;
  try {
    code = decodeURIComponent(encoded);
  } catch {
    return {
      ok: false,
      error: new PairingInviteError(
        'invalid-format',
        'invalid-deep-link',
        'Pairing link is invalid',
      ),
    };
  }
  if (!code.startsWith(PAIRING_INVITE_PREFIX)) {
    return {
      ok: false,
      error: new PairingInviteError(
        'invalid-format',
        'invalid-deep-link-code',
        `Pairing link code must start with ${PAIRING_INVITE_PREFIX}`,
      ),
    };
  }
  try {
    code = parseMobilePairingQrUri(uri);
  } catch {
    return {
      ok: false,
      error: new PairingInviteError(
        'invalid-format',
        'invalid-deep-link',
        'Pairing link is invalid',
      ),
    };
  }
  return parsePairingInviteCode(code, options);
}

/**
 * Parse either a raw invite code or a pairing deep link. Surrounding
 * whitespace is ignored; anything else is validated strictly.
 * 解析邀请码或配对深链；除首尾空白外不放松任何校验。
 */
export function parsePairingInvite(
  input: string,
  options: ParsePairingInviteOptions = {},
): PairingInviteParseResult {
  const normalized = normalizePairingInviteInput(input);
  if (normalized.startsWith(PAIRING_DEEP_LINK_PREFIX)) {
    return parsePairingInviteUri(normalized, options);
  }
  return parsePairingInviteCode(normalized, options);
}

/** View-friendly failure bucket shared by the guide page; derived from the strict error. */
export type PairingInviteFailureView =
  | { readonly kind: 'format'; readonly field?: string }
  | { readonly kind: 'expired' }
  | { readonly kind: 'missing-fields'; readonly field?: string };

/** Compress a strict error into the three page-facing failure classes. */
export function presentPairingInviteFailure(error: PairingInviteError): PairingInviteFailureView {
  if (error.code === 'expired') return { kind: 'expired' };
  if (error.code === 'missing-fields' || error.code === 'invalid-base-url') {
    if (error.code === 'invalid-base-url') {
      return error.field ? { kind: 'format', field: error.field } : { kind: 'format' };
    }
    return error.field
      ? { kind: 'missing-fields', field: error.field }
      : { kind: 'missing-fields' };
  }
  return error.field ? { kind: 'format', field: error.field } : { kind: 'format' };
}

/**
 * Host implementation of the guide page's pairing parser port: strict parse
 * of a pasted `MFPAIR1:` code or `memoflow://pair?code=...` URI into
 * `{ ok, invite }` or a classified failure. Never echoes the credential.
 */
export function createPairingInviteParser() {
  return {
    parse(raw: string, options: { readonly now?: number } = {}) {
      const result = parsePairingInvite(raw, options);
      if (result.ok) return { ok: true as const, invite: result.invite };
      return { ok: false as const, failure: presentPairingInviteFailure(result.error) };
    },
  };
}

/** Masked credential preview for diagnostics — never reveals the secret. */
export function maskPairingCredential(credential: string): string {
  if (credential.length <= 4) return '*'.repeat(credential.length);
  return `${credential.slice(0, 2)}${'*'.repeat(Math.max(4, credential.length - 4))}${credential.slice(-2)}`;
}
