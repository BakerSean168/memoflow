/**
 * Production RPC session factory for the mobile T3 channel (#1690 C-a-3b).
 *
 * Loads the prebuilt pinned client artifact `dist/t3-mobile/client.mjs`
 * (built by `tools/runtime/t3/build-mobile-client.mjs` from
 * `tools/runtime/t3/mobile-client-entry.mjs`) on demand, injects the native
 * WebView WebSocket facade through `Socket.WebSocketConstructor` and opens
 * one pinned `RpcSession` per channel connection.
 *
 * Constraints:
 * - vendor sources are never imported by the Vue bundle; only the built
 *   artifact URL is loaded, and only after a native pairing session exists;
 *   plain browser builds (and missing/unbuilt artifacts) return the fixed
 *   `client-unavailable` state and never fall back to a second client;
 * - `window.WebSocket` is never replaced;
 * - the session stays behind the narrow `{ ready, initialConfig, client }`
 *   shape the channel drives: subscribeShell / subscribeThread /
 *   dispatchCommand only (no generic RPC client reaches the page);
 * - `close()` releases the pinned client's Effect scope (socket + fibers).
 */
import type {
  MobileT3RpcSessionFactory,
  MobileT3RpcSessionConnectInput,
  MobileT3RpcSessionLike,
  MobileT3WebSocketConstructor,
} from './channel';

/** Fixed client-unavailable state (never carries a path, URL or transport error). */
export const MOBILE_T3_CLIENT_UNAVAILABLE = 'client-unavailable' as const;
export type MobileT3ClientUnavailable = typeof MOBILE_T3_CLIENT_UNAVAILABLE;

/** Fixed, secret-free error raised when the pinned client artifact cannot be used. */
export class MobileT3ClientUnavailableError extends Error {
  readonly code: MobileT3ClientUnavailable = MOBILE_T3_CLIENT_UNAVAILABLE;

  constructor() {
    super('The mobile desktop client is not available in this build.');
    this.name = 'MobileT3ClientUnavailableError';
  }
}

/** Fixed artifact name produced by `tools/runtime/t3/build-mobile-client.mjs`. */
export const MOBILE_T3_CLIENT_ARTIFACT_PATH = 't3-mobile/client.mjs' as const;

/** Minimal shape of the pinned client entry module (`mobile-client-entry.mjs`). */
export interface MobileT3ClientEntryModule {
  readonly Effect: Record<string, any>;
  readonly Exit: Record<string, any>;
  readonly Layer: Record<string, any>;
  readonly Scope: Record<string, any>;
  readonly Stream: Record<string, any>;
  readonly Socket: Record<string, any>;
  readonly clientConnection: {
    readonly PrimaryConnectionTarget: new (input: Record<string, unknown>) => unknown;
    readonly RpcSession: { readonly make: (options: Record<string, unknown>) => unknown };
  };
  readonly makeNativeWebSocketLayer: (
    webSocketConstructor: MobileT3WebSocketConstructor,
  ) => unknown;
  readonly streamToAsyncIterable: (stream: unknown) => AsyncIterable<unknown>;
}

/**
 * Resolve the on-demand module URL for the built client artifact relative to
 * the web app's base. Explicit hosts can pass a custom URL.
 */
export function resolveMobileT3ClientArtifactUrl(baseUrl = '/'): string {
  const base = typeof baseUrl === 'string' && baseUrl.length > 0 ? baseUrl : '/';
  return `${base.endsWith('/') ? base : `${base}/`}${MOBILE_T3_CLIENT_ARTIFACT_PATH}`;
}

export interface MobileT3RpcSessionFactoryOptions {
  /** The native WebSocket facade for this connection (native-websocket.ts). */
  readonly WebSocketConstructor?: MobileT3WebSocketConstructor;
  /**
   * Native WebSocket facade per connection. Takes precedence over
   * `WebSocketConstructor` so every reconnect gets a fresh constructor.
   */
  readonly createWebSocketConstructor?: () => MobileT3WebSocketConstructor;
  /** Custom dynamic import; defaults to importing the resolved artifact URL. */
  readonly importClientArtifact?: (url: string) => Promise<MobileT3ClientEntryModule>;
  /** Base URL used to resolve the built artifact; defaults to `/`. */
  readonly artifactBaseUrl?: string;
}

