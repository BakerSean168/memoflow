/**
 * Mobile local database filename isolation (#1688 M1-B).
 *
 * Naming rule:
 *   memoflow-<serverHash12>-<profileSlug>-<identityHash12>.sqlite
 *
 * - `serverHash12` = first 12 hex chars of SHA-256(normalized server origin)
 * - `profileSlug`  = lowercase `[a-z0-9_-]`, max 16 chars, fallback `default`
 * - `identityHash12` = first 12 hex chars of SHA-256(identity id), `anonymous`
 *   when no identity is present
 *
 * The hash inputs are separated by the readable profile segment, so switching
 * server or account never reuses another Profile's SQLite file while keeping
 * the filename filesystem-safe on Android and WebView WASQLite.
 */
import { sha256Hex } from '@memoflow/shared-primitives';
import { OFFICIAL_SERVER_URL } from '../server-selection';

export const MOBILE_DB_PREFIX = 'memoflow';

export function normalizeServerOrigin(serverBaseUrl: string | null | undefined): string {
  const raw = (serverBaseUrl ?? OFFICIAL_SERVER_URL).trim();
  try {
    return new URL(raw).origin.toLowerCase();
  } catch {
    return raw.replace(/\/+$/, '').toLowerCase();
  }
}

export function profileSlug(profile: string): string {
  const slug = profile
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 16);
  return slug || 'default';
}

export async function mobileDatabaseFilename(input: {
  serverBaseUrl: string | null | undefined;
  profile?: string;
  identityId: string | null | undefined;
}): Promise<string> {
  const serverHash = (await sha256Hex(normalizeServerOrigin(input.serverBaseUrl))).slice(0, 12);
  const identity = input.identityId?.trim();
  const identityHash = identity ? (await sha256Hex(identity)).slice(0, 12) : 'anonymous';
  const profile = profileSlug(input.profile ?? 'default');
  return `${MOBILE_DB_PREFIX}-${serverHash}-${profile}-${identityHash}.sqlite`;
}
