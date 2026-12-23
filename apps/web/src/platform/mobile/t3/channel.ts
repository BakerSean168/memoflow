/**
 * Mobile T3 RPC channel (#1690 C-a-2): session validation, shell/thread
 * subscriptions and streaming merge for the phone's read-only desktop AI view.
 *
 * The channel is split from host wiring (C-a-4): it receives a
 * `MobileT3SessionPort` (binding + generation, validation, RPC ticket, socket
 * URL) and the fixed-version client session seam (the pinned runtime
 * `RpcSession.make({ omitKeybindings: true })` bundled by C-a-1's entry via
 * `makeNativeWebSocketLayer`, or a fake in tests). It opens one RPC WebSocket,
 * waits for `session.ready` and `session.initialConfig`, then subscribes
 * `orchestration.subscribeShell({})`. Selecting a thread subscribes
 * `orchestration.subscribeThread({ threadId })`. After the first shell
 * snapshot lands the channel state becomes `online`.
 *
 * Read-only guarantees:
 * - only the two read-only RPC methods are referenced; there is no
 *   write/approval/command dispatch surface (C-a-3 owns that after the C2 gate)
 *   and `orchestration.dispatchCommand` is never called;
 * - reconnect always takes a fresh snapshot — no `afterSequence` resume;
 * - every frame is tagged with the session generation; late frames from a
 *   superseded generation are dropped before they reach state;
 * - errors carry fixed, redacted messages — never a ticket, access token or
 *   URL query string;
 * - `stop()` releases subscriptions, listeners and timers.
 */
import {
  MOBILE_T3_READ_SCOPE,
  type MobileT3ChannelError,
  type MobileT3ChannelErrorCode,
  type MobileT3ChannelEvent,
  type MobileT3ChannelSnapshot,
  type MobileT3ChannelState,
  type MobileT3SelectedThreadState,
} from './channel-types';
import {
  buildMobileT3SocketUrl,
  MOBILE_T3_TICKET_QUERY_PARAM,
  type MobileT3SessionPort,
} from './session-port';
import {
  createThreadStream,
  type MobileT3ShellState,
  type MobileT3ThreadState,
} from './thread-stream';

/** Fixed, secret-free messages keyed by error code. */
const CHANNEL_ERROR_MESSAGES: Record<MobileT3ChannelErrorCode, string> = {
  'session-unavailable': 'The desktop pairing session is unavailable.',
  'scope-missing': 'The desktop pairing is missing the orchestration:read scope.',
  'connect-failed': 'Could not connect to the desktop T3 channel.',
  'subscription-failed': 'The desktop T3 subscription failed.',
  closed: 'The desktop T3 channel closed.',
};

export function createChannelError(code: MobileT3ChannelErrorCode): MobileT3ChannelError {
  return { code, message: CHANNEL_ERROR_MESSAGES[code] };
}

/**
 * Read-only RPC method names used by this slice. `orchestration.dispatchCommand`
 * is deliberately absent; tests assert it never appears in a request.
 */
export const MOBILE_T3_RPC_METHODS = {
  subscribeShell: 'orchestration.subscribeShell',
  subscribeThread: 'orchestration.subscribeThread',
} as const;

export const MOBILE_T3_SUBSCRIBE_SHELL_INPUT: Readonly<Record<string, never>> = {};

/** Minimal pinned-client session shape the channel drives. */
export interface MobileT3RpcSessionLike {
  readonly ready: Promise<unknown>;
  readonly initialConfig: Promise<unknown>;
  readonly client: {
    readonly 'orchestration.subscribeShell': (
      input: Record<string, unknown>,
    ) => AsyncIterable<unknown>;
    readonly 'orchestration.subscribeThread': (
      input: Record<string, unknown>,
    ) => AsyncIterable<unknown>;
  };
}

export interface MobileT3RpcSessionConnectInput {
  /** Full RPC socket URL with `wsTicket`, `orchestrationProtocol`, `clientCapabilities`. */
  readonly socketUrl: string;
  /** Browser-shaped WebSocket constructor (C-a-1 native facade / fake). */
  readonly WebSocketConstructor: MobileT3WebSocketConstructor;
  readonly environmentId: string;
  readonly label: string;
}

