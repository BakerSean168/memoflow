/**
 * Mobile T3 RPC channel (#1690 C-a-2 / C-a-3b): session validation, shell/thread
 * subscriptions, streaming merge and the two whitelisted write commands
 * (message send + approval response) for the phone's desktop AI view.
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
 * Write surface (C-a-3b, C2 option A): the phone is a trusted paired device
 * with the desktop's current permission settings — no phone-side permission
 * tier, no runtimeMode/modelSelection/permission override, no thread creation.
 * Only `sendMessage(threadId, text)` and
 * `respondToApproval(threadId, requestId, decision)` are public; a private
 * `dispatchCommand` validates binding, permission, current generation, online
 * state and the exact command whitelist (`commands.ts`) before dispatching
 * `orchestration.dispatchCommand`.
 *
 * Invariants:
 * - a generic RPC client is never exposed; `orchestration.dispatchCommand` is
 *   only reachable through the validated whitelist;
 * - reconnect always takes a fresh snapshot — no `afterSequence` resume;
 * - every frame is tagged with the session generation; late frames from a
 *   superseded generation are dropped before they reach state, and in-flight
 *   write results from a superseded generation are never written to the UI;
 * - pending approvals come only from the selected thread projection
 *   (`deriveMobileT3PendingRequests` mirrors the pinned
 *   `derivePendingThreadRequests`); there is no second approval state source;
 * - errors carry fixed, redacted messages/keys — never an `Error.message`,
 *   response body, ticket, access token or URL query string;
 * - `stop()`/`closeActive()` release subscriptions, listeners and the real RPC
 *   session (`session.close` when the factory provides one).
 */
import {
  createMobileT3ActionError,
  MOBILE_T3_READ_SCOPE,
  type MobileT3ActionError,
  type MobileT3ActionErrorCode,
  type MobileT3ChannelError,
  type MobileT3ChannelErrorCode,
  type MobileT3ChannelEvent,
  type MobileT3ChannelSnapshot,
  type MobileT3ChannelState,
  type MobileT3PendingRequests,
  type MobileT3SendMessageResult,
  type MobileT3SelectedThreadState,
} from './channel-types';
import {
  checkMobileT3CommandSession,
  createMobileT3MessageDispatchCommand,
  createMobileT3RuntimeRequestRespondCommand,
  MOBILE_T3_ALLOWED_APPROVAL_DECISIONS,
  MOBILE_T3_COMMAND_IDS,
  MobileT3CommandValidationError,
  type MobileT3ApprovalDecision,
  type MobileT3MessageDispatchMode,
  type MobileT3WhitelistedCommand,
} from './commands';
import {
  buildMobileT3SocketUrl,
  MOBILE_T3_TICKET_QUERY_PARAM,
  type MobileT3SessionPort,
} from './session-port';
import {
  createThreadStream,
  deriveMobileT3PendingRequests,
  lookupMobileT3RuntimeRequest,
  type MobileT3ShellState,
  type MobileT3ThreadState,
} from './thread-stream';
import type { PairingBinding } from '@memoflow/app-vue/web-core';

/** Fixed, secret-free messages keyed by error code. */
const CHANNEL_ERROR_MESSAGES: Record<MobileT3ChannelErrorCode, string> = {
  'session-unavailable': 'The desktop pairing session is unavailable.',
  'scope-missing': 'The desktop pairing is missing the orchestration:read scope.',
  'connect-failed': 'Could not connect to the desktop T3 channel.',
  'subscription-failed': 'The desktop T3 subscription failed.',
  closed: 'The desktop T3 channel closed.',
  'client-unavailable': 'The mobile desktop client is not available in this build.',
};

export function createChannelError(code: MobileT3ChannelErrorCode): MobileT3ChannelError {
  return { code, message: CHANNEL_ERROR_MESSAGES[code] };
}

/**
 * Fixed RPC method names the channel may reference. Subscriptions are
 * read-only; `dispatchCommand` is only reached through the validated command
 * whitelist in `commands.ts` (never a generic RPC client).
 */
export const MOBILE_T3_RPC_METHODS = {
  subscribeShell: 'orchestration.subscribeShell',
  subscribeThread: 'orchestration.subscribeThread',
  dispatchCommand: 'orchestration.dispatchCommand',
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
    /** Whitelisted write commands only; validated by the command whitelist before use. */
    readonly 'orchestration.dispatchCommand': (command: unknown) => Promise<unknown>;
  };
  /** Releases the pinned client session scope/socket when available. */
  readonly close?: () => Promise<void>;
}

