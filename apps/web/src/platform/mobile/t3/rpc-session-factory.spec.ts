import { describe, expect, it, vi } from 'vitest';
import type { MobileT3RpcSessionConnectInput } from './channel';
import {
  createMobileT3RpcSessionFactory,
  getActiveMobileT3RpcSession,
  isMobileT3ClientUnavailable,
  loadMobileT3ClientEntry,
  MOBILE_T3_CLIENT_ARTIFACT_PATH,
  MOBILE_T3_CLIENT_UNAVAILABLE,
  MobileT3ClientUnavailableError,
  resolveMobileT3ClientArtifactUrl,
  type MobileT3ClientEntryModule,
} from './rpc-session-factory';

const SOCKET_URL =
  'ws://192.168.1.20:4001/ws?orchestrationProtocol=2&clientCapabilities=settingsSecretReferences,httpUsageLimitSources&wsTicket=rpc-ticket-secret-7788';

/**
 * Minimal Effect/Layer/Scope/Socket runtime for driving the factory in
 * happy-dom without the pinned Effect v4 graph. A generator receives the
 * already-evaluated value for each yield (`yield*` on a value works for
 * non-thenable objects in JS).
 */
function makeFakeRuntime() {
  const state = {
    scopeClosed: 0,
    provided: [] as Array<{ readonly tag: string; readonly value: unknown }>,
    wsLayers: [] as unknown[],
  };
  const layerTag = Symbol('layer');
  const layer = (succeed: (tag: unknown, value: unknown) => unknown) => ({
    succeed: (tag: unknown, value: unknown): unknown => succeed(tag, value),
    fresh: (inner: unknown): unknown => ({ __layerTag: layerTag, inner }),
  });
  const layerApi = layer((tag, value) => ({ __layerTag: layerTag, tag, value }));
  const run = (effect: unknown): unknown => {
    if (effect === null || effect === undefined) return effect;
    if (typeof effect === 'object') {
      const candidate = effect as {
        readonly _tag?: string;
        readonly inner?: unknown;
        readonly tag?: unknown;
        readonly value?: unknown;
        readonly fn?: () => Generator<unknown, unknown, unknown> | unknown;
        readonly effect?: unknown;
        readonly service?: () => unknown;
      };
      if (candidate._tag === 'layer') {
        return candidate.inner !== undefined
          ? { _tag: 'serviceValue', value: run(candidate.inner) }
          : { _tag: 'serviceValue', value: (candidate.value as () => unknown)?.() };
      }
      if (candidate._tag === 'provide') return run(candidate.inner);
      if (candidate._tag === 'provideService') return run(candidate.effect);
      if (candidate._tag === 'gen') {
        const produced = candidate.fn as () => Generator<unknown, unknown, unknown>;
        const iterator = produced();
        let step = iterator.next();
        while (!step.done) {
          step = iterator.next(run(step.value));
        }
        return step.value;
      }
      if (candidate._tag === 'service') return candidate.service?.();
      if (candidate._tag === 'serviceValue') return candidate.value;
    }
    if (typeof effect === 'function') return effect();
    return effect;
  };
  const effectApi = {
    runPromise: (effect: unknown) => Promise.resolve(run(effect)),
    runSync: (effect: unknown) => run(effect),
    gen: (fn: () => Generator<unknown, unknown, unknown>) => ({ _tag: 'gen', fn }),
    provide: (effect: unknown, l: unknown) => ({ _tag: 'provide', inner: effect, layer: l }),
    provideService: (effect: unknown, tag: unknown, value: unknown) => {
      state.provided.push({ tag: JSON.stringify(tag), value });
      return { _tag: 'provideService', effect, tag, value };
    },
  };
  const scopeApi = {
    Scope: { _tag: 'Scope' },
    make: () => () => {
      const scopeValue = { _tag: 'ScopeValue' };
      return scopeValue;
    },
    fresh: (inner: unknown) => ({ __layerTag: layerTag, inner }),
    close: (scopeValue: unknown, exit: unknown) => {
      void scopeValue;
      void exit;
      state.scopeClosed += 1;
      return Promise.resolve();
    },
  };
  void state.wsLayers;
  return { state, run, effectApi, layerApi, scopeApi, layerTag };
}

