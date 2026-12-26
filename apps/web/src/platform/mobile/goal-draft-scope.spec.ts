import { describe, expect, it, vi } from 'vitest';
import {
  GoalDraftScopeChangedError,
  assertGoalDraftScope,
  createGoalDraftScopeGuard,
  resolveGoalDraftScope,
} from './goal-draft-scope';
import { loadOrCreateGuestProfile } from './guest-profile';
import { mobileDatabaseFilename } from './offline/db-filename';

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

describe('goal-draft-scope', () => {
  it('keeps the existing web browser scope format', () => {
    expect(resolveGoalDraftScope({ mode: 'web', identityId: 'IdentityId_user-1' })).toBe(
      'web:IdentityId_user-1',
    );
    expect(resolveGoalDraftScope({ mode: 'web', identityId: '  ' })).toBeNull();
    expect(resolveGoalDraftScope({ mode: 'web', identityId: null })).toBeNull();
  });

  it('produces a stable guest scope across restarts', () => {
    const storage = fakeStorage();
    const firstProfile = loadOrCreateGuestProfile(storage);
    const secondProfile = loadOrCreateGuestProfile(storage);

    const firstScope = resolveGoalDraftScope({
      mode: 'mobile',
      guest: true,
      serverBaseUrl: null,
      profile: firstProfile.profile,
      identityId: firstProfile.identityId,
    });
    const restartedScope = resolveGoalDraftScope({
      mode: 'mobile',
      guest: true,
      serverBaseUrl: 'https://ignored.example.com',
      profile: secondProfile.profile,
      identityId: secondProfile.identityId,
    });

    expect(firstScope).not.toBeNull();
    expect(restartedScope).toBe(firstScope);
  });

  it('isolates guest drafts from cloud drafts even if identity strings match', async () => {
    const sharedIdentity = 'local-guest:same-id';
    const guestScope = resolveGoalDraftScope({
      mode: 'mobile',
      guest: true,
      serverBaseUrl: null,
      profile: 'guest-abcd1234',
      identityId: sharedIdentity,
    });
    const cloudScope = resolveGoalDraftScope({
      mode: 'mobile',
      guest: false,
      serverBaseUrl: 'https://memoflow.bakersean.top',
      profile: 'guest-abcd1234',
      identityId: sharedIdentity,
    });

    expect(guestScope).not.toBeNull();
    expect(cloudScope).not.toBeNull();
    expect(guestScope).not.toBe(cloudScope);

    const guestDb = await mobileDatabaseFilename({
      guest: true,
      serverBaseUrl: null,
      profile: 'guest-abcd1234',
      identityId: sharedIdentity,
    });
    const cloudDb = await mobileDatabaseFilename({
      guest: false,
      serverBaseUrl: 'https://memoflow.bakersean.top',
      profile: 'guest-abcd1234',
      identityId: sharedIdentity,
    });
    expect(guestDb).not.toBe(cloudDb);
  });

  it('isolates the same account ID across different servers and normalizes origin casing/slashes', () => {
    const serverA = resolveGoalDraftScope({
      mode: 'mobile',
      serverBaseUrl: 'https://alpha.example.com/',
      profile: 'default',
      identityId: 'user-42',
    });
    const serverANormalized = resolveGoalDraftScope({
      mode: 'mobile',
      serverBaseUrl: 'HTTPS://ALPHA.EXAMPLE.COM/api/v1',
      profile: 'default',
      identityId: 'user-42',
    });
    const serverB = resolveGoalDraftScope({
      mode: 'mobile',
      serverBaseUrl: 'https://beta.example.com',
      profile: 'default',
      identityId: 'user-42',
    });

    expect(serverA).toBe(serverANormalized);
    expect(serverA).not.toBe(serverB);
  });

  it('isolates different profiles for the same server and account ID', () => {
    const defaultProfile = resolveGoalDraftScope({
      mode: 'mobile',
      serverBaseUrl: 'https://memoflow.bakersean.top',
      identityId: 'user-42',
    });
    const workProfile = resolveGoalDraftScope({
      mode: 'mobile',
      serverBaseUrl: 'https://memoflow.bakersean.top',
      profile: 'Work Space',
      identityId: 'user-42',
    });
    const normalizedWorkProfile = resolveGoalDraftScope({
      mode: 'mobile',
      serverBaseUrl: 'https://memoflow.bakersean.top',
      profile: 'work-space',
      identityId: 'user-42',
    });

    expect(defaultProfile).not.toBe(workProfile);
    expect(workProfile).toBe(normalizedWorkProfile);
  });

  it('returns null when mobile identity is missing', () => {
    expect(
      resolveGoalDraftScope({
        mode: 'mobile',
        guest: true,
        serverBaseUrl: null,
        profile: 'guest-1234abcd',
        identityId: '',
      }),
    ).toBeNull();
    expect(
      resolveGoalDraftScope({
        mode: 'mobile',
        serverBaseUrl: 'https://memoflow.bakersean.top',
        identityId: undefined,
      }),
    ).toBeNull();
  });

  it('rejects stale and in-flight late writes after switching accounts', async () => {
    let activeScope: string | null = resolveGoalDraftScope({
      mode: 'mobile',
      serverBaseUrl: 'https://memoflow.bakersean.top',
      identityId: 'account-a',
    });
    const guard = createGoalDraftScopeGuard(() => activeScope);
    const captured = guard.capture();
    expect(captured).toBe(activeScope);
    expect(guard.isCurrent(captured!)).toBe(true);
    expect(assertGoalDraftScope(captured!, activeScope)).toBe(captured);

    const lateWrite = vi.fn(async () => {
      activeScope = resolveGoalDraftScope({
        mode: 'mobile',
        serverBaseUrl: 'https://memoflow.bakersean.top',
        identityId: 'account-b',
      });
      return 'saved';
    });

    await expect(guard.run(captured!, lateWrite)).rejects.toBeInstanceOf(
      GoalDraftScopeChangedError,
    );
    expect(lateWrite).toHaveBeenCalledTimes(1);
    expect(guard.isCurrent(captured!)).toBe(false);

    const afterSwitchWrite = vi.fn(async () => 'should-not-run');
    await expect(guard.run(captured!, afterSwitchWrite)).rejects.toMatchObject({
      name: 'GoalDraftScopeChangedError',
      message: 'Draft identity changed',
      expectedScope: captured,
      currentScope: activeScope,
    });
    expect(afterSwitchWrite).not.toHaveBeenCalled();

    expect(() => assertGoalDraftScope('', activeScope)).toThrow(GoalDraftScopeChangedError);
  });
});
