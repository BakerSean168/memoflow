import { fail, ok } from '@memoflow/transport-contracts/result';
import { resolveStartupSession } from './startup-session';
import { startMobileGithub } from '../../auth/mobile-github';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoverServer, normalizeServerUrl } from './discovery';
import {
  OFFICIAL_SERVER_URL,
  clearServerSelection,
  defaultServerSelection,
  readServerSelection,
  writeServerSelection,
} from './server-selection';
import {
  createCapacitorSecureTokenStore,
  createMemoryTokenStore,
  createTokenStore,
  tokenKeyFor,
} from './token-store';
import { createAuthorizedEventSource } from './fetch-event-source';
import { mobileDatabaseFilename } from './offline/db-filename';
import { loadWebAuthCapabilities } from '../../auth/capabilities';
import {
  initWebRuntime,
  isGuestRuntime,
  resetWebRuntimeForTests,
  type WebRuntime,
} from './runtime';
import {
  enterGuestMode,
  loadOrCreateGuestProfile,
  readGuestLoginOrigin,
  readGuestProfile,
  recordGuestLoginOrigin,
  returnToGuestMode,
} from './guest-profile';

const offlineMocks = vi.hoisted(() => ({
  connect: vi.fn(async () => undefined),
  disconnect: vi.fn(async () => undefined),
  init: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
}));

const connectorMocks = vi.hoisted(() => ({
  instances: [] as Array<{ options: Record<string, unknown> }>,
}));

vi.mock('./offline/connector', () => ({
  MobilePowerSyncConnector: class {
    constructor(options: Record<string, unknown>) {
      connectorMocks.instances.push({ options });
    }
  },
}));

vi.mock('@powersync/capacitor', () => ({
  PowerSyncDatabase: class {
    init = offlineMocks.init;
    connect = offlineMocks.connect;
    disconnect = offlineMocks.disconnect;
    close = offlineMocks.close;
    async *watch() {
      yield { rows: { _array: [] } };
    }
    getAll = vi.fn(async () => []);
    getOptional = vi.fn(async () => null);
    get = vi.fn(async () => null);
    execute = vi.fn(async () => undefined);
    writeTransaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback({}));
  },
}));

vi.mock('@memoflow/powersync-schema', () => ({
  PowerSyncAppSchema: {},
  POWERSYNC_VERSION_GUARDED_TABLES: [],
}));

vi.mock('@memoflow/task/mobile', () => ({
  createTaskModule: vi.fn(() => ({
    api: {},
    start: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
  })),
  createTaskPowerSyncRepositories: vi.fn(() => ({
    taskPlanRepository: {},
    taskOccurrenceRepository: {},
    taskWriteTransactionRunner: {},
  })),
  createTaskRuntimeContribution: vi.fn(() => ({})),
  TaskWorkspaceQueryService: class {},
  TaskPlanController: class {},
  TaskOccurrenceController: class {},
  createTaskTransportHandlers: vi.fn(() => ({ plan: {}, occurrence: {} })),
}));

vi.mock('./offline/compose-goal', () => ({
  composeGoal: vi.fn(async () => ({
    api: { getKeyResultMeasurementContext: vi.fn() },
    client: {},
    dispose: vi.fn(),
    refreshDetail: vi.fn(async () => undefined),
  })),
}));

vi.mock('./offline/compose-task-goal', () => ({
  composeTaskGoal: vi.fn(() => ({
    setForeground: vi.fn(async () => undefined),
    drain: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
  })),
  retractTaskContribution: vi.fn(async () => undefined),
}));

vi.mock('./offline/compose-schedule', () => ({
  composeSchedule: vi.fn(async () => ({ client: {}, dispose: vi.fn() })),
}));

vi.mock('./offline/compose-notification', () => ({
  composeNotification: vi.fn(async () => ({ client: {}, dispose: vi.fn() })),
}));

vi.mock('./offline/compose-routine', () => ({
  composeRoutine: vi.fn(() => ({ client: {}, reconnect: vi.fn(), dispose: vi.fn() })),
}));