function makeHarness(overrides: { readonly failConnect?: boolean } = {}) {
  const runtime = makeFakeRuntime();
  const connectCalls: Array<Record<string, unknown>> = [];
  const makeOptions: Array<Record<string, unknown>> = [];
  const nativeWsLayers: unknown[] = [];

  class PrimaryConnectionTarget {
    readonly input: Record<string, unknown>;
    constructor(input: Record<string, unknown>) {
      this.input = input;
    }
  }
  const RpcSession = {
    make: (options: Record<string, unknown>) => {
      makeOptions.push(options);
      return {
        _tag: 'service',
        service: () => ({
          connect(connection: Record<string, unknown>) {
            connectCalls.push(connection);
            if (overrides.failConnect) {
              throw new Error('secret-ticket-leak ws://host/?wsTicket=x');
            }
            return {
              ready: Promise.resolve(undefined),
              initialConfig: Promise.resolve({ environment: { environmentId: 'env-123' } }),
              client: {
                'orchestration.subscribeShell': () => 'shell-stream',
                'orchestration.subscribeThread': () => 'thread-stream',
                'orchestration.dispatchCommand': () => 'dispatch-result',
              },
            };
          },
        }),
      };
    },
  };
  const makeNativeWebSocketLayer = vi.fn((constructor: unknown) => {
    nativeWsLayers.push({ constructor });
    return { __tag: 'native-layer', constructor };
  });
  const entry: MobileT3ClientEntryModule = {
    Effect: runtime.effectApi,
    Exit: { void: undefined },
    Layer: runtime.layerApi,
    Scope: runtime.scopeApi,
    Stream: { toAsyncIterable: () => undefined },
    Socket: { WebSocketConstructor: { _tag: 'WS' } },
    clientConnection: { PrimaryConnectionTarget, RpcSession },
    makeNativeWebSocketLayer,
    streamToAsyncIterable: (stream) => stream as AsyncIterable<unknown>,
  };
  return { runtime, entry, connectCalls, makeOptions, nativeWsLayers, makeNativeWebSocketLayer };
}

function connectInput(): MobileT3RpcSessionConnectInput {
  return {
    socketUrl: SOCKET_URL,
    WebSocketConstructor: class {
      url: string;
      constructor(url: string) {
        this.url = url;
      }
    } as never,
    environmentId: 'env-123',
    label: 'My Desktop',
  };
}

