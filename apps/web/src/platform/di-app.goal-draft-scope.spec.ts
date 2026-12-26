import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  GoalDraftCheckpointContent,
  GoalDraftCheckpointSnapshot,
} from '@memoflow/goal-contracts';
import type { WebRuntime } from './mobile/runtime';
import {
  GUEST_PROFILE_STORAGE_KEY,
  loadOrCreateGuestProfile,
  type GuestProfile,
} from './mobile/guest-profile';
import { GoalDraftScopeChangedError, resolveGoalDraftScope } from './mobile/goal-draft-scope';

const mocks = vi.hoisted(() => {
  let activeIdentityId: string | null = null;
  let activeRuntime: WebRuntime = {
    mode: 'web',
    profile: undefined,
    apiBaseUrl: '/api/v1',
    authBaseUrl: 'https://web.example.com',
    withCredentials: true,
    getToken: () => null,
    persistToken: async () => undefined,
    selection: { kind: 'official', baseUrl: 'https://web.example.com' },
    serverInfo: null,
    configureServer: async () => undefined,
  };
  let activeOfflineScope: string | null = null;
  let hasOfflineRuntime = false;
  let rawWriteImpl: (
    scope: string,
    expectedVersion: number,
    content: GoalDraftCheckpointContent | null,
  ) => Promise<GoalDraftCheckpointSnapshot> = async (scope, expectedVersion, content) => ({
    scope,
    version: expectedVersion + 1,
    content,
  });
  let rawLoadImpl: (scope: string) => Promise<GoalDraftCheckpointSnapshot> = async (scope) => ({
    scope,
    version: 0,
    content: null,
  });

  return {
    getIdentityId: () => activeIdentityId,
    setIdentityId: (id: string | null) => {
      activeIdentityId = id;
    },
    getRuntime: () => activeRuntime,
    setRuntime: (runtime: WebRuntime) => {
      activeRuntime = runtime;
    },
    getOfflineRuntime: () =>
      hasOfflineRuntime ? { getGoalDraftScope: () => activeOfflineScope } : null,
    setOfflineRuntime: (present: boolean, scope: string | null = null) => {
      hasOfflineRuntime = present;
      activeOfflineScope = scope;
    },
    setRawWriteImpl: (fn: typeof rawWriteImpl) => {
      rawWriteImpl = fn;
    },
    setRawLoadImpl: (fn: typeof rawLoadImpl) => {
      rawLoadImpl = fn;
    },
    getRawWriteImpl: () => rawWriteImpl,
    getRawLoadImpl: () => rawLoadImpl,
  };
});

vi.mock('./mobile/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mobile/runtime')>();
  return {
    ...actual,
    getWebRuntime: () => mocks.getRuntime(),
    isGuestRuntime: (runtime: WebRuntime = mocks.getRuntime()) =>
      runtime.mode === 'bundled' && runtime.selection.kind === 'guest',
  };
});

vi.mock('./mobile/offline/runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./mobile/offline/runtime')>();
  return {
    ...actual,
    getMobileTaskOfflineRuntime: () => mocks.getOfflineRuntime(),
  };
});

vi.mock('@memoflow/app-vue/web-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@memoflow/app-vue/web-core')>();
  return {
    ...actual,
    useAuthenticationStore: () => ({
      get getIdentityId() {
        return mocks.getIdentityId();
      },
      isAuthenticated: mocks.getIdentityId() !== null,
      currentIdentity: mocks.getIdentityId() ? { id: mocks.getIdentityId()! } : null,
    }),
    createGoalDraftCheckpointStore: (scope: () => string | null) => ({
      scope,
      load: (expectedScope: string) => mocks.getRawLoadImpl()(expectedScope),
      write: (
        expectedScope: string,
        expectedVersion: number,
        content: GoalDraftCheckpointContent | null,
      ) => mocks.getRawWriteImpl()(expectedScope, expectedVersion, content),
    }),
  };
});

import { createScopedGoalDraftCheckpointStore, resolveCurrentGoalDraftScope } from './di-app';

