import { describe, expect, it, vi } from 'vitest';
import type { PairingScope, PairingSecretRecord } from '@memoflow/app-vue/web-core';
import { createMemoryPairingSessionStore } from '../pairing-credential-store';
import { createMobilePairingHandshake } from '../pairing-handshake';
import { pairingSecretFromInvite } from '../pairing-session';
import { createMemoryBrowserSessionStore } from './browser-session';
import type { NativeT3WebViewBridge, T3WebViewEvent, T3WebViewOpenInput } from './native-webview';
import { createMobileT3WebViewRuntime } from './webview-runtime';

const NOW = Date.parse('2026-12-26T00:00:00.000Z');
const SCOPE_A: PairingScope = {
  serverOrigin: 'https://memoflow-a.example.test',
  identityId: 'account-1',
};

const INVITE_A = {
  baseUrl: 'http://192.168.1.20:4001',
  environmentId: 'env-a',
  identityId: 'desktop-id-a',
  profileId: 'profile-a',
  grantId: 'grant-a',
  credential: 'one-time-credential-a',
  label: 'Desktop A',
  expiresAt: '2027-01-01T00:00:00.000Z',
};

function createFakeWebView(
  options: {
    failLoad?: boolean;
  } = {},
) {
  const listeners = new Set<(event: T3WebViewEvent) => void>();
  const opened: T3WebViewOpenInput[] = [];
  const emit = (event: T3WebViewEvent) => {
    for (const listener of [...listeners]) listener(event);
  };
  const bridge: NativeT3WebViewBridge = {
    open: vi.fn(async (input: T3WebViewOpenInput) => {
      opened.push(input);
      queueMicrotask(() =>
        emit(
          options.failLoad
            ? {
                type: 'loadState',
                state: 'fail',
                url: input.origin ?? input.url,
                canGoBack: false,
                errorCode: -2,
              }
            : {
                type: 'loadState',
                state: 'finish',
                url: input.origin ?? input.url,
                canGoBack: false,
              },
        ),
      );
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
    close: vi.fn(async () => undefined),
    clearProfile: vi.fn(async (input) => ({
      cleared: true,
      profileName: `memoflow_t3_${input?.profileId ?? 'default'}`,
      isolated: true,
      supported: true,
    })),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return { bridge, opened };
}

describe('createMobileT3WebViewRuntime', () => {
  it('diverts one-time invites with visible:false, clears matching invite, and returns browser-session outcome without OAuth exchange', async () => {
    const legacyStore = createMemoryPairingSessionStore();
    const browserStore = createMemoryBrowserSessionStore();
    const fake = createFakeWebView();
    const transport = {
      describe: vi.fn(),
      exchange: vi.fn(),
      session: vi.fn(),
      issueRpcTicket: vi.fn(),
    };

    const runtime = createMobileT3WebViewRuntime({
      legacyStore,
      store: browserStore,
      webview: fake.bridge,
      now: () => NOW,
    });
    const handshake = createMobilePairingHandshake({
      store: legacyStore,
      transport,
      divertInvite: runtime.divertInvite,
      now: () => NOW,
    });

    await legacyStore.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const outcome = await handshake.connect(SCOPE_A);

    expect(outcome.status).toBe('browser-session');
    if (outcome.status === 'browser-session') {
      expect(outcome.state).toBe('connected');
      expect(outcome.session?.mode).toBe('browser-session');
      expect('scopes' in (outcome.session ?? {})).toBe(false);
      expect('sessionExpiresAt' in (outcome.session ?? {})).toBe(false);
    }
    expect(transport.describe).not.toHaveBeenCalled();
    expect(transport.exchange).not.toHaveBeenCalled();
    expect(fake.opened[0]?.visible).toBe(false);
    expect(runtime.hasOpenInstance()).toBe(true);
    // Consumed invite must be cleared from the legacy store so it cannot be replayed.
    expect(await legacyStore.load(SCOPE_A)).toBeNull();

    // Disconnect closes the native container while preserving the recoverable binding.
    const disconnected = await runtime.port.disconnect();
    expect(disconnected.state).toBe('connected');
    expect(disconnected.visible).toBe(false);
    expect(runtime.hasOpenInstance()).toBe(false);
    // show() MUST be a no-op when the native container is closed.
    await runtime.port.show();
    expect(fake.bridge.show).not.toHaveBeenCalled();

    runtime.dispose();
    expect(fake.bridge.close).toHaveBeenCalled();
  });

  it('does not clear a newer invite if the legacy store changed while pairing was in flight', async () => {
    const legacyStore = createMemoryPairingSessionStore();
    const browserStore = createMemoryBrowserSessionStore();
    const fake = createFakeWebView();
    const newerInvite: PairingSecretRecord = pairingSecretFromInvite({
      ...INVITE_A,
      grantId: 'grant-newer',
      credential: 'newer-credential',
    });

    const runtime = createMobileT3WebViewRuntime({
      legacyStore,
      store: browserStore,
      webview: fake.bridge,
      now: () => NOW,
    });
    const controller = new AbortController();
    const inviteA = pairingSecretFromInvite(INVITE_A) as PairingSecretRecord & { kind: 'invite' };

    // Replace stored invite with a newer one before divert completes.
    const pending = runtime.divertInvite({
      scope: SCOPE_A,
      invite: inviteA,
      generation: 1,
      signal: controller.signal,
      isCurrent: () => true,
    });
    await legacyStore.replace(SCOPE_A, newerInvite);
    await pending;

    expect(await legacyStore.load(SCOPE_A)).toEqual(newerInvite);
    runtime.dispose();
  });

  it('initializes async browser-session store lazily and cleans up on dispose', async () => {
    const fake = createFakeWebView();
    const createStore = vi.fn(async () => createMemoryBrowserSessionStore());
    const runtime = createMobileT3WebViewRuntime({
      createStore,
      webview: fake.bridge,
      now: () => NOW,
    });

    expect(createStore).not.toHaveBeenCalled();
    const hydrated = await runtime.port.hydrate(SCOPE_A);
    expect(createStore).toHaveBeenCalledTimes(1);
    expect(hydrated.state).toBe('unpaired');

    runtime.dispose();
    expect(runtime.hasOpenInstance()).toBe(false);
    expect(fake.bridge.close).toHaveBeenCalledTimes(1);
  });

  it('tracks container ready state, forwards bounds provider to navigateToThread, and cancels on dispose', async () => {
    const store = createMemoryBrowserSessionStore();
    const fake = createFakeWebView();
    const runtime = createMobileT3WebViewRuntime({
      store,
      webview: fake.bridge,
      now: () => NOW,
    });
    const readyEvents: boolean[] = [];
    runtime.subscribeContainerReady((ready) => readyEvents.push(ready));

    runtime.port.markContainerReady?.(true);
    runtime.port.markContainerReady?.(true);
    expect(readyEvents).toEqual([true]);
    expect(runtime.isContainerReady()).toBe(true);

    await runtime.port.pair({ scope: SCOPE_A, invite: INVITE_A, visible: false });
    runtime.port.setContainerBoundsProvider?.(() => ({ x: 0, y: 44, width: 390, height: 700 }));

    const navigated = await runtime.port.navigateToThread?.(SCOPE_A, {
      environmentId: 'env-a',
      threadId: 'thread-7',
      grantId: 'grant-a',
    });
    expect(navigated).toEqual({
      ok: true,
      url: 'http://192.168.1.20:4001/env-a/thread-7',
      reused: false,
      canGoBack: false,
    });
    expect(fake.opened.at(-1)?.bounds).toEqual({ x: 0, y: 44, width: 390, height: 700 });

    runtime.dispose();
    expect(readyEvents).toEqual([true, false]);
    expect(runtime.isContainerReady()).toBe(false);
  });
});