const SERVER_INFO = {
  apiBase: 'https://self.example.com',
  authBase: 'https://self.example.com/api/auth',
  powersync: { configured: false, url: null },
  github: { enabled: true },
  minClientVersion: '0.1.0',
};

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  clearServerSelection();
  resetWebRuntimeForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('loads capabilities from the selected server without WebView cookies', async () => {
  vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
  const runtime = await initWebRuntime();
  await runtime.configureServer(
    { kind: 'self-hosted', baseUrl: 'https://self.example.com' },
    SERVER_INFO,
  );
  const request = vi.fn().mockResolvedValue(Response.json({ providers: { github: true } }));
  vi.stubGlobal('fetch', request);
  expect(await loadWebAuthCapabilities()).toEqual({ github: true });
  expect(request).toHaveBeenCalledWith(
    'https://self.example.com/api/auth/capabilities',
    expect.objectContaining({ credentials: 'omit' }),
  );
});

it.each(['approved', 'denied', 'cancelled'])(
  'keeps device secrets out of the browser and only stores approved sessions (%s)',
  async (outcome) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const origin = 'https://self.example.com';
    const runtime = { authBaseUrl: origin, persistToken: vi.fn() } as unknown as WebRuntime;
    const browser = vi.fn();
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          user_code: 'ABCD1234',
          device_code: 'private',
          interval: 5,
          expires_in: 600,
          verification_uri_complete: origin + '/auth/device?user_code=ABCD1234',
        }),
      )
      .mockResolvedValueOnce(Response.json({ error: 'authorization_pending' }, { status: 400 }))
      .mockResolvedValueOnce(
        outcome === 'approved'
          ? Response.json({ access_token: 'session' })
          : Response.json({ error: 'access_denied' }, { status: 400 }),
      );
    vi.stubGlobal('fetch', request);
    const result = startMobileGithub(runtime, controller.signal, vi.fn(), browser);
    await vi.advanceTimersByTimeAsync(5000);
    expect(browser).toHaveBeenCalledWith(origin + '/auth/device?user_code=ABCD1234&client=mobile');
    expect(request).toHaveBeenLastCalledWith(
      origin + '/api/auth/device/token',
      expect.objectContaining({ credentials: 'omit', body: expect.stringContaining('private') }),
    );
    if (outcome === 'cancelled') controller.abort();
    await vi.advanceTimersByTimeAsync(5000);
    expect((await result).kind).toBe(
      outcome === 'approved' ? 'authenticated' : outcome === 'denied' ? 'failed' : 'cancelled',
    );
    if (outcome === 'approved') expect(runtime.persistToken).toHaveBeenCalledWith('session');
    else expect(runtime.persistToken).not.toHaveBeenCalled();
  },
);

describe('discovery', () => {
  it('normalizes a bare host to an https origin', () => {
    const result = normalizeServerUrl('memo.example.com');
    expect(result.ok && result.data).toBe('https://memo.example.com');
  });

  it('rejects http with an explicit https upgrade reason', () => {
    const result = normalizeServerUrl('http://memo.example.com');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('DISCOVERY_HTTP_REQUIRED');
      expect(result.error.message).toContain('https://memo.example.com');
    }
  });

  it('rejects an unparseable address with a precise message', () => {
    const result = normalizeServerUrl('::::');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('DISCOVERY_INVALID_URL');
  });

  it('resolves server-info from the Result envelope', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: SERVER_INFO }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const result = await discoverServer('self.example.com', { fetchImpl });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.baseUrl).toBe('https://self.example.com');
      expect(result.data.info.apiBase).toBe('https://self.example.com');
    }
  });

  it('surfaces the HTTP status on a non-2xx response', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('nope', { status: 503 }));
    const result = await discoverServer('self.example.com', { fetchImpl });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('DISCOVERY_HTTP_STATUS');
      expect(result.error.message).toContain('503');
    }
  });

  it('rejects a non-conforming server-info payload', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { apiBase: 'x' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const result = await discoverServer('self.example.com', { fetchImpl });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('DISCOVERY_BAD_RESPONSE');
  });
});