/**
 * Fixed-version client seam. Production wraps the pinned T3 client entry's
 * `RpcSession.make({ omitKeybindings: true })` + `makeNativeWebSocketLayer`
 * (from `tools/runtime/t3/mobile-client-entry.mjs`); tests pass a fake factory.
 */
export interface MobileT3RpcSessionFactory {
  connect(input: MobileT3RpcSessionConnectInput): Promise<MobileT3RpcSessionLike>;
}

/** Socket constructor handed to the pinned client / test transport. */
export type MobileT3WebSocketConstructor = new (
  url: string,
  protocols?: string | readonly string[],
) => unknown;

export interface MobileT3ChannelOptions {
  readonly sessionPort: MobileT3SessionPort;
  /** Fixed-version client factory (or a fake in tests). */
  readonly sessionFactory: MobileT3RpcSessionFactory;
  /** Build the browser-shaped WebSocket constructor (C-a-1 native facade or fake). */
  readonly createWebSocketConstructor: () => MobileT3WebSocketConstructor;
  readonly label?: string;
  readonly onEvent?: (event: MobileT3ChannelEvent) => void;
}

export interface MobileT3Channel {
  getSnapshot(): MobileT3ChannelSnapshot;
  subscribe(listener: (event: MobileT3ChannelEvent) => void): () => void;
  /** Start connecting; resolves once the first connection attempt settles. */
  start(): Promise<void>;
  /** Select a thread (null clears); subscribes when online. */
  selectThread(threadId: string | null): Promise<void>;
  /** Reconnect with a fresh snapshot (never afterSequence resume). */
  reconnect(): Promise<void>;
  /** Stop, release subscriptions/listeners/timers; idempotent. */
  stop(): Promise<void>;
  readonly stopped: boolean;
}

const EMPTY_SNAPSHOT: MobileT3ChannelSnapshot = {
  state: 'idle',
  generation: 0,
  environmentId: null,
  threads: [],
  threadsLoaded: false,
  selectedThread: null,
  error: null,
};