export interface MobileT3RpcSessionConnectInput {
  /** Full RPC socket URL with `wsTicket`, `orchestrationProtocol`, `clientCapabilities`. */
  readonly socketUrl: string;
  /** Browser-shaped WebSocket constructor (C-a-1 native facade / fake). */
  readonly WebSocketConstructor: MobileT3WebSocketConstructor;
  readonly environmentId: string;
  readonly label: string;
  /** Relay HTTP origin for the prepared target (derived from the socket URL when absent). */
  readonly httpBaseUrl?: string;
  readonly wsBaseUrl?: string;
  readonly descriptor?: unknown;
}

/**
 * Fixed-version client seam. Production wraps the pinned T3 client entry's
 * `RpcSession.make({ omitKeybindings: true })` + `makeNativeWebSocketLayer`
 * (from `tools/runtime/t3/mobile-client-entry.mjs`); tests pass a fake factory.
 */
export interface MobileT3RpcSessionFactory {
  connect(input: MobileT3RpcSessionConnectInput): Promise<MobileT3RpcSessionLike>;
  /** Release the active RPC session (scope, socket) when the factory owns one. */
  close?(): Promise<void>;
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
  /** Stop, release subscriptions/listeners/the RPC session; idempotent. */
  stop(): Promise<void>;
  /**
   * Send plain text to an existing thread (whitelisted `message.dispatch`).
   * `dispatchMode` follows the thread's active state (`start_immediately` when
   * idle, `queue_after_active` when active). Retried with the same ids only
   * after the user explicitly clicks retry (`retry` flag).
   */
  sendMessage(
    threadId: string,
    text: string,
    options?: MobileT3SendMessageOptions,
  ): Promise<MobileT3SendMessageResult>;
  /** Accept or decline one live pending approval (whitelisted `runtime-request.respond`). */
  respondToApproval(
    threadId: string,
    requestId: string,
    decision: MobileT3ApprovalDecision,
  ): Promise<MobileT3SendMessageResult>;
  readonly stopped: boolean;
}

export interface MobileT3SendMessageOptions {
  /**
   * User-confirmed retry of an unconfirmed message: reuses the same
   * commandId/messageId group generated when the user first tapped send.
   */
  readonly retry?: boolean;
  /** Pending group ids from a previous unconfirmed send (used with `retry: true`). */
  readonly previous?: { readonly commandId: string; readonly messageId: string };
}

const EMPTY_SNAPSHOT: MobileT3ChannelSnapshot = {
  state: 'idle',
  generation: 0,
  environmentId: null,
  threads: [],
  threadsLoaded: false,
  selectedThread: null,
  error: null,
  pendingRequests: { approvals: [], userInputs: [] },
  lastActionError: null,
};

interface ActiveConnection {
  readonly generation: number;
  readonly binding: PairingBinding;
  readonly session: MobileT3RpcSessionLike;
  shellAbort: AbortController | null;
  threadAbort: AbortController | null;
  threadId: string | null;
}

interface InFlightSend {
  readonly threadId: string;
  readonly text: string;
  readonly commandId: string;
  readonly messageId: string;
  readonly generation: number;
  state: 'sending' | 'unknown';
}

/** Safely read a reasoning string from a dispatch failure without exposing it to UI. */
function dispatchFailureTag(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const record = error as {
    readonly _tag?: unknown;
    readonly code?: unknown;
    readonly reason?: unknown;
    readonly message?: unknown;
  };
  if (typeof record._tag === 'string') return record._tag;
  // Adapter/port errors carry a fixed code (`stale-generation`, `expired`, ...).
  if (typeof record.code === 'string') return record.code;
  if (typeof record.reason === 'string') return record.reason;
  return null;
}

function dispatchFailureCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const record = error as { readonly cause?: unknown; readonly errorCode?: unknown };
  const deep = (value: unknown, depth: number): string | null => {
    if (depth > 4 || typeof value !== 'object' || value === null) return null;
    const candidate = value as {
      readonly code?: unknown;
      readonly reason?: unknown;
      readonly cause?: unknown;
    };
    if (typeof candidate.code === 'string') return candidate.code;
    return deep(candidate.cause, depth + 1);
  };
  return typeof record.errorCode === 'string' ? record.errorCode : deep(record.cause, 0);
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
 * Create the mobile T3 channel. Host wiring owns how the session port and the
 * fixed-version client factory are built; the channel owns read subscriptions
 * and the two whitelisted write commands (C-a-3b).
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
  let lastActionError: MobileT3ActionError | null = null;
  let inFlightSend: InFlightSend | null = null;
  const inFlightApprovals = new Map<string, string>();
  const uncertainApprovals = new Set<string>();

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
      pendingRequests: deriveMobileT3PendingRequests(thread.projection),
      lastActionError,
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
    const session = connection.session;
    if (typeof session.close === 'function') {
      void Promise.resolve(session.close()).catch(() => undefined);
    }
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
    } catch (connectError) {
      const unavailable =
        typeof connectError === 'object' &&
        connectError !== null &&
        (connectError as { readonly code?: unknown }).code === 'client-unavailable';
      // Built client missing in this host: fail closed with the fixed state; never leak text.
      fail(unavailable ? 'client-unavailable' : 'connect-failed', isCurrent);
      return;
    }
    if (!isCurrent()) return;

    const connection: ActiveConnection = {
      generation: connectionGeneration,
      binding,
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

  // ── C-a-3b: whitelisted write commands (send text + approval response) ──

  function setActionError(code: MobileT3ActionErrorCode | null): void {
    lastActionError = code === null ? null : createMobileT3ActionError(code);
  }

  function writeFailure(
    code: MobileT3ActionErrorCode,
    retryable: boolean,
  ): MobileT3SendMessageResult {
    setActionError(code);
    publish();
    return { ok: false, error: createMobileT3ActionError(code), retryable };
  }

  function classifySessionFailure(error: unknown): MobileT3ActionErrorCode {
    const tag = dispatchFailureTag(error);
    if (error instanceof MobileT3CommandValidationError) {
      if (error.code === 'invalid-decision') return 'permission-insufficient';
      return 'send-failed';
    }
    if (tag === 'stale-generation') return 'authorization-invalid';
    if (tag === 'expired') return 'authorization-invalid';
    if (tag === 'scope-missing') return 'permission-insufficient';
    return 'send-failed';
  }

  /** Re-check account, Profile, environment, binding, permission and generation before a write. */
  async function recheckWriteAccess(
    connection: ActiveConnection,
    threadId: string,
  ): Promise<
    { readonly ok: true } | { readonly ok: false; readonly code: MobileT3ActionErrorCode }
  > {
    if (stopped || state !== 'online' || active !== connection) {
      return { ok: false, code: 'desktop-offline' };
    }
    if (connection.generation !== generation) {
      return { ok: false, code: 'authorization-invalid' };
    }
    if (typeof threadId !== 'string' || threadId.length === 0) {
      return { ok: false, code: 'send-failed' };
    }
    if (connection.binding.environmentId !== environmentId) {
      return { ok: false, code: 'authorization-invalid' };
    }
    let currentBinding: { readonly binding: PairingBinding; readonly generation: number } | null;
    try {
      currentBinding = await options.sessionPort.getBinding();
    } catch {
      return { ok: false, code: 'desktop-offline' };
    }
    if (
      stopped ||
      state !== 'online' ||
      active !== connection ||
      generation !== connection.generation
    ) {
      return { ok: false, code: 'authorization-invalid' };
    }
    if (currentBinding === null) return { ok: false, code: 'authorization-invalid' };
    const stored = currentBinding.binding;
    if (
      stored.baseUrl !== connection.binding.baseUrl ||
      stored.environmentId !== connection.binding.environmentId ||
      stored.identityId !== connection.binding.identityId ||
      stored.profileId !== connection.binding.profileId ||
      stored.grantId !== connection.binding.grantId
    ) {
      return { ok: false, code: 'authorization-invalid' };
    }
    // Require `orchestration:operate`? The C-a-3a adapter re-validates the
    // stored live session (read + operate intersection); the read scope is
    // always checked here, and a port without requireOperateSession denies.
    const requireOperate = options.sessionPort.requireOperateSession;
    if (typeof requireOperate !== 'function') {
      return { ok: false, code: 'permission-insufficient' };
    }
    let validation;
    try {
      validation = await requireOperate.call(options.sessionPort, {
        binding: connection.binding,
        generation: connection.generation,
      });
    } catch (error) {
      return { ok: false, code: classifySessionFailure(error) };
    }
    if (
      stopped ||
      state !== 'online' ||
      active !== connection ||
      generation !== connection.generation
    ) {
      return { ok: false, code: 'authorization-invalid' };
    }
    const check = checkMobileT3CommandSession(validation);
    if (!check.allowed) {
      return {
        ok: false,
        code:
          check.reason === 'session-invalid' || check.reason === 'scope-missing'
            ? 'authorization-invalid'
            : 'permission-insufficient',
      };
    }
    return { ok: true };
  }

  /**
   * Private dispatch path shared by sendMessage/respondToApproval. Validates
   * the exact command whitelist one final time and only calls
   * `orchestration.dispatchCommand` on the active connection.
   */
  async function dispatchCommand(
    connection: ActiveConnection,
    command: MobileT3WhitelistedCommand,
  ): Promise<
    | { readonly ok: true; readonly sequence: number }
    | { readonly ok: false; readonly code: MobileT3ActionErrorCode; readonly retryable: boolean }
  > {
    if (
      stopped ||
      state !== 'online' ||
      active !== connection ||
      connection.generation !== generation
    ) {
      return { ok: false, code: 'authorization-invalid', retryable: false };
    }
    const method = connection.session.client['orchestration.dispatchCommand'];
    if (typeof method !== 'function') {
      return { ok: false, code: 'desktop-offline', retryable: true };
    }
    try {
      const result = await method(command);
      if (stopped || active !== connection || connection.generation !== generation) {
        // Late result from a superseded generation never lands in the current UI.
        return { ok: false, code: 'authorization-invalid', retryable: false };
      }
      const record =
        typeof result === 'object' && result !== null
          ? (result as { readonly sequence?: unknown })
          : null;
      const sequence = typeof record?.sequence === 'number' ? record.sequence : 0;
      return { ok: true, sequence };
    } catch (error) {
      if (stopped || active !== connection || connection.generation !== generation) {
        return { ok: false, code: 'authorization-invalid', retryable: false };
      }
      const tag = dispatchFailureTag(error);
      const code = dispatchFailureCode(error);
      if (
        tag === 'EnvironmentAuthorizationError' ||
        code === 'MOBILE_RELAY_FORBIDDEN' ||
        code === 'MOBILE_RELAY_METHOD_REJECTED' ||
        code === 'MOBILE_RELAY_COMMAND_REJECTED' ||
        code === 'MOBILE_RELAY_PAYLOAD_REJECTED'
      ) {
        return { ok: false, code: 'permission-insufficient', retryable: false };
      }
      if (tag === 'stale-generation' || tag === 'expired') {
        return { ok: false, code: 'authorization-invalid', retryable: false };
      }
      if (
        tag === 'RpcClientError' ||
        tag === 'ConnectionTransientError' ||
        tag === 'SocketError' ||
        tag === 'timeout'
      ) {
        // The frame may or may not have reached the host; never auto-resend.
        return { ok: false, code: 'result-unknown', retryable: true };
      }
      if (tag === 'OrchestrationDispatchCommandError') {
        const status = dispatchFailureCode(error);
        if (status === 'THREAD_NOT_FOUND' || status === 'ENVIRONMENT_NOT_FOUND') {
          return { ok: false, code: 'approval-expired', retryable: false };
        }
      }
      return { ok: false, code: 'send-failed', retryable: true };
    }
  }

  function threadActiveState(threadId: string): boolean {
    const row = stream.getShellState().threads.find((thread) => thread.id === threadId);
    if (row === undefined) return false;
    if (row.pendingRuntimeRequest !== undefined) return true;
    return !['idle', 'completed', 'stopped', 'failed', 'cancelled'].includes(row.status);
  }

  /** Last unconfirmed send group reused on an explicit user-confirmed retry. */
  let lastSendGroup: {
    readonly threadId: string;
    readonly text: string;
    readonly commandId: string;
    readonly messageId: string;
  } | null = null;

  let messageIdSequence = 0;

  function nextMessageId(prefix: string): string {
    messageIdSequence += 1;
    const random = Math.random().toString(36).slice(2, 8);
    const clock = Date.now().toString(36);
    return `${prefix}-${clock}-${messageIdSequence}-${random}`;
  }

  async function sendMessage(
    threadId: string,
    text: string,
    sendOptions: MobileT3SendMessageOptions = {},
  ): Promise<MobileT3SendMessageResult> {
    const connection = active;
    if (stopped || state !== 'online' || connection === null) {
      return writeFailure('desktop-offline', false);
    }
    if (inFlightSend !== null) {
      // Sending in progress: forbid duplicate submit of the same message.
      return writeFailure('result-unknown', true);
    }
    // Ids are generated once when the user taps send; an explicit retry may
    // reuse the unconfirmed group (or the group generated by this call).
    const unconfirmed =
      lastSendGroup !== null && lastSendGroup.threadId === threadId ? lastSendGroup : null;
    const retrying =
      sendOptions.retry === true &&
      (sendOptions.previous !== undefined || (unconfirmed !== null && unconfirmed.text === text));
    const previous = sendOptions.previous ?? unconfirmed ?? undefined;
    const commandId = retrying && previous ? previous.commandId : nextMessageId('cmd');
    const messageId = retrying && previous ? previous.messageId : nextMessageId('msg');
    const dispatchMode: MobileT3MessageDispatchMode['type'] = threadActiveState(threadId)
      ? 'queue_after_active'
      : 'start_immediately';
    let command: MobileT3WhitelistedCommand;
    try {
      command = createMobileT3MessageDispatchCommand({
        commandId,
        threadId,
        messageId,
        text,
        dispatchMode,
      });
    } catch {
      return writeFailure('send-failed', false);
    }
    const access = await recheckWriteAccess(connection, threadId);
    if (!access.ok) return writeFailure(access.code, access.code === 'desktop-offline');
    const flight: InFlightSend = {
      threadId,
      text,
      commandId,
      messageId,
      generation: connection.generation,
      state: 'sending',
    };
    inFlightSend = flight;
    const result = await dispatchCommand(connection, command);
    if (inFlightSend === flight) inFlightSend = null;
    if (result.ok) {
      lastSendGroup = null;
      setActionError(null);
      publish();
      return { ok: true, messageId, commandId, sequence: result.sequence };
    }
    // Unknown outcome: keep the id group so only a user-confirmed retry resends it.
    if (result.code === 'result-unknown') {
      lastSendGroup = { threadId, text, commandId, messageId };
    }
    return writeFailure(result.code, result.retryable);
  }

  async function respondToApproval(
    threadId: string,
    requestId: string,
    decision: MobileT3ApprovalDecision,
  ): Promise<MobileT3SendMessageResult> {
    const connection = active;
    if (stopped || state !== 'online' || connection === null) {
      return writeFailure('desktop-offline', false);
    }
    if (!(MOBILE_T3_ALLOWED_APPROVAL_DECISIONS as readonly string[]).includes(decision)) {
      return writeFailure('permission-insufficient', false);
    }
    if (inFlightApprovals.has(requestId)) {
      return writeFailure('result-unknown', true);
    }
    // An unknown approval outcome is only re-read from the projection; never
    // auto-resend a decision (especially not the opposite one) in this slice.
    if (uncertainApprovals.has(`${connection.generation}:${requestId}`)) {
      return writeFailure('result-unknown', true);
    }
    // Only a real, still-pending, live approval may be answered.
    const projection = stream.getThreadState().projection;
    const current = deriveMobileT3PendingRequests(projection);
    const approval = current.approvals.find((candidate) => candidate.requestId === requestId);
    if (approval === undefined) {
      const lookup = lookupMobileT3RuntimeRequest(projection, requestId);
      if (lookup.kind === 'handled') return writeFailure('approval-already-handled', false);
      if (lookup.kind === 'expired') return writeFailure('approval-expired', false);
      if (lookup.kind === 'user_input') return writeFailure('permission-insufficient', false);
      // Forged or unknown approval id is refused like an expired request.
      return writeFailure('approval-expired', false);
    }
    if (!approval.canRespond || approval.responseCapability !== 'live') {
      return writeFailure('approval-expired', false);
    }
    const commandId = nextMessageId('cm');
    let command: MobileT3WhitelistedCommand;
    try {
      command = createMobileT3RuntimeRequestRespondCommand({
        commandId,
        threadId,
        requestId,
        decision,
      });
    } catch {
      return writeFailure('permission-insufficient', false);
    }
    const access = await recheckWriteAccess(connection, threadId);
    if (!access.ok) return writeFailure(access.code, access.code === 'desktop-offline');
    inFlightApprovals.set(requestId, decision);
    let result;
    try {
      result = await dispatchCommand(connection, command);
    } finally {
      inFlightApprovals.delete(requestId);
    }
    // If the outcome is unknown do not resend or auto-flip a decision; the next
    // read/projection confirms the request state.
    if (result.ok) {
      uncertainApprovals.delete(`${connection.generation}:${requestId}`);
      setActionError(null);
      publish();
      return { ok: true, messageId: requestId, commandId, sequence: result.sequence };
    }
    if (result.code === 'result-unknown') {
      uncertainApprovals.add(`${connection.generation}:${requestId}`);
    }
    return writeFailure(result.code, result.retryable);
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
    sendMessage,
    respondToApproval,
    async stop() {
      if (stopped) return;
      stopped = true;
      inFlightSend = null;
      lastSendGroup = null;
      inFlightApprovals.clear();
      uncertainApprovals.clear();
      closeActive();
      void options.sessionFactory.close?.().catch(() => undefined);
      stream.setConnectionState('disconnected');
      stream.dispose();
      listeners.clear();
      state = 'disconnected';
      error = null;
      lastActionError = null;
      snapshot = { ...EMPTY_SNAPSHOT, state };
      lastPublishedKey = '';
    },
    get stopped() {
      return stopped;
    },
  };

  return channel;
}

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