describe('server selection', () => {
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

  it('defaults to the official server', () => {
    expect(defaultServerSelection()).toEqual({ kind: 'official', baseUrl: OFFICIAL_SERVER_URL });
    expect(readServerSelection(fakeStorage())).toEqual({
      kind: 'official',
      baseUrl: OFFICIAL_SERVER_URL,
    });
  });

  it('round-trips a self-hosted selection and normalizes a guest entry', () => {
    const storage = fakeStorage();
    writeServerSelection({ kind: 'self-hosted', baseUrl: 'https://self.example.com' }, storage);
    expect(readServerSelection(storage)).toEqual({
      kind: 'self-hosted',
      baseUrl: 'https://self.example.com',
    });
    storage.setItem('memoflow.mobile.server-selection', JSON.stringify({ kind: 'guest' }));
    expect(readServerSelection(storage)).toEqual({ kind: 'guest', baseUrl: null });
  });
});

describe('guest local runtime', () => {
  it('boots without cloud credentials, preserves guest selection and reads no token', async () => {
    const get = vi.fn(async () => ({ value: undefined }));
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      Plugins: {
        SecureStoragePlugin: { get, set: vi.fn(), remove: vi.fn() },
      },
    });
    enterGuestMode();
    const runtime = await initWebRuntime();
    expect(isGuestRuntime(runtime)).toBe(true);
    expect(runtime.selection).toEqual({ kind: 'guest', baseUrl: null });
    expect(runtime.getToken()).toBeNull();
    expect(get).not.toHaveBeenCalled();
    expect(readServerSelection().kind).toBe('guest');
  });

  it('never makes an account request on guest startup', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    enterGuestMode();
    const runtime = await initWebRuntime();
    const getSession = vi.fn();
    await expect(resolveStartupSession(runtime, { getSession })).resolves.toBeNull();
    expect(getSession).not.toHaveBeenCalled();
  });

  it('keeps the same guest identity and database after a failed or cancelled login', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    const { profile } = enterGuestMode();
    recordGuestLoginOrigin();
    expect(readGuestLoginOrigin()).toMatchObject({
      guestIdentityId: profile.identityId,
      guestProfile: profile.profile,
    });
    const runtime = await initWebRuntime();
    await runtime.configureServer({ kind: 'official', baseUrl: OFFICIAL_SERVER_URL }, null);
    expect(readServerSelection().kind).toBe('official');
    const restored = returnToGuestMode();
    expect(restored).toEqual(profile);
    expect(readServerSelection()).toEqual({ kind: 'guest', baseUrl: null });
    const rebooted = await initWebRuntime();
    expect(isGuestRuntime(rebooted)).toBe(true);
    expect(loadOrCreateGuestProfile()).toEqual(profile);
    expect(readGuestProfile()).toEqual(profile);
  });

  it('uses a separate database file for guest and cloud identities', async () => {
    const guest = loadOrCreateGuestProfile();
    const cloud = await mobileDatabaseFilename({
      serverBaseUrl: OFFICIAL_SERVER_URL,
      profile: 'default',
      identityId: 'IdentityId_cloud',
    });
    const guestDb = await mobileDatabaseFilename({
      serverBaseUrl: OFFICIAL_SERVER_URL,
      profile: guest.profile,
      identityId: guest.identityId,
      guest: true,
    });
    expect(guestDb).toMatch(/^memoflow-[0-9a-f]{12}-guest-[0-9a-f]+-[0-9a-f]{12}\.sqlite$/);
    expect(guestDb).not.toBe(cloud);
    await expect(
      mobileDatabaseFilename({
        serverBaseUrl: OFFICIAL_SERVER_URL,
        profile: guest.profile,
        identityId: '',
        guest: true,
      }),
    ).rejects.toThrow('Guest local identity is required');
  });

  it('opens the local guest database without connecting PowerSync', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    offlineMocks.connect.mockClear();
    offlineMocks.disconnect.mockClear();
    const { profile } = enterGuestMode();
    const runtime = await initWebRuntime();
    const { initMobileTaskOffline, shutdownMobileTaskOffline } = await import('./offline/runtime');
    const options = { runtime, profile: profile.profile, getIdentityId: () => profile.identityId };
    const [offline, concurrent] = await Promise.all([
      initMobileTaskOffline(options),
      initMobileTaskOffline(options),
    ]);
    expect(concurrent).toBe(offline);
    expect(offline).not.toBeNull();
    expect(offline?.dbFilename).toContain('-guest-');
    expect(offline?.isConnected()).toBe(false);
    offline?.requestSync('guest');
    await Promise.resolve();
    expect(offlineMocks.connect).not.toHaveBeenCalled();
    expect(offlineMocks.disconnect).not.toHaveBeenCalled();
    const next = await initMobileTaskOffline({
      ...options,
      getIdentityId: () => 'local-guest:other',
    });
    expect(next?.dbFilename).not.toBe(offline?.dbFilename);
    expect(offline?.getGoalDraftScope()).toBeNull();
    await shutdownMobileTaskOffline();
  }, 20_000);

  it('releases E3-b notification state and the notification module with the runtime', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    const { profile } = enterGuestMode();
    const runtime = await initWebRuntime();
    const { getMobileNotificationHost, setMobileNotificationHost } =
      await import('./notifications/delivery');
    const { createMobileNotificationPresentation } = await import('./notifications/presentation');
    const { createNotificationPermissionController } = await import('./notifications/permission');
    const { composeNotification } = await import('./offline/compose-notification');
    const { initMobileTaskOffline, shutdownMobileTaskOffline } = await import('./offline/runtime');

    const presentation = createMobileNotificationPresentation({
      permissionController: createNotificationPermissionController({
        bridge: {
          checkPermission: async () => 'granted',
          requestPermission: async () => 'granted',
          openSettings: async () => true,
          subscribe: () => () => undefined,
          show: async () => undefined,
        } as never,
      }),
      getIdentityId: () => profile.identityId,
    });
    setMobileNotificationHost({
      presentation,
      permissionController: presentation.permissionController,
      bridge: undefined,
    });

    const offline = await initMobileTaskOffline({
      runtime,
      profile: profile.profile,
      getIdentityId: () => profile.identityId,
    });
    expect(offline).not.toBeNull();
    expect(getMobileNotificationHost()?.presentation).toBe(presentation);

    const outcome = presentation.showInApp({
      dedupKey: 'identity:identity-a:notif-1:delivery-1',
      identityId: profile.identityId,
      notificationId: 'notif-1',
      title: 'Reminder',
      body: 'Time to review',
    });
    expect(outcome).toBe('presented');
    expect(presentation.port.getBanner().current).not.toBeNull();

    const notifications = await vi.mocked(composeNotification).mock.results.at(-1)?.value;
    await shutdownMobileTaskOffline();

    // E3-b notification state (banner/queues/timers) is released with the runtime.
    expect(presentation.port.getBanner().current).toBeNull();
    expect(notifications?.dispose).toHaveBeenCalled();
    setMobileNotificationHost(null);
  }, 20_000);

  it('forwards PowerSync session-invalid events only for the active identity and releases listeners on shutdown', async () => {
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
    const runtime = await initWebRuntime();
    expect(runtime.mode).toBe('bundled');
    expect(runtime.selection.kind).not.toBe('guest');
    const { initMobileTaskOffline, shutdownMobileTaskOffline } = await import('./offline/runtime');
    connectorMocks.instances.length = 0;

    let currentIdentity = 'identity-a';
    const offline = await initMobileTaskOffline({
      runtime,
      getIdentityId: () => currentIdentity,
    });
    expect(offline).not.toBeNull();
    expect(connectorMocks.instances).toHaveLength(1);
    const connectorOptions = connectorMocks.instances[0]!.options;
    expect(typeof connectorOptions.onSessionInvalid).toBe('function');
    const emitSessionInvalid = connectorOptions.onSessionInvalid as (event: {
      readonly operation: 'fetch-credentials' | 'upload';
      readonly identityId: string | null;
      readonly observedAt: number;
    }) => void;

    emitSessionInvalid({ operation: 'upload', identityId: 'identity-a', observedAt: 0 });
    const listener = vi.fn();
    const unsubscribe = offline!.onSessionInvalid(listener);
    expect(listener).toHaveBeenCalledExactlyOnceWith({
      operation: 'upload',
      identityId: 'identity-a',
      observedAt: 0,
    });
    listener.mockClear();

    // A 401 for the identity the runtime is bound to is delivered.
    emitSessionInvalid({ operation: 'fetch-credentials', identityId: 'identity-a', observedAt: 1 });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith({
      identityId: 'identity-a',
      operation: 'fetch-credentials',
      observedAt: 1,
    });

    // The page has switched to identity B: A's late 401 must not clear B.
    currentIdentity = 'identity-b';
    emitSessionInvalid({ operation: 'upload', identityId: 'identity-a', observedAt: 2 });
    expect(listener).toHaveBeenCalledTimes(1);

    // Once unsubscribed, even a matching event is no longer delivered.
    unsubscribe();
    currentIdentity = 'identity-a';
    emitSessionInvalid({ operation: 'upload', identityId: 'identity-a', observedAt: 3 });
    expect(listener).toHaveBeenCalledTimes(1);

    // Shutdown releases every listener even if the caller never unsubscribed.
    const retained = vi.fn();
    offline!.onSessionInvalid(retained);
    await shutdownMobileTaskOffline();
    emitSessionInvalid({ operation: 'upload', identityId: 'identity-a', observedAt: 4 });
    expect(retained).not.toHaveBeenCalled();
  }, 20_000);
});

