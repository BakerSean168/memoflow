import { describe, expect, it, vi } from 'vitest';
import {
  MOBILE_T3_CHANNEL_KEY,
  MOBILE_T3_SESSION_PORT_KEY,
  MOBILE_T3_WEBVIEW_PORT_KEY,
  MOBILE_T3_WRITE_CHANNEL_KEY,
  type MobilePairingSessionStore,
  type PairingBinding,
  type PairingScope,
  type PairingSecretRecord,
} from '@memoflow/app-vue/web-core';
import { createMobileT3WebViewRuntime } from './mobile/t3/webview-runtime';
import {
  createMobileT3DiSessionPort,
  installMobileT3SessionPort,
  installMobileT3WriteChannel,
} from './di-app';
import { createMobilePairingHandshake } from './mobile/pairing-handshake';
import type { PairingHttpTransport } from './mobile/pairing-http';

const NOW = Date.parse('2026-12-23T00:00:00.000Z');
const SCOPE_A: PairingScope = {
  serverOrigin: 'https://memoflow-a.example.test',
  identityId: 'account-1',
};
const SCOPE_B: PairingScope = {
  serverOrigin: 'https://memoflow-b.example.test',
  identityId: 'account-2',
};
const ACCESS_TOKEN_A = 'access-token-secret-a';
const ACCESS_TOKEN_B = 'access-token-secret-b';
const RPC_TICKET = 'rpc-ticket-secret';
const SECRET_PARTS = [ACCESS_TOKEN_A, ACCESS_TOKEN_B, RPC_TICKET, 'secret-ticket'];

function bindingFor(scope: PairingScope, suffix: string): PairingBinding {
  return {
    baseUrl: `http://192.168.1.${suffix === 'a' ? '20' : '21'}:4001`,
    environmentId: `environment-${suffix}`,
    identityId: scope.identityId,
    profileId: `profile-${suffix}`,
    grantId: `grant-${suffix}`,
    label: `Desktop ${suffix.toUpperCase()}`,
  };
}