function createMemoryStorage(): Storage {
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

function makeRuntime(overrides: Partial<WebRuntime> = {}): WebRuntime {
  return {
    mode: 'bundled',
    profile: 'default',
    apiBaseUrl: 'https://alpha.example.com/api/v1',
    authBaseUrl: 'https://alpha.example.com',
    withCredentials: false,
    getToken: () => null,
    persistToken: async () => undefined,
    selection: { kind: 'selfHosted', baseUrl: 'https://alpha.example.com' },
    serverInfo: null,
    configureServer: async () => undefined,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('di-app goal draft scope wiring (#1689 F3)', () => {
  let storage: Storage;

  beforeEach(() => {
    storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
    mocks.setIdentityId(null);
    mocks.setOfflineRuntime(false, null);
    mocks.setRuntime(
      makeRuntime({
        mode: 'web',
        profile: undefined,
        apiBaseUrl: '/api/v1',
        authBaseUrl: 'https://web.example.com',
        withCredentials: true,
        selection: { kind: 'official', baseUrl: 'https://web.example.com' },
      }),
    );
    mocks.setRawLoadImpl(async (scope) => ({ scope, version: 0, content: null }));
    mocks.setRawWriteImpl(async (scope, expectedVersion, content) => ({
      scope,
      version: expectedVersion + 1,
      content,
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the existing web browser scope and ignores mobile offline runtime', () => {
    mocks.setIdentityId('IdentityId_user-web-1');
    mocks.setOfflineRuntime(true, 'mobile:cloud:https%3A%2F%2Fignored.example:default:other');

    expect(resolveCurrentGoalDraftScope()).toBe('web:IdentityId_user-web-1');

    mocks.setIdentityId(null);
    expect(resolveCurrentGoalDraftScope()).toBeNull();
  });

  it('reuses the opened offline database scope when available in bundled mobile mode', () => {
    const dbScope = resolveGoalDraftScope({
      mode: 'mobile',
      serverBaseUrl: 'https://alpha.example.com',
      profile: 'work',
      identityId: 'cloud-user-1',
      guest: false,
    });
    mocks.setRuntime(
      makeRuntime({
        mode: 'bundled',
        profile: 'default',
        authBaseUrl: 'https://different.example.com',
        selection: { kind: 'selfHosted', baseUrl: 'https://different.example.com' },
      }),
    );
    mocks.setIdentityId('cloud-user-1');
    mocks.setOfflineRuntime(true, dbScope);

    expect(resolveCurrentGoalDraftScope()).toBe(dbScope);
  });

  it('returns null without falling back when an opened offline runtime reports invalidated scope', () => {
    mocks.setRuntime(makeRuntime({ mode: 'bundled' }));
    mocks.setIdentityId('account-b');
    mocks.setOfflineRuntime(true, null);

    expect(resolveCurrentGoalDraftScope()).toBeNull();
  });

  it('restores the same guest scope across restarts from persisted guest profile', () => {
    const firstBootGuest: GuestProfile = loadOrCreateGuestProfile(storage);
    mocks.setRuntime(
      makeRuntime({
        mode: 'bundled',
        selection: { kind: 'guest', baseUrl: null },
        authBaseUrl: 'https://memoflow.bakersean.top',
      }),
    );
    mocks.setOfflineRuntime(false, null);

    const firstScope = resolveCurrentGoalDraftScope();
    expect(firstScope).toBe(
      resolveGoalDraftScope({
        mode: 'mobile',
        guest: true,
        serverBaseUrl: null,
        profile: firstBootGuest.profile,
        identityId: firstBootGuest.identityId,
      }),
    );

    // Simulate process restart with the same persisted storage.
    const raw = storage.getItem(GUEST_PROFILE_STORAGE_KEY);
    expect(raw).not.toBeNull();
    mocks.setOfflineRuntime(true, firstScope);
    expect(resolveCurrentGoalDraftScope()).toBe(firstScope);

    // Missing guest profile never falls back to cloud or empty identity.
    storage.clear();
    mocks.setOfflineRuntime(false, null);
    expect(resolveCurrentGoalDraftScope()).toBeNull();
  });

  it('isolates guest drafts from cloud drafts even with identical identity and profile', () => {
    const sharedIdentity = 'local-guest:same-id';
    const sharedProfile = 'guest-abcd1234';
    storage.setItem(
      GUEST_PROFILE_STORAGE_KEY,
      JSON.stringify({
        identityId: sharedIdentity,
        profile: sharedProfile,
        createdAt: '2026-12-26T00:00:00.000Z',
      }),
    );

    mocks.setRuntime(
      makeRuntime({
        mode: 'bundled',
        profile: sharedProfile,
        selection: { kind: 'guest', baseUrl: null },
      }),
    );
    const guestScope = resolveCurrentGoalDraftScope();

    mocks.setRuntime(
      makeRuntime({
        mode: 'bundled',
        profile: sharedProfile,
        authBaseUrl: 'https://alpha.example.com',
        selection: { kind: 'selfHosted', baseUrl: 'https://alpha.example.com' },
      }),
    );
    mocks.setIdentityId(sharedIdentity);
    const cloudScope = resolveCurrentGoalDraftScope();

    expect(guestScope).not.toBeNull();
    expect(cloudScope).not.toBeNull();
    expect(guestScope).not.toBe(cloudScope);
  });

  it('isolates the same account ID across different servers', () => {
    mocks.setIdentityId('user-42');
    mocks.setRuntime(
      makeRuntime({
        mode: 'bundled',
        profile: 'default',
        authBaseUrl: 'https://alpha.example.com',
        selection: { kind: 'selfHosted', baseUrl: 'https://alpha.example.com' },
      }),
    );
    const alphaScope = resolveCurrentGoalDraftScope();

    mocks.setRuntime(
      makeRuntime({
        mode: 'bundled',
        profile: 'default',
        authBaseUrl: 'https://beta.example.com',
        selection: { kind: 'selfHosted', baseUrl: 'https://beta.example.com' },
      }),
    );
    const betaScope = resolveCurrentGoalDraftScope();

    expect(alphaScope).not.toBeNull();
    expect(betaScope).not.toBeNull();
    expect(alphaScope).not.toBe(betaScope);
  });

  it('isolates different profiles for the same server and account ID', () => {
    mocks.setIdentityId('user-42');
    mocks.setRuntime(
      makeRuntime({
        mode: 'bundled',
        profile: 'default',
        authBaseUrl: 'https://alpha.example.com',
        selection: { kind: 'selfHosted', baseUrl: 'https://alpha.example.com' },
      }),
    );
    const defaultProfileScope = resolveCurrentGoalDraftScope();

    mocks.setRuntime(
      makeRuntime({
        mode: 'bundled',
        profile: 'Work Space',
        authBaseUrl: 'https://alpha.example.com',
        selection: { kind: 'selfHosted', baseUrl: 'https://alpha.example.com' },
      }),
    );
    const workProfileScope = resolveCurrentGoalDraftScope();

    expect(defaultProfileScope).not.toBeNull();
    expect(workProfileScope).not.toBeNull();
    expect(defaultProfileScope).not.toBe(workProfileScope);
  });

  it('rejects stale and in-flight late writes after switching accounts', async () => {
    mocks.setRuntime(makeRuntime({ mode: 'bundled', profile: 'default' }));
    mocks.setIdentityId('account-a');
    const store = createScopedGoalDraftCheckpointStore();

    const scopeA = store.scope();
    expect(scopeA).not.toBeNull();

    const writeGate = deferred<GoalDraftCheckpointSnapshot>();
    const rawWrite = vi.fn(() => writeGate.promise);
    mocks.setRawWriteImpl(rawWrite);

    // Start an in-flight write for account A.
    const inFlight = store.write(scopeA!, 0, null);
    expect(rawWrite).toHaveBeenCalledTimes(1);

    // Switch to account B before the write resolves.
    mocks.setIdentityId('account-b');
    const scopeB = store.scope();
    expect(scopeB).not.toBe(scopeA);

    writeGate.resolve({ scope: scopeA!, version: 1, content: null });
    await expect(inFlight).rejects.toBeInstanceOf(GoalDraftScopeChangedError);

    // Subsequent write using A's stale scope is rejected before hitting storage.
    rawWrite.mockClear();
    await expect(store.write(scopeA!, 1, null)).rejects.toMatchObject({
      name: 'GoalDraftScopeChangedError',
      message: 'Draft identity changed',
      expectedScope: scopeA,
      currentScope: scopeB,
    });
    expect(rawWrite).not.toHaveBeenCalled();

    // Writes using B's current scope succeed.
    rawWrite.mockImplementationOnce(async () => ({
      scope: scopeB!,
      version: 1,
      content: null,
    }));
    await expect(store.write(scopeB!, 0, null)).resolves.toEqual({
      scope: scopeB!,
      version: 1,
      content: null,
    });
  });
});