describe('token store', () => {
  function fakeSecureStorage(overrides: Record<string, unknown> = {}) {
    const values = new Map<string, string>();
    return {
      get: vi.fn(async ({ key }: { key: string }) => ({ value: values.get(key) })),
      set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
        values.set(key, value);
      }),
      remove: vi.fn(async ({ key }: { key: string }) => {
        values.delete(key);
      }),
      ...overrides,
    };
  }

  describe('bundled Task cold start', () => {
    const session = {
      account: { id: 'a', name: 'A', email: 'a@example.com', emailVerified: true },
      session: { id: 's', expiresAt: '2099-01-01T00:00:00.000Z' },
    };
    const offline = { getSession: async () => fail({ code: 'NETWORK_ERROR', message: 'offline' }) };
    const online = { getSession: async () => ok(session) };

    async function prime() {
      const plugin = fakeSecureStorage();
      await createCapacitorSecureTokenStoreWith(plugin);
      const runtime = await initWebRuntime();
      await runtime.persistToken('token-a');
      expect(await resolveStartupSession(runtime, online)).toEqual(session);
      return { runtime, plugin };
    }

    it('restores the verified session after a fresh offline boot only for the matching scope', async () => {
      const { runtime, plugin } = await prime();
      expect(await resolveStartupSession(await initWebRuntime(), offline)).toEqual(session);
      const other = await initWebRuntime('other');
      await other.persistToken('token-a');
      expect(await resolveStartupSession(other, offline)).toBeNull();
      await plugin.set({ key: tokenKeyFor(runtime.authBaseUrl), value: 'token-b' });
      expect(await resolveStartupSession(await initWebRuntime(), offline)).toBeNull();
      await runtime.configureServer(
        { kind: 'self-hosted', baseUrl: 'https://another.example.com' },
        null,
      );
      await runtime.persistToken('token-a');
      expect(await resolveStartupSession(runtime, offline)).toBeNull();
    });

    it('rejects an expired snapshot and clears it on sign-out', async () => {
      const { runtime } = await prime();
      vi.useFakeTimers();
      vi.setSystemTime(new Date(session.session.expiresAt));
      expect(await resolveStartupSession(runtime, offline)).toBeNull();
      vi.useRealTimers();
      await runtime.persistToken(null);
      expect(await resolveStartupSession(await initWebRuntime(), offline)).toBeNull();
    });

    it.each([401, 403])('does not restore after a server rejection (%i)', async (status) => {
      const { runtime } = await prime();
      expect(
        await resolveStartupSession(runtime, {
          getSession: async () =>
            fail({ code: 'FORBIDDEN', message: 'denied', context: { status } }),
        }),
      ).toBeNull();
      expect(await resolveStartupSession(runtime, offline)).toBeNull();
    });

    it('invalidates an explicitly empty session and fails closed on corrupt storage', async () => {
      const { runtime, plugin } = await prime();
      await resolveStartupSession(runtime, {
        getSession: async () => ok({ account: null, session: null }),
      });
      expect(await resolveStartupSession(runtime, offline)).toBeNull();
      plugin.get.mockResolvedValueOnce({ value: '{' });
      expect(await resolveStartupSession(runtime, offline)).toBeNull();
    });
  });

  it('namespaces the key by server and profile', () => {
    expect(tokenKeyFor('https://a.example.com', 'default')).not.toBe(
      tokenKeyFor('https://b.example.com', 'default'),
    );
    expect(tokenKeyFor('https://a.example.com', 'p1')).toContain('p1');
    expect(tokenKeyFor('https://a.example.com', 'default')).toContain(
      encodeURIComponent('https://a.example.com'),
    );
  });

  it('memory store saves, loads and clears', async () => {
    const store = createMemoryTokenStore();
    await store.save('t1');
    await expect(store.load()).resolves.toBe('t1');
    await store.clear();
    await expect(store.load()).resolves.toBeNull();
  });

  it('clears a token whose secure read fails (decrypt failure) instead of returning it', async () => {
    const plugin = fakeSecureStorage({
      get: vi.fn(async () => {
        throw new Error('decrypt failed');
      }),
    });
    const store = await createCapacitorSecureTokenStoreWith(plugin);
    await expect(store.load()).resolves.toBeNull();
    expect(plugin.remove).toHaveBeenCalled();
  });

  it('persists through the native plugin bridge', async () => {
    const plugin = fakeSecureStorage();
    const store = await createCapacitorSecureTokenStoreWith(plugin);
    await store.save('tok');
    expect(plugin.set).toHaveBeenCalledWith({ key: expect.any(String), value: 'tok' });
    await expect(store.load()).resolves.toBe('tok');
  });

  it('uses an in-memory store on the plain web lane', async () => {
    const store = await createTokenStore('https://self.example.com');
    await store.save('web-token');
    await expect(store.load()).resolves.toBe('web-token');
  });

  async function createCapacitorSecureTokenStoreWith(plugin: unknown) {
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      Plugins: { SecureStoragePlugin: plugin },
    };
    return createCapacitorSecureTokenStore(tokenKeyFor('https://self.example.com'));
  }
});

