// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
/**
 * Deterministic trace redaction for offline differential comparison.
 *
 * The function is pure: the same NDJSON input always yields byte-identical output,
 * and redacting an already redacted trace is a no-op. It never classifies events or
 * diffs them; it only removes accidental facts (opaque ids, clocks, absolute paths,
 * credentials, account/machine identity) while preserving line order, keys, event
 * kinds and thread/turn/item ownership.
 */

interface RedactionState {
  sequence: number;
  identifiers: Map<string, string>;
}

const IDENTIFIER_KEY = /(?:^id$|Id$|ID$|_id$)/;
const TIME_KEY = /(?:(?:At|AtMs|_at)$|^(?:durationMs|timestamp|ts)$)/;
const CREDENTIAL_KEYS = new Set([
  'accessToken',
  'access_token',
  'refreshToken',
  'refresh_token',
  'idToken',
  'id_token',
  'apiKey',
  'api_key',
  'clientSecret',
  'client_secret',
  'password',
  'secret',
  'token',
  'authorization',
  'cookie',
  'set-cookie',
]);
const IDENTITY_KEYS = new Set([
  'sessionId',
  'session_id',
  'accountId',
  'account_id',
  'installationId',
  'installation_id',
  'processId',
  'userAgent',
  'email',
  'username',
  'hostname',
  'machineId',
  'machineName',
  'accountFingerprint',
  'fingerprint',
  'serverName',
  'displayName',
]);
const PATH_KEYS = new Set([
  'cwd',
  'path',
  'home',
  'homePath',
  'homeDir',
  'codexHome',
  'configDir',
  'executablePath',
  'executable',
  'workspaceRoot',
  'rootDir',
  'sessionPath',
  'grantRoot',
  'runtimeWorkspaceRoots',
  'writableRoots',
  'instructionSources',
]);
const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\|~[\\/])/;
const CREDENTIAL_TEXT =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,})/gi;
const EMAIL_TEXT = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const OPAQUE_ID_TEXT =
  /\b(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|msg_[0-9a-f]{16,}|exec-[0-9a-f-]{16,})\b/gi;
const ABSOLUTE_PATH_TEXT =
  /(?<![\w:/])(?:[A-Za-z]:\\[^\s"'`,;)]*|~\/[^\s"'`,;)]*|\/(?:home|Users|root|tmp|var|mnt|private|opt|srv|workspace|etc|usr|proc|dev|run|nix)(?:\/[^\s"'`,;)]*)?)/g;

function normalizedIdentifier(value: string, state: RedactionState): string {
  const known = state.identifiers.get(value);
  if (known !== undefined) return known;
  state.sequence += 1;
  const normalized = `<id:${state.sequence}>`;
  state.identifiers.set(value, normalized);
  return normalized;
}

function scrubText(text: string): string {
  return text
    .replace(CREDENTIAL_TEXT, '<redacted>')
    .replace(EMAIL_TEXT, '<redacted>')
    .replace(OPAQUE_ID_TEXT, '<id>')
    .replace(ABSOLUTE_PATH_TEXT, '<path>');
}

function sanitizeScalar(value: unknown, key: string, state: RedactionState): unknown {
  if (CREDENTIAL_KEYS.has(key) || IDENTITY_KEYS.has(key))
    return value === null ? null : '<redacted>';
  if (IDENTIFIER_KEY.test(key) && typeof value === 'string' && value.length > 0)
    return normalizedIdentifier(value, state);
  if (PATH_KEYS.has(key) && typeof value === 'string' && ABSOLUTE_PATH.test(value)) return '<path>';
  if (TIME_KEY.test(key) && (typeof value === 'number' || typeof value === 'string')) return 0;
  if (typeof value === 'string') return scrubText(value);
  return value;
}

function sanitizeValue(value: unknown, key: string | null, state: RedactionState): unknown {
  if (Array.isArray(value)) return value.map((entry) => sanitizeValue(entry, key, state));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([childKey, child]) => [
        childKey,
        sanitizeValue(child, childKey, state),
      ]),
    );
  }
  return key === null ? value : sanitizeScalar(value, key, state);
}

/** Redact an NDJSON trace without changing its line, key or event structure. */
export function sanitizeTrace(text: string): string {
  const state: RedactionState = { sequence: 0, identifiers: new Map() };
  return text
    .split('\n')
    .map((line) => {
      if (line.trim() === '') return line;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return scrubText(line);
      }
      return JSON.stringify(sanitizeValue(parsed, null, state));
    })
    .join('\n');
}