describe('mobile T3 RPC session factory', () => {
  it('loads the artifact on demand, opens a pinned session and returns ready/initialConfig', async () => {
    const fake = makeHarness();
    const imported: string[] = [];
    const factory = createMobileT3RpcSessionFactory({
      createWebSocketConstructor: () => connectInput().WebSocketConstructor,
      artifactBaseUrl: '/app/',
      importClientArtifact: async (url) => {
        imported.push(url);
        return fake.entry;
      },
    });
    const session = await factory.connect(connectInput());
    expect(imported).toEqual(['/app/t3-mobile/client.mjs']);
    expect(fake.makeOptions[0]).toEqual({ omitKeybindings: true });
    expect(fake.nativeWsLayers).toHaveLength(1);
    expect(fake.connectCalls).toHaveLength(1);
    const connection = fake.connectCalls[0]!;
    expect(connection.socketUrl).toBe(SOCKET_URL);
    expect(connection.environmentId).toBe('env-123');
    expect(connection.label).toBe('My Desktop');
    expect(connection.httpBaseUrl).toBe('http://192.168.1.20:4001');
    expect(connection.httpAuthorization).toBeNull();
    const target = connection.target as { input: Record<string, unknown> };
    expect(target.input).toMatchObject({
      environmentId: 'env-123',
      label: 'My Desktop',
      httpBaseUrl: 'http://192.168.1.20:4001',
      wsBaseUrl: 'ws://192.168.1.20:4001',
    });
    expect(await session.ready).toBeUndefined();
    expect(await session.initialConfig).toEqual({ environment: { environmentId: 'env-123' } });
    expect(getActiveMobileT3RpcSession(factory)).toBe(session);
    expect(Object.keys(session.client).sort()).toEqual([
      'orchestration.dispatchCommand',
      'orchestration.subscribeShell',
      'orchestration.subscribeThread',
    ]);
  });

  it('releases the Effect scope when the factory closes and refuses new connections', async () => {
    const fake = makeHarness();
    const factory = createMobileT3RpcSessionFactory({
      WebSocketConstructor: connectInput().WebSocketConstructor,
      importClientArtifact: async () => fake.entry,
    });
    await factory.connect(connectInput());
    expect(fake.runtime.state.scopeClosed).toBe(0);
    await factory.close?.();
    expect(fake.runtime.state.scopeClosed).toBe(1);
    await expect(factory.connect(connectInput())).rejects.toMatchObject({
      code: MOBILE_T3_CLIENT_UNAVAILABLE,
    });
    await factory.close?.();
    expect(fake.runtime.state.scopeClosed).toBe(1);
  });

  it('supersedes the previous session scope on reconnect', async () => {
    const fake = makeHarness();
    const factory = createMobileT3RpcSessionFactory({
      createWebSocketConstructor: () => connectInput().WebSocketConstructor,
      importClientArtifact: async () => fake.entry,
    });
    const first = await factory.connect(connectInput());
    const second = await factory.connect(connectInput());
    expect(first).not.toBe(second);
    expect(fake.runtime.state.scopeClosed).toBe(1);
    expect(fake.connectCalls).toHaveLength(2);
    expect(getActiveMobileT3RpcSession(factory)).toBe(second);
    await factory.close?.();
    expect(fake.runtime.state.scopeClosed).toBe(2);
  });

  it('fails with the fixed client-unavailable state when the artifact cannot load or is invalid', async () => {
    const imported: string[] = [];
    const factory = createMobileT3RpcSessionFactory({
      WebSocketConstructor: connectInput().WebSocketConstructor,
      importClientArtifact: async (url) => {
        imported.push(url);
        throw new Error('Failed to fetch /t3-mobile/client.mjs secret=wsTicket-ticket-1');
      },
    });
    let caught: unknown;
    try {
      await factory.connect(connectInput());
    } catch (error) {
      caught = error;
    }
    expect(isMobileT3ClientUnavailable(caught)).toBe(true);
    expect(caught).toBeInstanceOf(MobileT3ClientUnavailableError);
    expect((caught as Error).message).toBe(
      'The mobile desktop client is not available in this build.',
    );
    expect((caught as Error).message).not.toContain('wsTicket');
    expect((caught as Error).message).not.toContain('client.mjs');
    expect(imported).toEqual([`/${MOBILE_T3_CLIENT_ARTIFACT_PATH}`]);

    const broken = createMobileT3RpcSessionFactory({
      WebSocketConstructor: connectInput().WebSocketConstructor,
      importClientArtifact: async (): Promise<MobileT3ClientEntryModule> =>
        ({}) as MobileT3ClientEntryModule,
    });
    await expect(broken.connect(connectInput())).rejects.toBeInstanceOf(
      MobileT3ClientUnavailableError,
    );

    const noSocketImports: string[] = [];
    const noSocket = createMobileT3RpcSessionFactory({
      importClientArtifact: async (url) => {
        noSocketImports.push(url);
        return makeHarness().entry;
      },
    });
    await expect(
      noSocket.connect({ ...connectInput(), WebSocketConstructor: undefined as never }),
    ).rejects.toBeInstanceOf(MobileT3ClientUnavailableError);
    expect(noSocketImports).toEqual([]);
  });

  it('maps a failed session connect to client-unavailable without leaking transport text', async () => {
    const fake = makeHarness({ failConnect: true });
    const factory = createMobileT3RpcSessionFactory({
      WebSocketConstructor: connectInput().WebSocketConstructor,
      importClientArtifact: async () => fake.entry,
    });
    let caught: unknown;
    try {
      await factory.connect(connectInput());
    } catch (error) {
      caught = error;
    }
    expect(isMobileT3ClientUnavailable(caught)).toBe(true);
    expect(JSON.stringify(caught)).not.toContain('wsTicket');
    expect(fake.runtime.state.scopeClosed).toBe(1);
  });

  it('resolves the artifact URL under a base and validates entries via loadMobileT3ClientEntry', async () => {
    expect(resolveMobileT3ClientArtifactUrl()).toBe('/t3-mobile/client.mjs');
    expect(resolveMobileT3ClientArtifactUrl('/')).toBe('/t3-mobile/client.mjs');
    expect(resolveMobileT3ClientArtifactUrl('/mobile')).toBe('/mobile/t3-mobile/client.mjs');
    expect(resolveMobileT3ClientArtifactUrl('')).toBe('/t3-mobile/client.mjs');

    const fake = makeHarness();
    expect(await loadMobileT3ClientEntry(async () => fake.entry, '/mobile')).toBe(fake.entry);
    expect(
      await loadMobileT3ClientEntry(async () => {
        throw new Error('offline');
      }),
    ).toBeNull();
    expect(await loadMobileT3ClientEntry(async () => ({ nope: true }))).toBeNull();
  });
});
