import { describe, expect, it, vi } from 'vitest';
import type {
  MobilePairingSessionStore,
  PairingScope,
  PairingSecretRecord,
} from '@memoflow/app-vue/web-core';
import { beginBrowserSessionPairing, type BrowserSessionBindingRecord } from '../pairing-session';
import {
  createMemoryBrowserSessionStore,
  deriveT3BrowserProfileId,
  deriveT3BrowserProfileName,
  type BrowserSessionCheckResult,
  type BrowserSessionRemotePort,
  type BrowserSessionStore,
} from './browser-session';
import type { NativeT3WebViewBridge, T3WebViewEvent, T3WebViewOpenInput } from './native-webview';
import {
  MobileT3WebViewSessionController,
  WEBVIEW_LIFECYCLE_ERROR_MESSAGES,
} from './webview-session-controller';

const NOW = Date.parse('2026-12-26T00:00:00.000Z');
const SCOPE_A: PairingScope = {
  serverOrigin: 'https://memoflow-a.example.test',
  identityId: 'account-1',
};
const SCOPE_B: PairingScope = {
  serverOrigin: 'https://memoflow-a.example.test',
  identityId: 'account-2',
};

const INVITE_A = {
  baseUrl: 'http://192.168.1.20:4001',
  environmentId: 'env-a',
  identityId: 'desktop-id-a',
  profileId: 'profile-a',
  grantId: 'grant-a',
  credential: 'one-time-credential-secret-a',
  label: 'Desktop A',
  expiresAt: '2027-01-01T00:00:00.000Z',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeWebView(
  options: {
    onOpen?: (
      input: T3WebViewOpenInput,
      emit: (event: T3WebViewEvent) => void,
    ) => Promise<void> | void;
    clearResult?: { cleared: boolean; isolated: boolean; supported: boolean };
  } = {},
) {
  const listeners = new Set<(event: T3WebViewEvent) => void>();
  const opened: T3WebViewOpenInput[] = [];
  const clearedProfiles: string[] = [];
  let closed = 0;

  const emit = (event: T3WebViewEvent) => {
    for (const listener of [...listeners]) listener(event);
  };

  const bridge: NativeT3WebViewBridge = {
    open: vi.fn(async (input: T3WebViewOpenInput) => {
      opened.push(input);
      if (options.onOpen) {
        await options.onOpen(input, emit);
      } else {
        queueMicrotask(() =>
          emit({
            type: 'loadState',
            state: 'finish',
            url: input.origin ?? input.url,
            canGoBack: false,
          }),
        );
      }
      return {
        origin: input.origin ?? input.url,
        profileName: `memoflow_t3_${input.profileId ?? 'default'}`,
        visible: input.visible ?? true,
        reused: false,
        canGoBack: false,
      };
    }),
    updateBounds: vi.fn(async () => undefined),
    show: vi.fn(async () => ({ visible: true })),
    hide: vi.fn(async () => ({ visible: false })),
    goBack: vi.fn(async () => ({ handled: true, canGoBack: false })),
    close: vi.fn(async () => {
      closed += 1;
    }),
    clearProfile: vi.fn(async (input) => {
      const profileId = input?.profileId ?? 'default';
      clearedProfiles.push(profileId);
      return {
        cleared: options.clearResult?.cleared ?? true,
        profileName: `memoflow_t3_${profileId}`,
        isolated: options.clearResult?.isolated ?? true,
        supported: options.clearResult?.supported ?? true,
      };
    }),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    bridge,
    emit,
    opened,
    clearedProfiles,
    get closed() {
      return closed;
    },
  };
}

function createLegacyStore(records: Map<string, PairingSecretRecord>) {
  const store: Pick<MobilePairingSessionStore, 'load'> = {
    async load(scope) {
      return records.get(`${scope.serverOrigin}|${scope.identityId}`) ?? null;
    },
  };
  return store;
}

describe('MobileT3WebViewSessionController pairing and lifecycle', () => {
  it('persists pairing-pending without the credential before opening /pair#token= and reaches connected', async () => {
    const store = createMemoryBrowserSessionStore();
    const savedKinds: string[] = [];
    let pendingRaw = '';
    const wrappedStore: BrowserSessionStore = {
      load: (scope) => store.load(scope),
      clear: (scope) => store.clear(scope),
      async replace(scope, record) {
        savedKinds.push(record.kind);
        if (record.kind === 'pairing-pending') pendingRaw = JSON.stringify(record);
        await store.replace(scope, record);
      },
    };
    const fake = createFakeWebView();
    const remote: BrowserSessionRemotePort = {
      checkSession: vi.fn(async (): Promise<BrowserSessionCheckResult> => ({
        status: 'authenticated',
        sessionId: 'sess-a',
        authPolicy: 'remote-reachable',
        expiresAt: '2027-02-01T00:00:00.000Z',
      })),
    };
    const controller = new MobileT3WebViewSessionController({
      store: wrappedStore,
      webview: fake.bridge,
      remote,
      now: () => NOW,
    });

    const states: string[] = [];
    controller.subscribe((snap) => states.push(snap.state));

    const snap = await controller.pair({ scope: SCOPE_A, invite: INVITE_A });
    expect(states).toContain('pairing');
    expect(snap.state).toBe('connected');
    expect(snap.requiresRescan).toBe(false);
    expect(snap.error).toBeNull();
    expect(snap.session).toMatchObject({
      mode: 'browser-session',
      baseUrl: INVITE_A.baseUrl,
      sessionId: 'sess-a',
      authPolicy: 'remote-reachable',
      canRecover: true,
    });
    expect(savedKinds).toEqual(['pairing-pending', 'connected']);
    expect(pendingRaw).not.toContain(INVITE_A.credential);
    expect(JSON.stringify(snap)).not.toContain(INVITE_A.credential);
    expect(fake.opened[0]?.url).toBe(
      `${INVITE_A.baseUrl}/pair#token=${encodeURIComponent(INVITE_A.credential)}`,
    );
  });

  it('refuses to open the WebView if pairing-pending cannot be persisted', async () => {
    const failingStore: BrowserSessionStore = {
      load: async () => null,
      clear: async () => undefined,
      replace: async () => {
        throw new Error('disk full');
      },
    };
    const fake = createFakeWebView();
    const controller = new MobileT3WebViewSessionController({
      store: failingStore,
      webview: fake.bridge,
      now: () => NOW,
    });

    const snap = await controller.pair({ scope: SCOPE_A, invite: INVITE_A });
    expect(snap.state).toBe('unpaired');
    expect(snap.error?.reason).toBe('storage-error');
    expect(fake.opened).toHaveLength(0);
  });

  it('marks pairing-pending left by a restart as revoked and never replays the credential', async () => {
    const store = createMemoryBrowserSessionStore();
    const profileName = deriveT3BrowserProfileName(deriveT3BrowserProfileId(SCOPE_A, INVITE_A));
    await store.replace(
      SCOPE_A,
      beginBrowserSessionPairing({ ...INVITE_A, profileName }, '2026-12-25T12:00:00.000Z'),
    );
    const fake = createFakeWebView();
    const controller = new MobileT3WebViewSessionController({
      store,
      webview: fake.bridge,
      now: () => NOW,
    });

    const snap = await controller.hydrate(SCOPE_A);
    expect(snap.state).toBe('revoked');
    expect(snap.requiresRescan).toBe(true);
    expect(snap.error?.reason).toBe('invite-already-consumed');

    const retrySnap = await controller.reconnect(SCOPE_A);
    expect(retrySnap.state).toBe('revoked');
    expect(retrySnap.requiresRescan).toBe(true);
    expect(fake.opened).toHaveLength(0);
  });

  it('distinguishes a legacy OAuth session from a missing browser-session binding', async () => {
    const store = createMemoryBrowserSessionStore();
    const legacyRecords = new Map<string, PairingSecretRecord>([
      [
        `${SCOPE_A.serverOrigin}|${SCOPE_A.identityId}`,
        {
          version: 2,
          kind: 'session',
          ...INVITE_A,
          accessToken: 'legacy-bearer-token',
          tokenType: 'Bearer',
          scopes: ['orchestration:read'],
          sessionExpiresAt: '2027-01-01T00:00:00.000Z',
        },
      ],
    ]);
    const fake = createFakeWebView();
    const controller = new MobileT3WebViewSessionController({
      store,
      webview: fake.bridge,
      legacyStore: createLegacyStore(legacyRecords),
      now: () => NOW,
    });

    const snap = await controller.hydrate(SCOPE_A);
    expect(snap.state).toBe('unpaired');
    expect(snap.requiresRescan).toBe(true);
    expect(snap.error?.reason).toBe('legacy-oauth-session');
    expect(snap.error?.message).toBe(WEBVIEW_LIFECYCLE_ERROR_MESSAGES['legacy-oauth-session']);
    expect(JSON.stringify(snap)).not.toContain('legacy-bearer-token');
    expect(fake.opened).toHaveLength(0);
  });

  it('marks expired invites and expired sessions as expired and blocks recovery without rescanning', async () => {
    const store = createMemoryBrowserSessionStore();
    const fake = createFakeWebView();
    const controller = new MobileT3WebViewSessionController({
      store,
      webview: fake.bridge,
      now: () => NOW,
    });

    const expiredInviteSnap = await controller.pair({
      scope: SCOPE_A,
      invite: { ...INVITE_A, expiresAt: '2026-12-25T00:00:00.000Z' },
    });
    expect(expiredInviteSnap.state).toBe('expired');
    expect(expiredInviteSnap.requiresRescan).toBe(true);
    expect(expiredInviteSnap.error?.reason).toBe('invite-expired');
    expect(fake.opened).toHaveLength(0);

    const profileName = deriveT3BrowserProfileName(deriveT3BrowserProfileId(SCOPE_A, INVITE_A));
    const expiredSession: BrowserSessionBindingRecord = {
      version: 1,
      mode: 'browser-session',
      kind: 'connected',
      ...INVITE_A,
      profileName,
      pairedAt: '2026-12-20T00:00:00.000Z',
      expiresAt: '2026-12-25T00:00:00.000Z',
    };
    await store.replace(SCOPE_A, expiredSession);
    const hydrated = await controller.hydrate(SCOPE_A);
    expect(hydrated.state).toBe('expired');
    expect(hydrated.requiresRescan).toBe(true);
    expect(hydrated.error?.reason).toBe('session-expired');
    expect(fake.clearedProfiles).toHaveLength(1);
    expect((await controller.reconnect(SCOPE_A)).state).toBe('expired');
    expect(fake.opened).toHaveLength(0);
  });

  it('disconnect preserves the isolated profile and reconnect opens origin root without #token=', async () => {
    const store = createMemoryBrowserSessionStore();
    const fake = createFakeWebView();
    const controller = new MobileT3WebViewSessionController({
      store,
      webview: fake.bridge,
      now: () => NOW,
    });

    await controller.pair({ scope: SCOPE_A, invite: INVITE_A });
    const disconnected = await controller.disconnect();
    expect(disconnected.state).toBe('connected');
    expect(disconnected.visible).toBe(false);
    expect(fake.closed).toBe(1);
    expect(fake.clearedProfiles).toHaveLength(0);

    const reconnected = await controller.reconnect(SCOPE_A);
    expect(reconnected.state).toBe('connected');
    expect(reconnected.visible).toBe(true);
    expect(fake.opened[1]?.url).toBe(`${INVITE_A.baseUrl}/`);
    expect(fake.opened[1]?.url).not.toContain('#token=');
  });

  it('keeps connected binding retryable when desktop is temporarily unreachable during reconnect', async () => {
    const store = createMemoryBrowserSessionStore();
    const fake = createFakeWebView();
    let checkStatus: BrowserSessionCheckResult = {
      status: 'authenticated',
      sessionId: 'sess-a',
    };
    const remote: BrowserSessionRemotePort = {
      checkSession: vi.fn(async () => checkStatus),
    };
    const controller = new MobileT3WebViewSessionController({
      store,
      webview: fake.bridge,
      remote,
      now: () => NOW,
    });

    await controller.pair({ scope: SCOPE_A, invite: INVITE_A });
    await controller.disconnect();

    checkStatus = { status: 'unreachable' };
    const offlineSnap = await controller.reconnect(SCOPE_A);
    expect(offlineSnap.state).toBe('connected');
    expect(offlineSnap.visible).toBe(false);
    expect(offlineSnap.requiresRescan).toBe(false);
    expect(offlineSnap.error?.reason).toBe('network-unreachable');
    expect(offlineSnap.error?.retryable).toBe(true);

    checkStatus = { status: 'authenticated', sessionId: 'sess-a' };
    const onlineSnap = await controller.retry(SCOPE_A);
    expect(onlineSnap.state).toBe('connected');
    expect(onlineSnap.visible).toBe(true);
    expect(onlineSnap.error).toBeNull();
  });

  it('revoke wipes the isolated profile, blocks recovery, and transitions pending-revoke to revoked on flush', async () => {
    const store = createMemoryBrowserSessionStore();
    const fake = createFakeWebView();
    const order: string[] = [];
    let revokeOnline = false;
    const remote: BrowserSessionRemotePort = {
      checkSession: async () => ({ status: 'authenticated', sessionId: 'sess-a' }),
      revokeClientSession: vi.fn(async () => {
        order.push('remote-revoke');
        if (!revokeOnline) throw new Error('offline');
        return true;
      }),
      revokeGrant: vi.fn(async () => false),
    };
    const origClearProfile = fake.bridge.clearProfile;
    fake.bridge.clearProfile = vi.fn(async (input) => {
      order.push('clear-profile');
      return origClearProfile(input);
    });
    const controller = new MobileT3WebViewSessionController({
      store,
      webview: fake.bridge,
      remote,
      now: () => NOW,
    });

    await controller.pair({ scope: SCOPE_A, invite: INVITE_A });
    order.length = 0;
    const offlineRevoke = await controller.revoke(SCOPE_A);
    expect(order).toEqual(['remote-revoke', 'clear-profile']);
    expect(offlineRevoke.remote).toBe('pending');
    expect(offlineRevoke.snapshot.state).toBe('pending-revoke');
    expect(offlineRevoke.snapshot.requiresRescan).toBe(true);
    expect(offlineRevoke.snapshot.error?.reason).toBe('revoke-pending');
    expect(fake.clearedProfiles).toHaveLength(1);

    // Reconnect must NEVER recover a pending-revoke session without rescanning.
    const blocked = await controller.reconnect(SCOPE_A);
    expect(blocked.state).toBe('pending-revoke');
    expect(blocked.requiresRescan).toBe(true);
    expect(fake.opened).toHaveLength(1);

    // Once desktop is reachable again, flushing marks it permanently revoked.
    revokeOnline = true;
    expect(await controller.flushPendingRevoke(SCOPE_A)).toBe('cleared');
    expect(controller.getSnapshot().state).toBe('revoked');
    expect(controller.getSnapshot().requiresRescan).toBe(true);
    expect(await controller.flushPendingRevoke(SCOPE_A)).toBe('none');
    expect((await controller.reconnect(SCOPE_A)).state).toBe('revoked');
  });

  it('cancels stale async pairing when switching identities so old results never overwrite the new account', async () => {
    const store = createMemoryBrowserSessionStore();
    const pendingLoadA = deferred<void>();
    const fake = createFakeWebView({
      onOpen: async (input, emit) => {
        if (input.url.includes(encodeURIComponent(INVITE_A.credential))) {
          await pendingLoadA.promise;
        }
        emit({
          type: 'loadState',
          state: 'finish',
          url: input.origin ?? input.url,
          canGoBack: false,
        });
      },
    });
    const controller = new MobileT3WebViewSessionController({
      store,
      webview: fake.bridge,
      now: () => NOW,
    });

    const pairPromiseA = controller.pair({ scope: SCOPE_A, invite: INVITE_A });
    await Promise.resolve();
    await Promise.resolve();

    const switched = await controller.handleIdentitySwitch(SCOPE_B);
    expect(switched.state).toBe('unpaired');
    pendingLoadA.resolve();
    await pairPromiseA;

    expect(controller.getSnapshot().state).toBe('unpaired');
    expect(await store.load(SCOPE_B)).toBeNull();
    expect((await store.load(SCOPE_A))?.kind).toBe('pairing-pending');
  });

  it('fails closed on pairing loadState failure without replaying the one-time invite', async () => {
    const store = createMemoryBrowserSessionStore();
    const fake = createFakeWebView({
      onOpen: async (input, emit) => {
        queueMicrotask(() =>
          emit({
            type: 'loadState',
            state: 'fail',
            url: input.origin ?? input.url,
            canGoBack: false,
            errorCode: -2,
          }),
        );
      },
    });
    const controller = new MobileT3WebViewSessionController({
      store,
      webview: fake.bridge,
      now: () => NOW,
    });

    const snap = await controller.pair({ scope: SCOPE_A, invite: INVITE_A });
    expect(snap.state).toBe('revoked');
    expect(snap.requiresRescan).toBe(true);
    expect(snap.error?.reason).toBe('invite-already-consumed');
    expect(snap.error?.errorCode).toBe(-2);
    expect((await controller.retry(SCOPE_A)).state).toBe('revoked');
    expect(fake.opened).toHaveLength(1);
  });

  it('turns a connected session into revoked when desktop reports unauthenticated on reconnect', async () => {
    const store = createMemoryBrowserSessionStore();
    const fake = createFakeWebView();
    let status: BrowserSessionCheckResult = { status: 'authenticated', sessionId: 'sess-a' };
    const controller = new MobileT3WebViewSessionController({
      store,
      webview: fake.bridge,
      remote: { checkSession: async () => status },
      now: () => NOW,
    });

    await controller.pair({ scope: SCOPE_A, invite: INVITE_A });
    await controller.disconnect();
    status = { status: 'unauthenticated', reason: 'revoked' };
    const snap = await controller.reconnect(SCOPE_A);
    expect(snap.state).toBe('revoked');
    expect(snap.requiresRescan).toBe(true);
    expect(fake.clearedProfiles).toHaveLength(1);
    expect(fake.opened).toHaveLength(1);
  });

  it('propagates backCapability, keyboardState, show, hide, updateBounds and goBack events', async () => {
    const store = createMemoryBrowserSessionStore();
    const fake = createFakeWebView();
    const controller = new MobileT3WebViewSessionController({
      store,
      webview: fake.bridge,
      now: () => NOW,
    });

    await controller.pair({ scope: SCOPE_A, invite: INVITE_A });
    fake.emit({ type: 'backCapability', canGoBack: true });
    fake.emit({ type: 'keyboardState', visible: true, height: 280, heightPx: 840 });
    expect(controller.getSnapshot().canGoBack).toBe(true);
    expect(controller.getSnapshot().keyboard).toEqual({
      visible: true,
      height: 280,
      heightPx: 840,
    });

    await controller.hide();
    expect(controller.getSnapshot().visible).toBe(false);
    await controller.show();
    expect(controller.getSnapshot().visible).toBe(true);
    await controller.updateBounds({ x: 0, y: 48, width: 390, height: 700 });
    expect(fake.bridge.updateBounds).toHaveBeenCalledWith({
      x: 0,
      y: 48,
      width: 390,
      height: 700,
    });
    expect(await controller.goBack()).toEqual({ handled: true, canGoBack: false });
    expect(controller.getSnapshot().canGoBack).toBe(false);
    controller.dispose();
  });

  it('navigates to frozen upstream /{environmentId}/{threadId}, skips duplicate loadState when reused, and rejects mismatched or invalid targets', async () => {
    const store = createMemoryBrowserSessionStore();
    let reused = false;
    const fake = createFakeWebView();
    vi.mocked(fake.bridge.open).mockImplementation(async (input) => {
      fake.opened.push(input);
      queueMicrotask(() =>
        fake.emit({
          type: 'loadState',
          state: 'finish',
          url: input.origin ?? input.url,
          canGoBack: false,
        }),
      );
      return {
        origin: input.origin ?? input.url,
        profileName: `memoflow_t3_${input.profileId ?? 'default'}`,
        visible: input.visible ?? true,
        reused,
        canGoBack: false,
      };
    });
    const controller = new MobileT3WebViewSessionController({
      store,
      webview: fake.bridge,
      now: () => NOW,
    });

    // Rejects before pairing.
    expect(
      await controller.navigateToThread(SCOPE_A, {
        environmentId: 'env-a',
        threadId: 'thread-42',
        grantId: 'grant-a',
      }),
    ).toMatchObject({ ok: false, reason: 'unpaired', requiresRescan: true });

    await controller.pair({ scope: SCOPE_A, invite: INVITE_A });

    // Rejects invalid / traversal identifiers.
    expect(
      await controller.navigateToThread(SCOPE_A, {
        environmentId: 'env-a',
        threadId: '../secret',
      }),
    ).toMatchObject({ ok: false, reason: 'invalid-target' });

    // Rejects mismatched grantId / environmentId.
    expect(
      await controller.navigateToThread(SCOPE_A, {
        environmentId: 'env-a',
        threadId: 'thread-42',
        grantId: 'grant-other',
      }),
    ).toMatchObject({ ok: false, reason: 'binding-mismatch' });

    // Valid navigation constructs URL strictly from the paired session origin.
    reused = true;
    const first = await controller.navigateToThread(
      SCOPE_A,
      { environmentId: 'env-a', threadId: 'thread-42', grantId: 'grant-a' },
      { visible: true },
    );
    expect(first).toEqual({
      ok: true,
      url: 'http://192.168.1.20:4001/env-a/thread-42',
      reused: true,
      canGoBack: false,
    });
    expect(fake.opened.at(-1)?.url).toBe('http://192.168.1.20:4001/env-a/thread-42');

    // Re-opening the exact same URL on a reused container returns immediately
    // even when native MobileT3WebViewController skips loadUrl()/loadState.
    vi.mocked(fake.bridge.open).mockImplementationOnce(async (input) => ({
      origin: input.origin ?? input.url,
      profileName: `memoflow_t3_${input.profileId ?? 'default'}`,
      visible: input.visible ?? true,
      reused: true,
      canGoBack: true,
    }));
    const second = await controller.navigateToThread(
      SCOPE_A,
      { environmentId: 'env-a', threadId: 'thread-42', grantId: 'grant-a' },
      { visible: true },
    );
    expect(second).toEqual({
      ok: true,
      url: 'http://192.168.1.20:4001/env-a/thread-42',
      reused: true,
      canGoBack: true,
    });
    controller.dispose();
  });
});

it('ignores a late close from an older switch after logout', async () => {
  const store = createMemoryBrowserSessionStore();
  const load = vi.spyOn(store, 'load');
  const fake = createFakeWebView();
  const pending = deferred<void>();
  vi.mocked(fake.bridge.close).mockImplementationOnce(() => pending.promise);
  const controller = new MobileT3WebViewSessionController({ store, webview: fake.bridge });
  const switching = controller.handleIdentitySwitch(SCOPE_A);
  await controller.handleIdentitySwitch(null);
  pending.resolve();
  await switching;
  expect(load).not.toHaveBeenCalled();
  expect(controller.getSnapshot().state).toBe('unpaired');
  controller.dispose();
});
