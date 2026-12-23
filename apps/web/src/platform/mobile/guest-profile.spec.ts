import { describe, expect, it } from 'vitest';
import {
  GUEST_IDENTITY_PREFIX,
  GUEST_LOGIN_ORIGIN_STORAGE_KEY,
  GUEST_PROFILE_STORAGE_KEY,
  clearGuestLoginOrigin,
  createGuestProfile,
  enterGuestMode,
  isValidGuestProfile,
  loadOrCreateGuestProfile,
  readGuestLoginOrigin,
  readGuestProfile,
  recordGuestLoginOrigin,
  returnToGuestMode,
  writeGuestProfile,
} from './guest-profile';
import { readServerSelection, writeServerSelection } from './server-selection';

function fakeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => void map.delete(key),
    setItem: (key, value) => void map.set(key, value),
  };
}

describe('guest profile', () => {
  it('creates an explicit local guest identity and separate profile', () => {
    const profile = createGuestProfile(
      () => new Date('2026-12-23T00:00:00.000Z'),
      () => '1234abcd-0000-4000-8000-000000000000',
    );
    expect(profile.identityId).toBe(`${GUEST_IDENTITY_PREFIX}1234abcd-0000-4000-8000-000000000000`);
    expect(profile.profile).toBe('guest-1234abcd');
    expect(profile.createdAt).toBe('2026-12-23T00:00:00.000Z');
    expect(isValidGuestProfile(profile)).toBe(true);
  });

  it('rejects empty, cloud or default identities', () => {
    expect(isValidGuestProfile(null)).toBe(false);
    expect(isValidGuestProfile({ profile: 'guest-abcd', createdAt: 'x' })).toBe(false);
    expect(
      isValidGuestProfile({
        identityId: 'IdentityId_a',
        profile: 'guest-abcd',
        createdAt: 'x',
      }),
    ).toBe(false);
    expect(
      isValidGuestProfile({
        identityId: 'local-guest:abc',
        profile: 'default',
        createdAt: 'x',
      }),
    ).toBe(false);
    expect(
      isValidGuestProfile({
        identityId: 'local-guest:abc',
        profile: 'guest-abcd',
        createdAt: '',
      }),
    ).toBe(false);
  });

  it('is stable across reloads and random across fresh devices', () => {
    const storage = fakeStorage();
    const first = loadOrCreateGuestProfile(storage);
    const second = loadOrCreateGuestProfile(storage);
    expect(second).toEqual(first);
    expect(readGuestProfile(storage)).toEqual(first);
    expect(loadOrCreateGuestProfile(fakeStorage()).identityId).not.toBe(first.identityId);
  });

  it('replaces corrupt stored guest state instead of reusing it', () => {
    const storage = fakeStorage();
    storage.setItem(
      GUEST_PROFILE_STORAGE_KEY,
      JSON.stringify({ identityId: '', profile: 'default' }),
    );
    expect(readGuestProfile(storage)).toBeNull();
    const profile = loadOrCreateGuestProfile(storage);
    expect(isValidGuestProfile(profile)).toBe(true);
    expect(readGuestProfile(storage)).toEqual(profile);
    writeGuestProfile(profile, storage);
    expect(readGuestProfile(storage)).toEqual(profile);
  });

  it('preserves the real guest selection and can restore it after login is abandoned', () => {
    const storage = fakeStorage();
    const { profile, selection } = enterGuestMode(storage);
    expect(selection).toEqual({ kind: 'guest', baseUrl: null });
    expect(readServerSelection(storage)).toEqual({ kind: 'guest', baseUrl: null });
    writeServerSelection({ kind: 'official', baseUrl: 'https://memoflow.bakersean.top' }, storage);
    expect(readServerSelection(storage).kind).toBe('official');
    const restored = returnToGuestMode(storage);
    expect(restored).toEqual(profile);
    expect(readServerSelection(storage)).toEqual({ kind: 'guest', baseUrl: null });
  });

  it('records and reads the guest login origin pointer for E2-b', () => {
    const storage = fakeStorage();
    const { profile } = enterGuestMode(storage);
    expect(readGuestLoginOrigin(storage)).toBeNull();
    const origin = recordGuestLoginOrigin(storage);
    expect(origin).toMatchObject({
      source: 'guest',
      guestIdentityId: profile.identityId,
      guestProfile: profile.profile,
    });
    expect(readGuestLoginOrigin(storage)).toEqual(origin);
    const raw = JSON.parse(storage.getItem(GUEST_LOGIN_ORIGIN_STORAGE_KEY) ?? '{}');
    expect(raw.source).toBe('guest');
    storage.setItem(GUEST_LOGIN_ORIGIN_STORAGE_KEY, JSON.stringify({ source: 'other' }));
    expect(readGuestLoginOrigin(storage)).toBeNull();
    recordGuestLoginOrigin(storage);
    clearGuestLoginOrigin(storage);
    expect(readGuestLoginOrigin(storage)).toBeNull();
  });
});
