/**
 * Bundled mobile guest profile (#1690 E2-a).
 *
 * A guest identity is created once per device, kept in WebView storage and
 * reused across restarts so local data stays addressable without any cloud
 * account. The identity is explicitly local (`local-guest:`) and the profile
 * name is distinct from the default/cloud profile, so guest data never reuses
 * an empty identity, the default cloud database or another account's database.
 */
import {
  guestServerSelection,
  type ServerSelection,
  writeServerSelection,
} from './server-selection';

export const GUEST_PROFILE_STORAGE_KEY = 'memoflow.mobile.guest-profile';
export const GUEST_LOGIN_ORIGIN_STORAGE_KEY = 'memoflow.mobile.guest-login-origin';
export const GUEST_IDENTITY_PREFIX = 'local-guest:';

export interface GuestProfile {
  readonly identityId: string;
  readonly profile: string;
  readonly createdAt: string;
}

export interface GuestLoginOrigin {
  readonly source: 'guest';
  readonly guestIdentityId: string;
  readonly guestProfile: string;
  readonly recordedAt: string;
}

function storageOrUndefined(storage?: Storage): Storage | undefined {
  if (storage) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

function randomUuid(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  const fallback = `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}-${Math.random().toString(16).slice(2)}`;
  return fallback.padEnd(32, '0').slice(0, 32);
}

export function createGuestProfile(
  now: () => Date = () => new Date(),
  uuid: () => string = randomUuid,
): GuestProfile {
  const raw = uuid();
  return {
    identityId: `${GUEST_IDENTITY_PREFIX}${raw}`,
    profile: `guest-${raw
      .replace(/[^a-zA-Z0-9]/g, '')
      .slice(0, 8)
      .toLowerCase()}`,
    createdAt: now().toISOString(),
  };
}

export function isValidGuestProfile(value: unknown): value is GuestProfile {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<GuestProfile>;
  return (
    typeof candidate.identityId === 'string' &&
    candidate.identityId.startsWith(GUEST_IDENTITY_PREFIX) &&
    candidate.identityId.length > GUEST_IDENTITY_PREFIX.length &&
    typeof candidate.profile === 'string' &&
    candidate.profile.startsWith('guest-') &&
    candidate.profile.length > 'guest-'.length &&
    typeof candidate.createdAt === 'string' &&
    candidate.createdAt.length > 0
  );
}

export function readGuestProfile(storage?: Storage): GuestProfile | null {
  const store = storageOrUndefined(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(GUEST_PROFILE_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isValidGuestProfile(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeGuestProfile(profile: GuestProfile, storage?: Storage): void {
  const store = storageOrUndefined(storage);
  if (!store) return;
  try {
    store.setItem(GUEST_PROFILE_STORAGE_KEY, JSON.stringify(profile));
  } catch {
    // Best-effort local preference persistence.
  }
}

export function loadOrCreateGuestProfile(storage?: Storage): GuestProfile {
  const existing = readGuestProfile(storage);
  if (existing) return existing;
  const created = createGuestProfile();
  writeGuestProfile(created, storage);
  return created;
}

/** Persist the real guest selection and return the stable device guest profile. */
export function enterGuestMode(storage?: Storage): {
  profile: GuestProfile;
  selection: ServerSelection;
} {
  const profile = loadOrCreateGuestProfile(storage);
  const selection = guestServerSelection();
  writeServerSelection(selection, storage);
  return { profile, selection };
}

/** Record that the login flow was entered from a guest profile (for E2-b). */
export function recordGuestLoginOrigin(storage?: Storage): GuestLoginOrigin | null {
  const profile = readGuestProfile(storage);
  if (!profile) return null;
  const origin: GuestLoginOrigin = {
    source: 'guest',
    guestIdentityId: profile.identityId,
    guestProfile: profile.profile,
    recordedAt: new Date().toISOString(),
  };
  const store = storageOrUndefined(storage);
  if (!store) return origin;
  try {
    store.setItem(GUEST_LOGIN_ORIGIN_STORAGE_KEY, JSON.stringify(origin));
  } catch {
    // Best-effort pointer persistence.
  }
  return origin;
}

export function readGuestLoginOrigin(storage?: Storage): GuestLoginOrigin | null {
  const store = storageOrUndefined(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(GUEST_LOGIN_ORIGIN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<GuestLoginOrigin>;
    if (
      parsed.source !== 'guest' ||
      typeof parsed.guestIdentityId !== 'string' ||
      !parsed.guestIdentityId.startsWith(GUEST_IDENTITY_PREFIX) ||
      typeof parsed.guestProfile !== 'string' ||
      !parsed.guestProfile.startsWith('guest-') ||
      typeof parsed.recordedAt !== 'string' ||
      !parsed.recordedAt
    ) {
      return null;
    }
    return parsed as GuestLoginOrigin;
  } catch {
    return null;
  }
}

/** Restore the original guest selection (login cancelled or failed). */
export function returnToGuestMode(storage?: Storage): GuestProfile {
  const profile = readGuestProfile(storage) ?? loadOrCreateGuestProfile(storage);
  writeServerSelection(guestServerSelection(), storage);
  return profile;
}

export function clearGuestLoginOrigin(storage?: Storage): void {
  const store = storageOrUndefined(storage);
  if (!store) return;
  try {
    store.removeItem(GUEST_LOGIN_ORIGIN_STORAGE_KEY);
  } catch {
    // Best-effort.
  }
}