interface ActiveRpcSession {
  readonly session: MobileT3RpcSessionLike;
  readonly close: () => Promise<void>;
}

const activeSessions = new WeakMap<MobileT3RpcSessionFactory, ActiveRpcSession>();

function defaultImportClientArtifact(url: string): Promise<MobileT3ClientEntryModule> {
  // Dynamic import with a runtime URL keeps the artifact out of the static
  // module graph of plain browser builds.
  return import(/* @vite-ignore */ url) as Promise<MobileT3ClientEntryModule>;
}

function isUsableClientModule(value: unknown): value is MobileT3ClientEntryModule {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<MobileT3ClientEntryModule>;
  return (
    typeof candidate.makeNativeWebSocketLayer === 'function' &&
    typeof candidate.streamToAsyncIterable === 'function' &&
    typeof candidate.Effect === 'object' &&
    candidate.Effect !== null &&
    typeof candidate.Layer === 'object' &&
    candidate.Layer !== null &&
    typeof candidate.Scope === 'object' &&
    candidate.Scope !== null &&
    typeof candidate.clientConnection?.RpcSession?.make === 'function' &&
    typeof candidate.clientConnection?.PrimaryConnectionTarget === 'function'
  );
}

interface PinnedSessionShape {
  readonly ready: unknown;
  readonly initialConfig: unknown;
  readonly client: {
    readonly 'orchestration.subscribeShell': (input: Record<string, unknown>) => unknown;
    readonly 'orchestration.subscribeThread': (input: Record<string, unknown>) => unknown;
    readonly 'orchestration.dispatchCommand': (command: unknown) => unknown;
  };
}

function toSessionLike(
  entry: MobileT3ClientEntryModule,
  rpcSession: PinnedSessionShape,
): MobileT3RpcSessionLike {
  const run = entry.Effect.runPromise as (effect: unknown) => Promise<unknown>;
  return {
    ready: run(rpcSession.ready),
    initialConfig: run(rpcSession.initialConfig),
    client: {
      'orchestration.subscribeShell': (input) =>
        entry.streamToAsyncIterable(rpcSession.client['orchestration.subscribeShell'](input)),
      'orchestration.subscribeThread': (input) =>
        entry.streamToAsyncIterable(rpcSession.client['orchestration.subscribeThread'](input)),
      'orchestration.dispatchCommand': (command) =>
        run(rpcSession.client['orchestration.dispatchCommand'](command)),
    },
  };
}

function socketBaseOf(socketUrl: string): string {
  try {
    const url = new URL(socketUrl);
    return `${url.protocol}//${url.host}`;
  } catch {
    return socketUrl;
  }
}

/**
 * Create the production `MobileT3RpcSessionFactory`. The factory is stateless
 * until `connect(input)`; `connect` builds a fresh Effect scope, opens the
 * pinned client session on `input.socketUrl` with the native WebSocket
 * constructor and returns the narrow session shape. `close()` releases the
 * scope and native sockets of the latest session.
 */