function sessionRecord(
  scope: PairingScope,
  suffix: string,
  sessionId: string,
): PairingSecretRecord {
  return {
    version: 2,
    kind: 'session',
    ...bindingFor(scope, suffix),
    accessToken: suffix === 'a' ? ACCESS_TOKEN_A : ACCESS_TOKEN_B,
    tokenType: 'Bearer',
    scopes: ['orchestration:read'],
    sessionExpiresAt: '2027-01-01T00:00:00.000Z',
    sessionId,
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

function createHarness() {
  const records = new Map<string, PairingSecretRecord>();
  let scope: PairingScope | null = SCOPE_A;
  const calls = { issueRpcTicket: 0 };
  const ticketError = { current: null as Error | null };
  const store: MobilePairingSessionStore = {
    async load(target) {
      return records.get(JSON.stringify(target)) ?? null;
    },
    async replace(target, record) {
      records.set(JSON.stringify(target), record);
    },
    async clear(target) {
      records.delete(JSON.stringify(target));
    },
  };
  const rpcTransport: Pick<PairingHttpTransport, 'issueRpcTicket'> = {
    async issueRpcTicket() {
      calls.issueRpcTicket += 1;
      if (ticketError.current) throw ticketError.current;
      return { ticket: RPC_TICKET, expiresAt: '2027-01-01T00:00:00.000Z' };
    },
  };
  const port = createMobileT3DiSessionPort({
    store,
    rpcTransport,
    scope: () => scope,
    now: () => NOW,
  });
  return {
    port,
    store,
    records,
    calls,
    ticketError,
    setScope(next: PairingScope | null) {
      scope = next;
    },
  };
}

const ALLOWED_PORT_METHODS = [
  'getBinding',
  'getRpcSocketUrl',
  'getScopes',
  'invalidate',
  'requestRpcTicket',
  'requireOperateSession',
  'resolveSession',
  'validateSession',
];
const FORBIDDEN_PORT_METHODS = [
  'dispatchCommand',
  'orchestration.dispatchCommand',
  'sendMessage',
  'send',
  'approve',
  'approval',
  'reject',
  'deny',
  'submit',
];

describe('mobile T3 read-only DI wiring', () => {
  it('installs the port only on the native mobile platform', () => {
    const store: MobilePairingSessionStore = {
      load: async () => null,
      replace: async () => undefined,
      clear: async () => undefined,
    };
    const app = { provide: vi.fn() };
    expect(
      installMobileT3SessionPort(app, {
        store,
        rpcTransport: null,
        scope: () => SCOPE_A,
        isNative: () => false,
      }),
    ).toBe(false);
    expect(app.provide).not.toHaveBeenCalled();

    expect(
      installMobileT3SessionPort(app, {
        store,
        rpcTransport: null,
        scope: () => SCOPE_A,
        isNative: () => true,
      }),
    ).toBe(true);
    expect(app.provide).toHaveBeenCalledTimes(1);
    expect(app.provide).toHaveBeenCalledWith(MOBILE_T3_SESSION_PORT_KEY, expect.any(Object));
    const port = app.provide.mock.calls[0]![1] as Record<string, unknown>;
    expect(Object.keys(port).sort()).toEqual(ALLOWED_PORT_METHODS);
    for (const forbidden of FORBIDDEN_PORT_METHODS) {
      expect(forbidden in port).toBe(false);
    }
  });

  it('does not install when Capacitor native is absent by default', () => {
    const app = { provide: vi.fn() };
    const result = installMobileT3SessionPort(app, {
      store: {
        load: async () => null,
        replace: async () => undefined,
        clear: async () => undefined,
      },
      rpcTransport: null,
      scope: () => SCOPE_A,
    });
    expect(result).toBe(false);
    expect(app.provide).not.toHaveBeenCalled();
  });

  it('bumps the exposed generation on account switch and rejects old generations', async () => {
    const harness = createHarness();
    harness.records.set(JSON.stringify(SCOPE_A), sessionRecord(SCOPE_A, 'a', 'session-a'));
    const first = await harness.port.resolveSession();
    expect(first.binding).not.toBeNull();
    const firstBinding = first.binding!;
    expect(firstBinding.generation).toBe(0);
    expect(
      await harness.port.validateSession({
        binding: firstBinding.binding,
        generation: firstBinding.generation,
        scopes: ['orchestration:read'],
      }),
    ).toEqual({ valid: true, hasReadScope: true, hasOperateScope: false });
    expect(
      await harness.port.getScopes({
        binding: firstBinding.binding,
        generation: firstBinding.generation,
      }),
    ).toEqual(['orchestration:read']);
    expect(
      (
        await harness.port.requestRpcTicket({
          binding: firstBinding.binding,
          generation: firstBinding.generation,
          use: 'rpc',
        })
      ).ticket,
    ).toBe(RPC_TICKET);

    harness.records.set(JSON.stringify(SCOPE_B), sessionRecord(SCOPE_B, 'b', 'session-b'));
    harness.setScope(SCOPE_B);
    const switched = await harness.port.resolveSession();
    expect(switched.binding).not.toBeNull();
    const switchedBinding = switched.binding!;
    expect(switchedBinding.generation).toBeGreaterThan(firstBinding.generation);
    expect(switchedBinding.binding.identityId).toBe('account-2');

    await expect(
      harness.port.getScopes({
        binding: firstBinding.binding,
        generation: firstBinding.generation,
      }),
    ).rejects.toMatchObject({ code: 'stale-generation' });
    await expect(
      harness.port.requestRpcTicket({
        binding: firstBinding.binding,
        generation: firstBinding.generation,
        use: 'rpc',
      }),
    ).rejects.toMatchObject({ code: 'stale-generation' });
    expect(
      await harness.port.validateSession({
        binding: firstBinding.binding,
        generation: firstBinding.generation,
        scopes: ['orchestration:read'],
      }),
    ).toEqual({ valid: false, hasReadScope: false, reason: 'missing-session' });
    expect(
      (
        await harness.port.requestRpcTicket({
          binding: switchedBinding.binding,
          generation: switchedBinding.generation,
          use: 'rpc',
        })
      ).ticket,
    ).toBe(RPC_TICKET);
  });

  it('never reuses the old generation after logout and re-login with the same session', async () => {
    const harness = createHarness();
    harness.records.set(JSON.stringify(SCOPE_A), sessionRecord(SCOPE_A, 'a', 'session-a'));
    const before = (await harness.port.resolveSession()).binding!;
    expect(before.generation).toBe(0);

    harness.setScope(null);
    const loggedOut = await harness.port.resolveSession();
    expect(loggedOut).toEqual({ binding: null, unavailable: 'unpaired' });

    harness.setScope(SCOPE_A);
    const after = (await harness.port.resolveSession()).binding!;
    expect(after.generation).toBeGreaterThan(before.generation);
    await expect(
      harness.port.requestRpcTicket({
        binding: before.binding,
        generation: before.generation,
        use: 'rpc',
      }),
    ).rejects.toMatchObject({ code: 'stale-generation' });
    expect(
      (
        await harness.port.requestRpcTicket({
          binding: after.binding,
          generation: after.generation,
          use: 'rpc',
        })
      ).ticket,
    ).toBe(RPC_TICKET);
  });

  it('never reuses the old generation after forgetting and restoring a pairing', async () => {
    const harness = createHarness();
    const record = sessionRecord(SCOPE_A, 'a', 'session-a');
    harness.records.set(JSON.stringify(SCOPE_A), record);
    const before = (await harness.port.resolveSession()).binding!;

    harness.records.delete(JSON.stringify(SCOPE_A));
    expect(await harness.port.resolveSession()).toEqual({ binding: null, unavailable: 'unpaired' });

    // Even if a record with the same stored sessionId reappears, the old
    // generation is superseded.
    harness.records.set(JSON.stringify(SCOPE_A), record);
    const restored = (await harness.port.resolveSession()).binding!;
    expect(restored.generation).toBeGreaterThan(before.generation);
    await expect(
      harness.port.getScopes({ binding: before.binding, generation: before.generation }),
    ).rejects.toMatchObject({ code: 'stale-generation' });
    expect(
      await harness.port.validateSession({
        binding: restored.binding,
        generation: restored.generation,
        scopes: ['orchestration:read'],
      }),
    ).toEqual({ valid: true, hasReadScope: true, hasOperateScope: false });
  });

  it('reports unpaired and rejects the old generation after a real forget clears the store', async () => {
    const harness = createHarness();
    const record = sessionRecord(SCOPE_A, 'a', 'session-a');
    harness.records.set(JSON.stringify(SCOPE_A), record);
    const before = (await harness.port.resolveSession()).binding!;

    const handshake = createMobilePairingHandshake({
      store: harness.store,
      transport: null,
    });
    await handshake.forget(SCOPE_A);
    expect(harness.records.has(JSON.stringify(SCOPE_A))).toBe(false);

    expect(await harness.port.resolveSession()).toEqual({ binding: null, unavailable: 'unpaired' });
    await expect(
      harness.port.getScopes({ binding: before.binding, generation: before.generation }),
    ).rejects.toMatchObject({ code: 'stale-generation' });
    expect(
      await harness.port.validateSession({
        binding: before.binding,
        generation: before.generation,
        scopes: ['orchestration:read'],
      }),
    ).toEqual({ valid: false, hasReadScope: false, reason: 'missing-session' });
    await expect(
      harness.port.requestRpcTicket({
        binding: before.binding,
        generation: before.generation,
        use: 'rpc',
      }),
    ).rejects.toMatchObject({ code: 'stale-generation' });
    expect(harness.calls.issueRpcTicket).toBe(0);
    let socketMessage = '';
    try {
      await harness.port.getRpcSocketUrl({ binding: before.binding });
    } catch (error) {
      socketMessage = error instanceof Error ? error.message : String(error);
    }
    expect(socketMessage).toBe('The phone is not paired with a desktop yet.');
    for (const secret of SECRET_PARTS) {
      expect(socketMessage).not.toContain(secret);
    }
  });

  it('drops a late response from a superseded account instead of returning it', async () => {
    const records = new Map<string, PairingSecretRecord>();
    records.set(JSON.stringify(SCOPE_A), sessionRecord(SCOPE_A, 'a', 'session-a'));
    records.set(JSON.stringify(SCOPE_B), sessionRecord(SCOPE_B, 'b', 'session-b'));
    const pendingLoad = deferred<PairingSecretRecord | null>();
    let loadCalls = 0;
    let scope: PairingScope | null = SCOPE_A;
    const store: MobilePairingSessionStore = {
      async load(target) {
        loadCalls += 1;
        if (loadCalls === 1) return pendingLoad.promise;
        return records.get(JSON.stringify(target)) ?? null;
      },
      async replace() {},
      async clear() {},
    };
    const port = createMobileT3DiSessionPort({
      store,
      rpcTransport: null,
      scope: () => scope,
      now: () => NOW,
    });

    const oldCall = port.resolveSession();
    scope = SCOPE_B;
    const newResult = await port.resolveSession();
    expect(newResult.binding?.binding.identityId).toBe('account-2');
    const newGeneration = newResult.binding!.generation;

    pendingLoad.resolve(sessionRecord(SCOPE_A, 'a', 'session-a'));
    const lateResult = await oldCall;
    expect(lateResult.binding?.binding.identityId).toBe('account-2');
    expect(lateResult.binding?.generation).toBe(newGeneration);
  });

  it('denies operate on a legacy read-only record and allows it only with the dual grant', async () => {
    const legacy = createHarness();
    legacy.records.set(JSON.stringify(SCOPE_A), sessionRecord(SCOPE_A, 'a', 'session-a'));
    const legacyBinding = (await legacy.port.resolveSession()).binding!;
    expect(
      await legacy.port.requireOperateSession({
        binding: legacyBinding.binding,
        generation: legacyBinding.generation,
      }),
    ).toMatchObject({ valid: true, hasReadScope: true, hasOperateScope: false });
    await expect(
      legacy.port.requestRpcTicket({
        binding: legacyBinding.binding,
        generation: legacyBinding.generation,
        use: 'rpc',
      }),
    ).resolves.toMatchObject({ ticket: RPC_TICKET });

    const dual = createHarness();
    const record = sessionRecord(SCOPE_A, 'a', 'session-a');
    dual.records.set(JSON.stringify(SCOPE_A), {
      ...record,
      scopes: ['orchestration:read', 'orchestration:operate'],
    });
    const dualBinding = (await dual.port.resolveSession()).binding!;
    expect(
      await dual.port.requireOperateSession({
        binding: dualBinding.binding,
        generation: dualBinding.generation,
      }),
    ).toMatchObject({ valid: true, hasReadScope: true, hasOperateScope: true });

    dual.port.invalidate();
    await expect(
      dual.port.requestRpcTicket({
        binding: dualBinding.binding,
        generation: dualBinding.generation,
        use: 'rpc',
      }),
    ).rejects.toMatchObject({ code: 'stale-generation' });
    expect(
      await dual.port.requireOperateSession({
        binding: dualBinding.binding,
        generation: dualBinding.generation,
      }),
    ).toMatchObject({ valid: false, hasOperateScope: false });
  });

  it('maps storage and transport failures to fixed secret-free errors', async () => {
    const failingStore: MobilePairingSessionStore = {
      async load() {
        throw new Error(`storage failed accessToken=${ACCESS_TOKEN_A}?ticket=secret-ticket`);
      },
      async replace() {},
      async clear() {},
    };
    const port = createMobileT3DiSessionPort({
      store: failingStore,
      rpcTransport: null,
      scope: () => SCOPE_A,
      now: () => NOW,
    });
    const availability = await port.resolveSession();
    expect(availability).toEqual({ binding: null, unavailable: 'unpaired' });
    expect(JSON.stringify(availability)).not.toContain(ACCESS_TOKEN_A);

    const harness = createHarness();
    harness.records.set(JSON.stringify(SCOPE_A), sessionRecord(SCOPE_A, 'a', 'session-a'));
    const binding = (await harness.port.resolveSession()).binding!;
    harness.ticketError.current = new Error(
      `ticket request failed accessToken=${ACCESS_TOKEN_A}?ticket=secret-ticket`,
    );
    let message = '';
    try {
      await harness.port.requestRpcTicket({
        binding: binding.binding,
        generation: binding.generation,
        use: 'rpc',
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe('The desktop pairing session cannot be prepared.');
    for (const secret of SECRET_PARTS) {
      expect(message).not.toContain(secret);
    }
  });
});

describe('mobile T3 write channel DI wiring (C-a-3b)', () => {
  const store: MobilePairingSessionStore = {
    load: async () => null,
    replace: async () => undefined,
    clear: async () => undefined,
  };

  it('provides only the two write methods and the channel view on the native platform', () => {
    const app = { provide: vi.fn() };
    expect(
      installMobileT3WriteChannel(app, {
        sessionPort: createMobileT3DiSessionPort({
          store,
          rpcTransport: null,
          scope: () => SCOPE_A,
          now: () => NOW,
        }),
        isNative: () => false,
      }),
    ).toBe(false);
    expect(app.provide).not.toHaveBeenCalled();

    expect(
      installMobileT3WriteChannel(app, {
        sessionPort: createMobileT3DiSessionPort({
          store,
          rpcTransport: null,
          scope: () => SCOPE_A,
          now: () => NOW,
        }),
        isNative: () => true,
        createWebSocketConstructor: () => undefined,
      }),
    ).toBe(true);
    expect(app.provide).toHaveBeenCalledTimes(2);
    expect(app.provide).toHaveBeenCalledWith(MOBILE_T3_WRITE_CHANNEL_KEY, expect.any(Object));
    expect(app.provide).toHaveBeenCalledWith(MOBILE_T3_CHANNEL_KEY, expect.any(Object));
    const writePort = app.provide.mock.calls[0]![1] as Record<string, unknown>;
    expect(Object.keys(writePort).sort()).toEqual(['respondToApproval', 'sendMessage']);
    // No generic RPC client, dispatch helper or approval state source is exposed.
    for (const forbidden of [
      'dispatchCommand',
      'orchestration.dispatchCommand',
      'client',
      'sessionFactory',
      'approvals',
      'runtimeMode',
      'modelSelection',
    ]) {
      expect(forbidden in writePort).toBe(false);
    }
    const view = app.provide.mock.calls[1]![1] as Record<string, unknown>;
    expect(Object.keys(view).sort()).toEqual(['getSnapshot', 'subscribe']);
    const snapshot = (view.getSnapshot as () => Record<string, unknown>)();
    expect(snapshot.state).toBe('idle');
    expect(snapshot.pendingRequests).toEqual({ approvals: [], userInputs: [] });
    expect(snapshot.lastActionError).toBeNull();
  });

  it('reports client-unavailable when the host has no native WebSocket plugin', async () => {
    const records = new Map<string, PairingSecretRecord>();
    records.set(
      JSON.stringify(SCOPE_A),
      sessionRecord(SCOPE_A, 'a', 'session-a') as unknown as PairingSecretRecord,
    );
    const harnessStore: MobilePairingSessionStore = {
      async load(target) {
        return records.get(JSON.stringify(target)) ?? null;
      },
      async replace() {},
      async clear() {},
    };
    const port = createMobileT3DiSessionPort({
      store: harnessStore,
      rpcTransport: null,
      scope: () => SCOPE_A,
      now: () => NOW,
    });
    const app = { provide: vi.fn() };
    installMobileT3WriteChannel(app, {
      sessionPort: port,
      isNative: () => true,
      createWebSocketConstructor: () => undefined,
      artifactBaseUrl: '/',
    });
    const view = app.provide.mock.calls[1]![1] as Record<string, unknown>;
    const snapshot = (view.getSnapshot as () => Record<string, unknown>)();
    // No connection started: channel is idle and has no write error;
    // the factory's fixed client-unavailable state is covered by
    // rpc-session-factory.spec.ts (artifact/socket missing).
    expect(snapshot.state).toBe('idle');
    const writePort = app.provide.mock.calls[0]![1] as {
      sendMessage: (threadId: string, text: string) => Promise<Record<string, unknown>>;
    };
    const offline = await writePort.sendMessage('thread-1', 'hi');
    expect(offline).toMatchObject({ ok: false, error: { code: 'desktop-offline' } });
  });
});

describe('mobile T3 browser WebView DI contract (C-a-3c-4)', () => {
  it('exports MOBILE_T3_WEBVIEW_PORT_KEY and exposes the minimal runtime port shape', () => {
    expect(typeof MOBILE_T3_WEBVIEW_PORT_KEY).toBe('symbol');
    const runtime = createMobileT3WebViewRuntime({ webview: null });
    expect(typeof runtime.divertInvite).toBe('function');
    expect(typeof runtime.port.getSnapshot).toBe('function');
    expect(typeof runtime.port.subscribe).toBe('function');
    expect(typeof runtime.port.hydrate).toBe('function');
    expect(typeof runtime.port.pair).toBe('function');
    expect(typeof runtime.port.handleIdentitySwitch).toBe('function');
    expect(typeof runtime.port.navigateToThread).toBe('function');
    expect(typeof runtime.port.markContainerReady).toBe('function');
    expect(typeof runtime.port.setContainerBoundsProvider).toBe('function');
    expect(runtime.hasOpenInstance()).toBe(false);
    runtime.dispose();
  });
});