interface ActiveConnection {
  readonly generation: number;
  readonly session: MobileT3RpcSessionLike;
  shellAbort: AbortController | null;
  threadAbort: AbortController | null;
  threadId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Extract environmentId from an initial server config without a pinned import. */
function environmentIdFromConfig(config: unknown): string | null {
  if (!isRecord(config)) return null;
  const environment = config.environment;
  if (!isRecord(environment)) return null;
  return typeof environment.environmentId === 'string' ? environment.environmentId : null;
}

function selectedThreadView(thread: MobileT3ThreadState): MobileT3SelectedThreadState | null {
  if (thread.threadId === null) return null;
  const status =
    thread.status === 'snapshot' || thread.status === 'live'
      ? thread.status
      : thread.status === 'closed'
        ? 'closed'
        : 'loading';
  return {
    threadId: thread.threadId,
    status,
    sequence: thread.sequence,
    projection: thread.projection,
  };
}

/**
 * Create the read-only mobile T3 channel. No host wiring and no write path
 * live here; C-a-4 owns how the session port and fixed-version client are built.
 */
export function createMobileT3Channel(options: MobileT3ChannelOptions): MobileT3Channel {
  const listeners = new Set<(event: MobileT3ChannelEvent) => void>();
  let stopped = false;
  let generation = 0;
  let state: MobileT3ChannelState = 'idle';
  let environmentId: string | null = null;
  let error: MobileT3ChannelError | null = null;
  let active: ActiveConnection | null = null;
  let snapshot: MobileT3ChannelSnapshot = { ...EMPTY_SNAPSHOT };
  let lastPublishedKey = '';

  function buildSnapshot(
    shell: MobileT3ShellState,
    thread: MobileT3ThreadState,
  ): MobileT3ChannelSnapshot {
    return {
      state,
      generation,
      environmentId,
      threads: shell.threads,
      threadsLoaded: shell.loaded,
      selectedThread: selectedThreadView(thread),
      error,
    };
  }

  function publish(): void {
    const candidate = buildSnapshot(stream.getShellState(), stream.getThreadState());
    const key = JSON.stringify(candidate);
    if (key === lastPublishedKey) return;
    lastPublishedKey = key;
    snapshot = candidate;
    const event: MobileT3ChannelEvent = { generation, snapshot: candidate };
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // A listener failure must not break the remaining listeners or the channel.
      }
    }
    options.onEvent?.(event);
  }

  // The shell snapshot item is the single point where the channel turns online:
  // subscriptions are ready but untrusted until the first snapshot lands.
  const stream = createThreadStream({
    onShell: (shell) => {
      if (
        shell.loaded &&
        shell.generation === generation &&
        (state === 'connecting' || state === 'reconnecting')
      ) {
        state = 'online';
      }
      publish();
    },
    onThread: () => publish(),
  });

  function setState(
    next: MobileT3ChannelState,
    nextError: MobileT3ChannelError | null = error,
  ): void {
    state = next;
    error = nextError;
    publish();
  }

  function fail(code: MobileT3ChannelErrorCode, stillCurrent: () => boolean): void {
    if (!stillCurrent()) return;
    error = createChannelError(code);
    state = 'error';
    publish();
  }

  function closeActive(): void {
    const connection = active;
    active = null;
    if (connection === null) return;
    connection.shellAbort?.abort();
    connection.threadAbort?.abort();
    connection.shellAbort = null;
    connection.threadAbort = null;
  }

  async function subscribeShell(connection: ActiveConnection): Promise<void> {
    connection.shellAbort?.abort();
    const shellAbort = new AbortController();
    connection.shellAbort = shellAbort;
    const stillCurrent = (): boolean =>
      !stopped && connection.generation === generation && !shellAbort.signal.aborted;
    const rawStream = connection.session.client['orchestration.subscribeShell'](
      MOBILE_T3_SUBSCRIBE_SHELL_INPUT,
    );
    // The pinned client returns an AsyncIterable; tests may return a Promise of one.
    const iterable = await Promise.resolve(rawStream);
    try {
      for await (const item of iterable) {
        if (!stillCurrent()) return;
        stream.ingest({ type: 'shell', generation: connection.generation, item });
      }
    } catch {
      if (stillCurrent()) fail('subscription-failed', stillCurrent);
    }
  }

  async function subscribeThread(connection: ActiveConnection, threadId: string): Promise<void> {
    connection.threadAbort?.abort();
    const threadAbort = new AbortController();
    connection.threadAbort = threadAbort;
    connection.threadId = threadId;
    stream.selectThread(threadId, connection.generation);
    const stillCurrent = (): boolean =>
      !stopped &&
      connection.generation === generation &&
      connection.threadId === threadId &&
      !threadAbort.signal.aborted;
    const rawThreadStream = connection.session.client['orchestration.subscribeThread']({
      threadId,
    });
    const iterable = await Promise.resolve(rawThreadStream);
    try {
      for await (const item of iterable) {
        if (!stillCurrent()) return;
        stream.ingest({ type: 'thread', generation: connection.generation, item: item as never });
      }
    } catch {
      if (stillCurrent()) fail('subscription-failed', stillCurrent);
    }
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    closeActive();
    generation += 1;
    const connectionGeneration = generation;
    environmentId = null;
    error = null;
    stream.setGeneration(connectionGeneration);
    const isCurrent = (): boolean => !stopped && connectionGeneration === generation;
    setState(state === 'online' || state === 'reconnecting' ? 'reconnecting' : 'connecting');

    let bindingResult;
    try {
      bindingResult = await options.sessionPort.getBinding();
    } catch {
      fail('session-unavailable', isCurrent);
      return;
    }
    if (!isCurrent()) return;
    if (bindingResult === null) {
      fail('session-unavailable', isCurrent);
      return;
    }

    const { binding } = bindingResult;
    let scopes: readonly string[];
    try {
      scopes = await Promise.resolve(
        options.sessionPort.getScopes({ binding, generation: connectionGeneration }),
      );
    } catch {
      fail('session-unavailable', isCurrent);
      return;
    }
    if (!isCurrent()) return;
    const validation = await Promise.resolve(
      options.sessionPort.validateSession({
        binding,
        generation: connectionGeneration,
        scopes,
      }),
    ).catch(() => ({ valid: false, hasReadScope: false, reason: 'missing-session' as const }));
    if (!isCurrent()) return;
    if (!validation.valid) {
      fail(
        validation.reason === 'scope-missing' ? 'scope-missing' : 'session-unavailable',
        isCurrent,
      );
      return;
    }
    // Deny by default: an exact orchestration:read scope is required even if a
    // port returned hasReadScope true.
    if (!validation.hasReadScope || !scopes.includes(MOBILE_T3_READ_SCOPE)) {
      fail('scope-missing', isCurrent);
      return;
    }

    let ticketResult;
    let socketBase: string;
    try {
      ticketResult = await options.sessionPort.requestRpcTicket({
        binding,
        generation: connectionGeneration,
        use: 'rpc',
      });
      socketBase = await options.sessionPort.getRpcSocketUrl({ binding });
    } catch {
      fail('session-unavailable', isCurrent);
      return;
    }
    if (!isCurrent()) return;

    let socketUrl: string;
    try {
      socketUrl = buildMobileT3SocketUrl({ ticket: ticketResult.ticket, socketUrl: socketBase });
    } catch {
      fail('connect-failed', isCurrent);
      return;
    }

    let session: MobileT3RpcSessionLike;
    try {
      session = await options.sessionFactory.connect({
        socketUrl,
        WebSocketConstructor: options.createWebSocketConstructor(),
        environmentId: binding.environmentId,
        label: options.label ?? binding.label ?? 'Desktop T3',
      });
    } catch {
      fail('connect-failed', isCurrent);
      return;
    }
    if (!isCurrent()) return;

    const connection: ActiveConnection = {
      generation: connectionGeneration,
      session,
      shellAbort: null,
      threadAbort: null,
      threadId: stream.getThreadState().threadId,
    };
    active = connection;

    try {
      await session.ready;
    } catch {
      fail('connect-failed', isCurrent);
      return;
    }
    if (!isCurrent()) return;

    let config: unknown;
    try {
      config = await session.initialConfig;
    } catch {
      fail('connect-failed', isCurrent);
      return;
    }
    if (!isCurrent()) return;
    environmentId = environmentIdFromConfig(config) ?? binding.environmentId;

    // Shell subscription starts before online; state flips to online when the
    // first snapshot item lands (onShell above).
    void subscribeShell(connection);

    // Re-subscribe a previously selected thread after a reconnect (fresh snapshot).
    if (connection.threadId !== null) void subscribeThread(connection, connection.threadId);
  }

  const channel: MobileT3Channel = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async start() {
      if (stopped) return;
      await connect();
    },
    async selectThread(threadId) {
      if (stopped) return;
      const connection = active;
      if (threadId === null) {
        stream.selectThread(null, generation);
        if (connection !== null) {
          connection.threadAbort?.abort();
          connection.threadAbort = null;
          connection.threadId = null;
        }
        publish();
        return;
      }
      if (state !== 'online' || connection === null) {
        stream.selectThread(threadId, generation);
        publish();
        return;
      }
      // The subscription stream outlives this call; do not await it here.
      void subscribeThread(connection, threadId);
      publish();
    },
    async reconnect() {
      if (stopped) return;
      await connect();
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      closeActive();
      stream.setConnectionState('disconnected');
      stream.dispose();
      listeners.clear();
      state = 'disconnected';
      error = null;
      snapshot = { ...EMPTY_SNAPSHOT, state };
      lastPublishedKey = '';
    },
    get stopped() {
      return stopped;
    },
  };

  return channel;
}

/** Read-only boundary: these RPC method names must never be called by this slice. */
export const MOBILE_T3_FORBIDDEN_RPC_METHODS = ['orchestration.dispatchCommand'] as const;

/**
 * Query parameter names that carry credentials in a socket URL. Tests assert
 * channel error messages and snapshots never contain the ticket query value.
 */
export const MOBILE_T3_SECRET_QUERY_PARAMS = [
  MOBILE_T3_TICKET_QUERY_PARAM,
  'accessToken',
  'token',
  'ticket',
  'authorization',
] as const;