describe('offline database filename isolation', () => {
  it('isolates server, profile and identity while staying deterministic per scope', async () => {
    const base = await mobileDatabaseFilename({
      serverBaseUrl: 'https://a.example.com',
      profile: 'default',
      identityId: 'IdentityId_a',
    });
    expect(base).toMatch(/^memoflow-[0-9a-f]{12}-default-[0-9a-f]{12}\.sqlite$/);
    await expect(
      mobileDatabaseFilename({
        serverBaseUrl: 'https://a.example.com/',
        profile: 'default',
        identityId: 'IdentityId_a',
      }),
    ).resolves.toBe(base);
    const otherServer = await mobileDatabaseFilename({
      serverBaseUrl: 'https://b.example.com',
      profile: 'default',
      identityId: 'IdentityId_a',
    });
    const otherIdentity = await mobileDatabaseFilename({
      serverBaseUrl: 'https://a.example.com',
      profile: 'default',
      identityId: 'IdentityId_b',
    });
    const otherProfile = await mobileDatabaseFilename({
      serverBaseUrl: 'https://a.example.com',
      profile: 'work profile/1',
      identityId: 'IdentityId_a',
    });
    expect(new Set([base, otherServer, otherIdentity, otherProfile]).size).toBe(4);
    expect(otherProfile).toContain('-work-profile-1-');
  });
});

describe('authorized event source', () => {
  it('parses notification frames and exposes lastEventId', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('event: notification\ndata: {"id":"n-1"}\nid: cursor-1\n\n'),
        );
        controller.close();
      },
    });
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const runtime = {
      getToken: () => 'tok-123',
    } as unknown as WebRuntime;

    const Ctor = createAuthorizedEventSource(runtime);
    const source = new Ctor('https://self.example.com/api/v1/notifications/sse');
    const received: Array<{ data: string; lastEventId: string | null }> = [];
    source.addEventListener('notification', (event) => received.push(event));

    // Wait for the pump to drain the already-closed stream.
    await vi.waitFor(() => expect(received).toHaveLength(1));

    expect(fetchMock).toHaveBeenCalledWith(
      'https://self.example.com/api/v1/notifications/sse',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'Bearer tok-123' }),
      }),
    );
    expect(received).toEqual([{ data: '{"id":"n-1"}', lastEventId: 'cursor-1' }]);
    source.close();
    vi.unstubAllGlobals();
  });
});