export function createMobileT3RpcSessionFactory(
  options: MobileT3RpcSessionFactoryOptions = {},
): MobileT3RpcSessionFactory {
  const artifactUrl = resolveMobileT3ClientArtifactUrl(options.artifactBaseUrl);
  const importClientArtifact = options.importClientArtifact ?? defaultImportClientArtifact;
  const createWebSocketConstructor =
    options.createWebSocketConstructor ??
    (options.WebSocketConstructor ? () => options.WebSocketConstructor! : undefined);

  let closed = false;
  let currentClose: (() => Promise<void>) | null = null;

  const factory: MobileT3RpcSessionFactory = {
    async connect(input: MobileT3RpcSessionConnectInput) {
      if (closed) throw new MobileT3ClientUnavailableError();
      const WebSocketConstructor = createWebSocketConstructor?.();
      if (typeof WebSocketConstructor !== 'function') {
        throw new MobileT3ClientUnavailableError();
      }

      let entry: MobileT3ClientEntryModule;
      try {
        entry = await importClientArtifact(artifactUrl);
      } catch {
        // Fixed unavailable state: never forward module/path/transport text.
        throw new MobileT3ClientUnavailableError();
      }
      if (!isUsableClientModule(entry)) throw new MobileT3ClientUnavailableError();

      // A new connection on this factory supersedes the previous session.
      const previous = currentClose;
      currentClose = null;
      if (previous) await previous().catch(() => undefined);

      const Effect = entry.Effect;
      const Scope = entry.Scope;
      const scope = Effect.runSync(Scope.make() as never);
      const closeScope = () =>
        (Effect.runPromise(Scope.close(scope, entry.Exit.void)) as Promise<unknown>).then(
          () => undefined,
          () => undefined,
        );

      let rpcSession: PinnedSessionShape;
      try {
        const wsLayer = entry.makeNativeWebSocketLayer(WebSocketConstructor);
        const effectApi = entry.Effect as {
          readonly gen: (fn: () => Generator<unknown, unknown, unknown>) => unknown;
          readonly provide: (value: unknown, layer: unknown) => unknown;
          readonly provideService: (value: unknown, tag: unknown, service: unknown) => unknown;
          readonly runPromise: (effect: unknown) => Promise<unknown>;
        };
        const httpBaseUrl = socketBaseOf(input.socketUrl).replace(/^ws/i, 'http');
        const target = new entry.clientConnection.PrimaryConnectionTarget({
          environmentId: input.environmentId,
          label: input.label,
          httpBaseUrl,
          wsBaseUrl: socketBaseOf(input.socketUrl),
        });
        const connection = {
          target,
          socketUrl: input.socketUrl,
          httpBaseUrl,
          httpAuthorization: null,
          environmentId: input.environmentId,
          label: input.label,
        };
        // The pinned entry's Effect v4 helpers are invoked through the narrow
        // `effectApi` shape; the generator yields already-evaluated Effect values
        // so the fake runtime in tests can drive the same code path.
        const serviceEffect = effectApi.provide(
          (entry.clientConnection.RpcSession.make as (options: Record<string, unknown>) => unknown)(
            {
              omitKeybindings: true,
            },
          ),
          entry.Layer.fresh(wsLayer),
        );
        const sessionEffect = effectApi.gen(function* (): Generator<unknown, unknown, unknown> {
          const opened: unknown = yield serviceEffect;
          const sessionRecord = opened as { readonly _tag?: string; readonly value?: unknown };
          const sessionValue = sessionRecord._tag === 'serviceValue' ? sessionRecord.value : opened;
          return yield (sessionValue as { connect: (value: unknown) => unknown }).connect(
            connection,
          );
        });
        rpcSession = (await effectApi.runPromise(
          effectApi.provideService(sessionEffect, Scope.Scope, scope),
        )) as PinnedSessionShape;
      } catch (error) {
        await closeScope();
        if (error instanceof MobileT3ClientUnavailableError) throw error;
        throw new MobileT3ClientUnavailableError();
      }

      const session = toSessionLike(entry, rpcSession);
      const close = async () => {
        await closeScope();
      };
      currentClose = close;
      activeSessions.set(factory, { session, close });
      return session;
    },
    close() {
      closed = true;
      const close = currentClose;
      currentClose = null;
      return close ? close() : Promise.resolve();
    },
  };

  return factory;
}

/**
 * Load and validate the pinned client entry in native (non-Vite) hosts or
 * tests: resolves the artifact module from an explicit importer and returns
 * `null` (fixed unavailable state) when unavailable.
 */
export async function loadMobileT3ClientEntry(
  importer: (url: string) => Promise<unknown>,
  baseUrl = '/',
): Promise<MobileT3ClientEntryModule | null> {
  try {
    const loaded = await importer(resolveMobileT3ClientArtifactUrl(baseUrl));
    return isUsableClientModule(loaded) ? loaded : null;
  } catch {
    return null;
  }
}

/** Fixed `client-unavailable` state marker for adapter/DI wiring. */
export function isMobileT3ClientUnavailable(error: unknown): boolean {
  return (
    error instanceof MobileT3ClientUnavailableError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { readonly code?: unknown }).code === MOBILE_T3_CLIENT_UNAVAILABLE)
  );
}

/** Read the active session handle of a factory (tests/diagnostics only). */
export function getActiveMobileT3RpcSession(
  factory: MobileT3RpcSessionFactory,
): MobileT3RpcSessionLike | null {
  return activeSessions.get(factory)?.session ?? null;
}
