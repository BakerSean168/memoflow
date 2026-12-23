import { describe, expect, it } from 'vitest';
import {
  createMobileT3Channel,
  MOBILE_T3_RPC_METHODS,
  MOBILE_T3_SECRET_QUERY_PARAMS,
  type MobileT3Channel,
  type MobileT3ChannelOptions,
  type MobileT3RpcSessionFactory,
  type MobileT3RpcSessionLike,
} from './channel';
import {
  MOBILE_T3_CAPABILITIES_QUERY_PARAM,
  MOBILE_T3_CLIENT_CAPABILITIES,
  MOBILE_T3_ORCHESTRATION_PROTOCOL_VERSION,
  MOBILE_T3_PROTOCOL_QUERY_PARAM,
  MOBILE_T3_TICKET_QUERY_PARAM,
  type MobileT3SessionBinding,
  type MobileT3SessionPort,
  type MobileT3SessionValidationResult,
} from './session-port';
import type { PairingBinding } from '@memoflow/app-vue/web-core';
import {
  MOBILE_T3_ACTION_ERROR_MESSAGES,
  MOBILE_T3_READ_SCOPE,
  MOBILE_T3_USER_INPUT_DESKTOP_HINT,
} from './channel-types';

const BINDING: PairingBinding = {
  baseUrl: 'http://192.168.1.20:4001',
  environmentId: 'env-123',
  identityId: 'identity-a',
  profileId: 'profile-a',
  grantId: 'grant-a',
  label: 'My Desktop',
};
const TICKET = 'rpc-ticket-secret-7788';
const SOCKET_BASE = 'ws://192.168.1.20:4001/ws';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Push-based async stream used by fake subscribeShell/subscribeThread. */
interface PushStream<T> {
  readonly iterable: AsyncIterable<T>;
  push(item: T): void;
  end(): void;
  fail(error: unknown): void;
}

function pushStream<T>(): PushStream<T> {
  const items: T[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  let failure: { readonly error: unknown } | null = null;
  const notify = () => {
    wake?.();
    wake = null;
  };
  return {
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          async next(): Promise<IteratorResult<T>> {
            for (;;) {
              if (items.length > 0) return { value: items.shift()!, done: false };
              if (failure !== null) throw failure.error;
              if (ended) return { value: undefined as unknown as T, done: true };
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
          },
        };
      },
    },
    push(item) {
      items.push(item);
      notify();
    },
    end() {
      ended = true;
      notify();
    },
    fail(error) {
      failure = { error };
      notify();
    },
  };
}

interface FakeSession {
  readonly session: MobileT3RpcSessionLike;
  readonly shellCalls: Array<Record<string, unknown>>;
  readonly threadCalls: Array<Record<string, unknown>>;
  readonly dispatchCalls: Array<Record<string, unknown>>;
  readonly shell: PushStream<unknown>;
  readonly threads: Record<string, PushStream<unknown>>;
  readonly ready: Deferred<unknown>;
  readonly initialConfig: Deferred<unknown>;
  /** What the fake `orchestration.dispatchCommand` resolves to (default `{ sequence: 1 }`). */
  dispatchResult: unknown;
  /** When set, `orchestration.dispatchCommand` rejects with this value. */
  dispatchError: unknown;
  /** When set, dispatch waits for this promise before settling. */
  dispatchGate: Promise<void> | null;
  closed: boolean;
}

function createFakeSession(): FakeSession {
  const shellCalls: Array<Record<string, unknown>> = [];
  const threadCalls: Array<Record<string, unknown>> = [];
  const dispatchCalls: Array<Record<string, unknown>> = [];
  const shell = pushStream<unknown>();
  const threads: Record<string, PushStream<unknown>> = {};
  const ready = deferred<unknown>();
  const initialConfig = deferred<unknown>();
  const state: {
    dispatchResult: unknown;
    dispatchError: unknown;
    dispatchGate: Promise<void> | null;
  } = { dispatchResult: { sequence: 1 }, dispatchError: null, dispatchGate: null };
  const fake: FakeSession = {
    session: {
      ready: ready.promise,
      initialConfig: initialConfig.promise,
      client: {
        'orchestration.subscribeShell': (input) => {
          shellCalls.push(input);
          return shell.iterable;
        },
        'orchestration.subscribeThread': (input) => {
          threadCalls.push(input);
          const threadId = String(input.threadId);
          threads[threadId] ??= pushStream<unknown>();
          return threads[threadId].iterable;
        },
        'orchestration.dispatchCommand': async (command) => {
          dispatchCalls.push(command as Record<string, unknown>);
          if (state.dispatchGate) await state.dispatchGate;
          if (state.dispatchError) throw state.dispatchError;
          return state.dispatchResult;
        },
      },
      close: async () => {
        fake.closed = true;
      },
    },
    shellCalls,
    threadCalls,
    dispatchCalls,
    shell,
    threads,
    ready,
    initialConfig,
    get dispatchResult() {
      return state.dispatchResult;
    },
    set dispatchResult(value: unknown) {
      state.dispatchResult = value;
    },
    get dispatchError() {
      return state.dispatchError;
    },
    set dispatchError(value: unknown) {
      state.dispatchError = value;
    },
    get dispatchGate() {
      return state.dispatchGate;
    },
    set dispatchGate(value: Promise<void> | null) {
      state.dispatchGate = value;
    },
    closed: false,
  };
  return fake;
}

interface FakePortOptions {
  readonly operateValidation?: MobileT3SessionValidationResult;
  readonly binding?: MobileT3SessionBinding | null;
  readonly scopes?: readonly string[];
  readonly validation?: MobileT3SessionValidationResult;
  readonly ticket?: string;
  readonly socketUrl?: string;
  readonly failBinding?: boolean;
  readonly failTicket?: boolean;
}

function createFakePort(options: FakePortOptions = {}) {
  const calls: Array<Record<string, unknown>> = [];
  const binding =
    options.binding === undefined ? { binding: BINDING, generation: 1 } : options.binding;
  const port: MobileT3SessionPort = {
    async getBinding() {
      calls.push({ method: 'getBinding' });
      if (options.failBinding) throw new Error('storage unavailable');
      return binding;
    },
    async getScopes(input) {
      calls.push({ method: 'getScopes', input });
      return options.scopes ?? [MOBILE_T3_READ_SCOPE];
    },
    async validateSession(input) {
      calls.push({ method: 'validateSession', input });
      return options.validation ?? { valid: true, hasReadScope: true };
    },
    async requestRpcTicket(input) {
      calls.push({ method: 'requestRpcTicket', input });
      if (options.failTicket) throw new Error('ticket denied');
      return { ticket: options.ticket ?? TICKET, expiresAt: '2027-01-01T00:00:00.000Z' };
    },
    async getRpcSocketUrl(input) {
      calls.push({ method: 'getRpcSocketUrl', input });
      return options.socketUrl ?? SOCKET_BASE;
    },
    async requireOperateSession(input) {
      calls.push({ method: 'requireOperateSession', input });
      return (
        options.operateValidation ?? {
          valid: true,
          hasReadScope: true,
          hasOperateScope: true,
        }
      );
    },
    invalidate() {
      calls.push({ method: 'invalidate' });
    },
  };
  return { port, calls };
}

class FakeSocket {
  readonly url: string;
  constructor(url: string) {
    this.url = url;
  }
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function waitFor(
  predicate: () => boolean,
  label = 'condition',
  timeoutMs = 2000,
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await flush();
  }
}

function harness(options: {
  readonly port?: ReturnType<typeof createFakePort>;
  readonly sessions?: FakeSession[];
  readonly channel?: Partial<MobileT3ChannelOptions>;
}) {
  const port = options.port ?? createFakePort();
  const sessions = options.sessions ?? [createFakeSession()];
  const connectCalls: Array<Record<string, unknown>> = [];
  let nextSession = 0;
  const sessionFactory: MobileT3RpcSessionFactory = {
    async connect(input) {
      connectCalls.push({ ...input });
      const session = sessions[nextSession];
      if (session === undefined) throw new Error('no fake session');
      nextSession += 1;
      return session.session;
    },
  };
  const socketClass = class {
    readonly url: string;
    constructor(url: string) {
      this.url = url;
    }
  };
  const channel = createMobileT3Channel({
    sessionPort: port.port,
    sessionFactory,
    createWebSocketConstructor: () => socketClass as never,
    ...options.channel,
  });
  return { channel, port, sessions, connectCalls };
}

const SNAPSHOT_ITEM = (sequence = 3) => ({
  kind: 'snapshot',
  snapshot: {
    snapshotSequence: sequence,
    threads: [
      {
        id: 'thread-1',
        projectId: 'project-1',
        title: 'First thread',
        status: 'idle',
        updatedAt: '2026-01-01T00:00:00.000Z',
        branch: null,
      },
    ],
  },
});

async function startOnline(h: ReturnType<typeof harness>, sequence = 3): Promise<FakeSession> {
  const session = h.sessions[0]!;
  // Resolve ready/initialConfig immediately: the channel then awaits the
  // subscribeShell stream, so the snapshot is queued right after start().
  session.ready.resolve(undefined);
  session.initialConfig.resolve({ environment: { environmentId: 'env-123' } });
  const started = h.channel.start();
  session.shell.push(SNAPSHOT_ITEM(sequence));
  await started;
  await waitFor(() => h.channel.getSnapshot().state === 'online', 'online state');
  return session;
}

describe('mobile T3 RPC channel connection flow', () => {
  it('runs ready/initialConfig -> subscribeShell({}) -> online and builds the ticket URL', async () => {
    const h = harness({});
    const session = h.sessions[0]!;
    const events: string[] = [];
    h.channel.subscribe((event) => events.push(event.snapshot.state));

    // ready/initialConfig resolve first; the channel then calls subscribeShell
    // and awaits its stream, so the snapshot is queued right after start().
    session.ready.resolve(undefined);
    session.initialConfig.resolve({ environment: { environmentId: 'env-from-config' } });
    const started = h.channel.start();
    session.shell.push(SNAPSHOT_ITEM(3));
    await started;
    expect(session.shellCalls).toEqual([{}]);
    expect(session.threadCalls).toEqual([]);
    await waitFor(() => h.channel.getSnapshot().state === 'online', 'online');
    expect(h.channel.getSnapshot().state).toBe('online');

    const snapshot = h.channel.getSnapshot();
    expect(snapshot.environmentId).toBe('env-from-config');
    expect(snapshot.generation).toBe(1);
    expect(snapshot.threads).toEqual([
      {
        id: 'thread-1',
        projectId: 'project-1',
        title: 'First thread',
        status: 'idle',
        updatedAt: '2026-01-01T00:00:00.000Z',
        branch: null,
      },
    ]);
    expect(snapshot.threadsLoaded).toBe(true);
    expect(events).toContain('online');

    // Socket URL carries the fixed protocol params and the fresh RPC ticket.
    expect(h.connectCalls).toHaveLength(1);
    const connectInput = h.connectCalls[0]!;
    const url = new URL(String(connectInput.socketUrl));
    expect(url.searchParams.get(MOBILE_T3_PROTOCOL_QUERY_PARAM)).toBe(
      MOBILE_T3_ORCHESTRATION_PROTOCOL_VERSION,
    );
    expect(url.searchParams.get(MOBILE_T3_CAPABILITIES_QUERY_PARAM)).toBe(
      MOBILE_T3_CLIENT_CAPABILITIES,
    );
    expect(url.searchParams.get(MOBILE_T3_TICKET_QUERY_PARAM)).toBe(TICKET);
    expect(connectInput.environmentId).toBe('env-123');
    expect(connectInput.label).toBe('My Desktop');

    // Session port call order: binding -> validate -> ticket -> socket URL.
    expect(h.port.calls.map((call) => call.method)).toEqual([
      'getBinding',
      'getScopes',
      'validateSession',
      'requestRpcTicket',
      'getRpcSocketUrl',
    ]);
    expect(h.port.calls[2]?.input).toMatchObject({ scopes: ['orchestration:read'], generation: 1 });
    expect(h.port.calls[3]?.input).toMatchObject({ use: 'rpc', generation: 1 });

    await h.channel.stop();
  });

  it('never sends afterSequence on connect or reconnect (fresh snapshot each time)', async () => {
    const first = createFakeSession();
    const second = createFakeSession();
    const h = harness({ sessions: [first, second] });
    await startOnline(h);
    first.shell.push({ kind: 'synchronized' });
    second.ready.resolve(undefined);
    second.initialConfig.resolve({});
    await h.channel.reconnect();
    second.shell.push(SNAPSHOT_ITEM(1));
    await waitFor(() => h.channel.getSnapshot().state === 'online', 'second online');
    expect(first.shellCalls[0]).toEqual({});
    expect(second.shellCalls[0]).toEqual({});
    expect(
      h.port.calls.filter((call) => call.method === 'requestRpcTicket').map((call) => call.input),
    ).toEqual([
      expect.objectContaining({ generation: 1, use: 'rpc' }),
      expect.objectContaining({ generation: 2, use: 'rpc' }),
    ]);
    expect(h.channel.getSnapshot().generation).toBe(2);
    await h.channel.stop();
  });

  it('selects a thread with the exact subscribeThread input shape', async () => {
    const h = harness({});
    const session = await startOnline(h);
    await h.channel.selectThread('thread-1');
    await waitFor(() => session.threadCalls.length === 1, 'subscribeThread call');
    expect(session.threadCalls).toEqual([{ threadId: 'thread-1' }]);

    session.threads['thread-1']!.push({
      kind: 'snapshot',
      snapshotSequence: 4,
      projection: { thread: { id: 'thread-1' } },
    });
    await waitFor(
      () => h.channel.getSnapshot().selectedThread?.status === 'snapshot',
      'thread snapshot',
    );
    expect(h.channel.getSnapshot().selectedThread).toMatchObject({
      threadId: 'thread-1',
      sequence: 4,
    });

    // Switching threads re-subscribes and resets the previous view.
    await h.channel.selectThread('thread-2');
    await waitFor(() => session.threadCalls.length === 2, 'second subscribeThread');
    expect(session.threadCalls[1]).toEqual({ threadId: 'thread-2' });
    expect(h.channel.getSnapshot().selectedThread).toMatchObject({
      threadId: 'thread-2',
      status: 'loading',
      projection: null,
    });
    await h.channel.stop();
  });

  it('stays offline and reports scope-missing when orchestration:read is absent', async () => {
    // The port reports the session as valid but its scope list lacks the
    // read scope; the channel still denies by scope check.
    const port = createFakePort({
      scopes: ['orchestration:operate'],
      validation: { valid: true, hasReadScope: true },
    });
    const h = harness({ port });
    await h.channel.start();
    expect(h.channel.getSnapshot().state).toBe('error');
    expect(h.channel.getSnapshot().error).toMatchObject({ code: 'scope-missing' });
    expect(h.connectCalls).toHaveLength(0);
    expect(h.sessions[0]!.shellCalls).toHaveLength(0);
    await h.channel.stop();
  });

  it('reports session-unavailable without calling the ticket endpoint when unpaired', async () => {
    const port = createFakePort({ binding: null });
    const h = harness({ port });
    await h.channel.start();
    expect(h.channel.getSnapshot().error?.code).toBe('session-unavailable');
    expect(h.port.calls.map((call) => call.method)).toEqual(['getBinding']);
    await h.channel.stop();
  });
});

describe('mobile T3 RPC channel streaming merge', () => {
  it('merges streaming shell updates and text-delta thread items into read state', async () => {
    const h = harness({});
    const session = await startOnline(h, 5);
    session.shell.push({
      kind: 'thread.patched',
      sequence: 6,
      location: 'active',
      threadId: 'thread-1',
      patch: { title: 'Streaming title', status: 'running' },
    });
    await waitFor(() => h.channel.getSnapshot().threads[0]?.title === 'Streaming title');

    await h.channel.selectThread('thread-1');
    await waitFor(() => session.threadCalls.length === 1);
    const thread = session.threads['thread-1']!;
    thread.push({
      kind: 'snapshot',
      snapshotSequence: 7,
      projection: { thread: { id: 'thread-1' }, turnItems: [] },
    });
    thread.push({
      kind: 'text-delta',
      sequence: 8,
      target: 'agent_message',
      id: 'item-1',
      offset: 0,
      chunk: 'Hel',
    });
    thread.push({
      kind: 'text-delta',
      sequence: 9,
      target: 'agent_message',
      id: 'item-1',
      offset: 3,
      chunk: 'lo!',
      done: true,
    });
    await waitFor(
      () =>
        ((
          h.channel.getSnapshot().selectedThread?.projection as {
            turnItems: Array<{ content?: string }>;
          }
        )?.turnItems[0]?.content ?? '') === 'Hello!',
      'streamed content',
    );
    const selected = h.channel.getSnapshot().selectedThread!;
    expect(selected.status).toBe('live');
    expect(selected.sequence).toBe(9);
    expect(
      (selected.projection as { turnItems: Array<Record<string, unknown>> }).turnItems[0],
    ).toMatchObject({ content: 'Hello!', streaming: false });
    await h.channel.stop();
  });

  it('drops late frames arriving from a previous generation after reconnect', async () => {
    const first = createFakeSession();
    const second = createFakeSession();
    const h = harness({ sessions: [first, second] });
    await startOnline(h, 3);
    await h.channel.selectThread('thread-1');
    await waitFor(() => first.threadCalls.length === 1);
    first.threads['thread-1']!.push({
      kind: 'snapshot',
      snapshotSequence: 1,
      projection: { thread: { id: 'thread-1', title: 'old' } },
    });
    await waitFor(() => h.channel.getSnapshot().selectedThread?.status === 'snapshot');

    // Reconnect starts generation 2; old stream is aborted and may still push.
    second.ready.resolve(undefined);
    second.initialConfig.resolve({});
    await h.channel.reconnect();
    second.shell.push(SNAPSHOT_ITEM(1));
    await waitFor(
      () => h.channel.getSnapshot().generation === 2 && h.channel.getSnapshot().state === 'online',
    );
    await waitFor(() => second.threadCalls.length === 1, 'resubscribe selected thread');
    second.threads['thread-1']!.push({
      kind: 'snapshot',
      snapshotSequence: 2,
      projection: { thread: { id: 'thread-1', title: 'new' } },
    });
    await waitFor(
      () =>
        (h.channel.getSnapshot().selectedThread?.projection as { thread?: { title?: string } })
          ?.thread?.title === 'new',
    );

    first.threads['thread-1']!.push({
      kind: 'text-delta',
      sequence: 99,
      target: 'agent_message',
      id: 'stale-item',
      offset: 0,
      chunk: 'STALE',
    });
    first.shell.push({
      kind: 'thread.removed',
      sequence: 50,
      location: 'active',
      threadId: 'thread-1',
    });
    await flush();
    await flush();
    expect(
      (h.channel.getSnapshot().selectedThread?.projection as { thread?: { title?: string } })
        ?.thread?.title,
    ).toBe('new');
    expect(h.channel.getSnapshot().threads.map((thread) => thread.id)).toEqual(['thread-1']);
    await h.channel.stop();
  });
});

describe('mobile T3 RPC channel cleanup and secrets', () => {
  it('stop releases listeners, subscriptions and ignores late frames', async () => {
    const h = harness({});
    const seen: string[] = [];
    const unsubscribe = h.channel.subscribe((event) => seen.push(event.snapshot.state));
    const session = await startOnline(h);
    expect(seen.length).toBeGreaterThan(0);
    const countBeforeStop = seen.length;

    await h.channel.stop();
    expect(h.channel.stopped).toBe(true);
    expect(h.channel.getSnapshot().state).toBe('disconnected');
    expect(h.channel.getSnapshot().threads).toEqual([]);

    // Late frames from the stopped connection are ignored.
    session.shell.push(SNAPSHOT_ITEM(99));
    session.shell.push({
      kind: 'thread.removed',
      sequence: 100,
      location: 'active',
      threadId: 'thread-1',
    });
    await flush();
    expect(seen.length).toBe(countBeforeStop);
    expect(h.channel.getSnapshot().threads).toEqual([]);

    unsubscribe();
    await h.channel.stop();
    expect(h.channel.getSnapshot().state).toBe('disconnected');
  });

  it('keeps tickets, access tokens and URL queries out of errors and snapshots', async () => {
    const port = createFakePort({ failTicket: true });
    const h = harness({ port });
    await h.channel.start();
    const snapshot = h.channel.getSnapshot();
    expect(snapshot.state).toBe('error');
    expect(snapshot.error).toEqual({
      code: 'session-unavailable',
      message: 'The desktop pairing session is unavailable.',
    });
    const serialized = JSON.stringify(snapshot);
    for (const secret of [TICKET, 'wsTicket=', 'accessToken', '?', SOCKET_BASE]) {
      expect(serialized).not.toContain(secret);
    }
    await h.channel.stop();
  });

  it('redacts connection-facing errors even when the transport throws a ticket URL', async () => {
    const sessions = [createFakeSession()];
    const port = createFakePort();
    const channel = createMobileT3Channel({
      sessionPort: port.port,
      sessionFactory: {
        async connect() {
          throw new Error(
            `failed to open ${SOCKET_BASE}?wsTicket=${TICKET}&orchestrationProtocol=2`,
          );
        },
      },
      createWebSocketConstructor: () => FakeSocket as never,
    });
    await channel.start();
    const snapshot = channel.getSnapshot();
    expect(snapshot.error?.code).toBe('connect-failed');
    expect(snapshot.error?.message).toBe('Could not connect to the desktop T3 channel.');
    const serialized = JSON.stringify(snapshot);
    for (const needle of [TICKET, 'wsTicket', 'secret', '?']) {
      expect(serialized).not.toContain(needle);
    }
    for (const param of MOBILE_T3_SECRET_QUERY_PARAMS) {
      expect(serialized).not.toContain(param);
    }
    void sessions;
    await channel.stop();
  });

  it('keeps the generic RPC client private and only exposes the whitelisted write methods', async () => {
    expect(Object.keys(MOBILE_T3_RPC_METHODS).sort()).toEqual([
      'dispatchCommand',
      'subscribeShell',
      'subscribeThread',
    ]);

    // Drive a full connect + select and assert no dispatch happened until a
    // whitelisted command method is called.
    const invoked: string[] = [];
    const session = createFakeSession();
    const proxyClient = new Proxy(session.session.client as object, {
      get(target, property: string) {
        const original = (target as Record<string, unknown>)[property];
        if (typeof original === 'function') {
          invoked.push(property);
          return original;
        }
        return original;
      },
    });
    const port = createFakePort();
    const channel: MobileT3Channel = createMobileT3Channel({
      sessionPort: port.port,
      sessionFactory: {
        async connect() {
          return { ...session.session, client: proxyClient as MobileT3RpcSessionLike['client'] };
        },
      },
      createWebSocketConstructor: () => FakeSocket as never,
    });

    session.ready.resolve(undefined);
    session.initialConfig.resolve({});
    const started = channel.start();
    session.shell.push(SNAPSHOT_ITEM(1));
    await started;
    await waitFor(() => channel.getSnapshot().state === 'online');
    await channel.selectThread('thread-1');
    await waitFor(() => session.threadCalls.length === 1);

    expect(invoked.sort()).toEqual([
      'orchestration.subscribeShell',
      'orchestration.subscribeThread',
    ]);
    expect(invoked).not.toContain('orchestration.dispatchCommand');
    // The private dispatchCommand helper is not part of the public surface.
    expect(typeof (channel as unknown as Record<string, unknown>).dispatchCommand).toBe(
      'undefined',
    );
    expect(Object.keys(channel).sort()).toEqual(
      expect.arrayContaining([
        'getSnapshot',
        'subscribe',
        'start',
        'selectThread',
        'reconnect',
        'stop',
        'sendMessage',
        'respondToApproval',
      ]),
    );
    await channel.stop();
  });
});
describe('mobile T3 channel whitelisted writes (C-a-3b)', () => {
  const approvalProjection = (status: 'pending' | 'resolved' | 'expired' | 'cancelled') => ({
    thread: { id: 'thread-1' },
    runs: [],
    runtimeRequests: [
      {
        id: 'req-1',
        kind: 'tool_call',
        status,
        responseCapability: { type: 'live' },
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    ],
    turnItems: [
      {
        id: 'item-1',
        type: 'approval_request',
        requestId: 'req-1',
        prompt: 'Run npm test',
        reason: 'tool',
        appName: 'shell',
      },
    ],
  });
  const userInputProjection = () => ({
    thread: { id: 'thread-1' },
    runs: [],
    runtimeRequests: [
      {
        id: 'req-q',
        kind: 'user_input',
        status: 'pending',
        responseCapability: { type: 'live' },
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    ],
    turnItems: [
      {
        id: 'item-q',
        type: 'user_input_request',
        requestId: 'req-q',
        questions: [{ id: 'q1', question: 'Which branch?' }],
      },
    ],
  });

  async function onlineThread(h: ReturnType<typeof harness>) {
    const session = await startOnline(h, 3);
    await h.channel.selectThread('thread-1');
    await waitFor(() => session.threadCalls.length === 1, 'subscribeThread');
    return session;
  }

  it('sends plain text with exact message.dispatch fields and start_immediately on an idle thread', async () => {
    const h = harness({});
    const session = await onlineThread(h);
    const result = await h.channel.sendMessage('thread-1', 'hello mobile');
    expect(result.ok).toBe(true);
    expect(session.dispatchCalls).toHaveLength(1);
    const command = session.dispatchCalls[0]!;
    expect(Object.keys(command).sort()).toEqual([
      'attachments',
      'commandId',
      'dispatchMode',
      'messageId',
      'text',
      'threadId',
      'type',
    ]);
    expect(command).toMatchObject({
      type: 'message.dispatch',
      threadId: 'thread-1',
      text: 'hello mobile',
      attachments: [],
      dispatchMode: { type: 'start_immediately' },
    });
    expect(command.commandId).toBeTypeOf('string');
    expect(command.messageId).toBeTypeOf('string');
    for (const forbidden of [
      'runtimeMode',
      'modelSelection',
      'permissions',
      'permissionOverride',
      'workspaceStrategy',
      'provider',
      'createdBy',
      'creationSource',
      'deliveryIntent',
    ]) {
      expect(command).not.toHaveProperty(forbidden);
    }
    await h.channel.stop();
  });

  it('uses queue_after_active while the thread is active', async () => {
    const h = harness({});
    const session = await onlineThread(h);
    // Thread active per shell status.
    session.shell.push({
      kind: 'thread.patched',
      sequence: 4,
      location: 'active',
      threadId: 'thread-1',
      patch: { status: 'running' },
    });
    await waitFor(() => h.channel.getSnapshot().threads[0]?.status === 'running');
    const result = await h.channel.sendMessage('thread-1', 'queued');
    expect(result.ok).toBe(true);
    expect(session.dispatchCalls[0]?.dispatchMode).toEqual({ type: 'queue_after_active' });
    await h.channel.stop();
  });

  it('refuses sends when offline, without a thread, with empty text or without operate permission', async () => {
    const h = harness({});
    // Not started / offline.
    const offline = await h.channel.sendMessage('thread-1', 'hi');
    expect(offline).toMatchObject({ ok: false, error: { code: 'desktop-offline' } });
    expect(JSON.stringify(offline)).not.toContain('Thread');

    const session = await onlineThread(h);
    const noThread = await h.channel.sendMessage('', 'hi');
    expect(noThread).toMatchObject({ ok: false, error: { code: 'send-failed' } });
    const blank = await h.channel.sendMessage('thread-1', '   ');
    expect(blank).toMatchObject({ ok: false, error: { code: 'send-failed' } });
    expect(session.dispatchCalls).toHaveLength(0);

    // Legacy read-only pairing: requireOperateSession reports no operate scope.
    const legacyPort = createFakePort({
      operateValidation: { valid: true, hasReadScope: true, hasOperateScope: false },
    });
    const legacy = harness({ port: legacyPort });
    await onlineThread(legacy);
    const denied = await legacy.channel.sendMessage('thread-1', 'hi');
    expect(denied).toMatchObject({
      ok: false,
      error: {
        code: 'permission-insufficient',
        message: MOBILE_T3_ACTION_ERROR_MESSAGES['permission-insufficient'],
      },
    });
    expect(legacy.sessions[0]!.dispatchCalls).toHaveLength(0);
    expect(legacy.channel.getSnapshot().lastActionError?.code).toBe('permission-insufficient');
    await h.channel.stop();
    await legacy.channel.stop();
  });

  it('rejects approval decisions outside accept/decline and forged/expired/handled requests', async () => {
    const h = harness({});
    const session = await onlineThread(h);
    session.threads['thread-1']!.push({
      kind: 'snapshot',
      snapshotSequence: 1,
      projection: approvalProjection('pending'),
    });
    await waitFor(() => h.channel.getSnapshot().pendingRequests?.approvals.length === 1);
    expect(h.channel.getSnapshot().pendingRequests?.approvals[0]).toMatchObject({
      requestId: 'req-1',
      requestKind: 'tool_call',
      canRespond: true,
      responseCapability: 'live',
    });

    // acceptAlways / acceptForSession / fullAccessOverride are not represented as decisions.
    const always = await h.channel.respondToApproval('thread-1', 'req-1', 'acceptAlways' as never);
    expect(always).toMatchObject({ ok: false, error: { code: 'permission-insufficient' } });
    expect(session.dispatchCalls).toHaveLength(0);

    // Forged request id is refused as expired.
    const forged = await h.channel.respondToApproval('thread-1', 'req-forged', 'accept');
    expect(forged).toMatchObject({ ok: false, error: { code: 'approval-expired' } });
    expect(session.dispatchCalls).toHaveLength(0);

    // Resolved (handled on another device) request is reported as handled.
    session.threads['thread-1']!.push({
      kind: 'snapshot',
      snapshotSequence: 2,
      projection: approvalProjection('resolved'),
    });
    await waitFor(() => h.channel.getSnapshot().pendingRequests?.approvals.length === 0);
    const handled = await h.channel.respondToApproval('thread-1', 'req-1', 'accept');
    expect(handled).toMatchObject({ ok: false, error: { code: 'approval-already-handled' } });

    // Expired request.
    session.threads['thread-1']!.push({
      kind: 'snapshot',
      snapshotSequence: 3,
      projection: approvalProjection('expired'),
    });
    await waitFor(() => h.channel.getSnapshot().selectedThread?.sequence === 3);
    const expired = await h.channel.respondToApproval('thread-1', 'req-1', 'decline');
    expect(expired).toMatchObject({ ok: false, error: { code: 'approval-expired' } });
    expect(session.dispatchCalls).toHaveLength(0);
    await h.channel.stop();
  });

  it('dispatches one exact runtime-request.respond command for a live pending approval', async () => {
    const h = harness({});
    const session = await onlineThread(h);
    session.threads['thread-1']!.push({
      kind: 'snapshot',
      snapshotSequence: 1,
      projection: approvalProjection('pending'),
    });
    await waitFor(() => h.channel.getSnapshot().pendingRequests?.approvals.length === 1);
    const result = await h.channel.respondToApproval('thread-1', 'req-1', 'accept');
    expect(result.ok).toBe(true);
    expect(session.dispatchCalls).toHaveLength(1);
    const command = session.dispatchCalls[0]!;
    expect(Object.keys(command).sort()).toEqual([
      'commandId',
      'decision',
      'requestId',
      'threadId',
      'type',
    ]);
    expect(command).toMatchObject({
      type: 'runtime-request.respond',
      threadId: 'thread-1',
      requestId: 'req-1',
      decision: 'accept',
    });
    for (const forbidden of [
      'answers',
      'acceptAlways',
      'acceptForSession',
      'fullAccessOverride',
      'feedback',
    ]) {
      expect(command).not.toHaveProperty(forbidden);
    }
    await h.channel.stop();
  });

  it('shows user_input as a desktop-only hint and never as an answerable approval', async () => {
    const h = harness({});
    const session = await onlineThread(h);
    session.threads['thread-1']!.push({
      kind: 'snapshot',
      snapshotSequence: 1,
      projection: userInputProjection(),
    });
    await waitFor(() => h.channel.getSnapshot().pendingRequests?.userInputs.length === 1);
    const pending = h.channel.getSnapshot().pendingRequests!;
    expect(pending.approvals).toEqual([]);
    expect(pending.userInputs[0]).toMatchObject({
      requestId: 'req-q',
      desktopHint: MOBILE_T3_USER_INPUT_DESKTOP_HINT,
    });
    const attempt = await h.channel.respondToApproval('thread-1', 'req-q', 'accept');
    expect(attempt).toMatchObject({ ok: false, error: { code: 'permission-insufficient' } });
    expect(session.dispatchCalls).toHaveLength(0);
    await h.channel.stop();
  });

  it('dispatches only once for rapid repeated send taps and blocks duplicate submit while in flight', async () => {
    const h = harness({});
    const session = await onlineThread(h);
    const gate = deferred<void>();
    session.dispatchGate = gate.promise;
    const first = h.channel.sendMessage('thread-1', 'once');
    // Wait until the first send is actually in flight at the dispatch seam.
    await waitFor(() => session.dispatchCalls.length === 1, 'first dispatch');
    const duplicate = await h.channel.sendMessage('thread-1', 'once');
    expect(duplicate).toMatchObject({
      ok: false,
      error: { code: 'result-unknown' },
      retryable: true,
    });
    expect(session.dispatchCalls).toHaveLength(1);
    gate.resolve();
    expect(await first).toMatchObject({ ok: true });
    expect(session.dispatchCalls).toHaveLength(1);
    await h.channel.stop();
  });

  it('keeps the id group on an unknown send outcome and reuses it only on explicit retry', async () => {
    const h = harness({});
    const session = await onlineThread(h);
    session.dispatchError = { _tag: 'RpcClientError', reason: 'transport' };
    const lost = await h.channel.sendMessage('thread-1', 'hello');
    expect(lost).toMatchObject({
      ok: false,
      error: {
        code: 'result-unknown',
        message: MOBILE_T3_ACTION_ERROR_MESSAGES['result-unknown'],
      },
      retryable: true,
    });
    expect(session.dispatchCalls).toHaveLength(1);
    const firstCommand = session.dispatchCalls[0]!;

    // Auto normalization never resends; only the explicit retry reuses the ids.
    session.dispatchError = null;
    const retried = await h.channel.sendMessage('thread-1', 'hello', { retry: true });
    expect(retried).toMatchObject({ ok: true });
    expect(session.dispatchCalls).toHaveLength(2);
    expect(session.dispatchCalls[1]!.commandId).toBe(firstCommand.commandId);
    expect(session.dispatchCalls[1]!.messageId).toBe(firstCommand.messageId);

    // A brand new message gets a fresh id group.
    await h.channel.sendMessage('thread-1', 'another');
    expect(session.dispatchCalls).toHaveLength(3);
    expect(session.dispatchCalls[2]!.commandId).not.toBe(firstCommand.commandId);
    expect(session.dispatchCalls[2]!.messageId).not.toBe(firstCommand.messageId);
    await h.channel.stop();
  });

  it('does not resend an approval whose outcome is unknown, and never flips the decision', async () => {
    const h = harness({});
    const session = await onlineThread(h);
    session.threads['thread-1']!.push({
      kind: 'snapshot',
      snapshotSequence: 1,
      projection: approvalProjection('pending'),
    });
    await waitFor(() => h.channel.getSnapshot().pendingRequests?.approvals.length === 1);
    session.dispatchError = { _tag: 'RpcClientError', reason: 'transport' };
    const first = await h.channel.respondToApproval('thread-1', 'req-1', 'accept');
    expect(first).toMatchObject({ ok: false, error: { code: 'result-unknown' } });
    session.dispatchError = null;
    const opposite = await h.channel.respondToApproval('thread-1', 'req-1', 'decline');
    expect(opposite).toMatchObject({ ok: false, error: { code: 'result-unknown' } });
    expect(session.dispatchCalls).toHaveLength(1);
    await h.channel.stop();
  });

  it('maps authorization failures and relay rejections to stable error codes without raw text', async () => {
    const port = createFakePort({
      operateValidation: { valid: true, hasReadScope: true, hasOperateScope: true },
    });
    const h = harness({ port });
    const session = await onlineThread(h);
    session.dispatchError = {
      _tag: 'EnvironmentAuthorizationError',
      message: 'token secret-1 denied',
    };
    const denied = await h.channel.sendMessage('thread-1', 'hi');
    expect(denied).toMatchObject({ ok: false, error: { code: 'permission-insufficient' } });
    expect(JSON.stringify(denied)).not.toContain('secret-1');

    session.dispatchError = { _tag: 'RpcClientError', reason: 'transport' };
    const unknown = await h.channel.sendMessage('thread-1', 'hi');
    expect(unknown).toMatchObject({ ok: false, error: { code: 'result-unknown' } });
    expect(JSON.stringify(h.channel.getSnapshot())).not.toContain('transport');

    session.dispatchError = null;
    session.dispatchResult = { sequence: 7 };
    const ok = await h.channel.sendMessage('thread-1', 'hi');
    expect(ok).toMatchObject({ ok: true, sequence: 7 });
    expect(h.channel.getSnapshot().lastActionError).toBeNull();
    await h.channel.stop();
  });

  it('drops a late write result from a superseded generation and never writes it to the UI', async () => {
    const first = createFakeSession();
    const second = createFakeSession();
    const h = harness({ sessions: [first, second] });
    const session = await onlineThread(h);
    const gate = deferred<void>();
    session.dispatchGate = gate.promise;
    const pendingSend = h.channel.sendMessage('thread-1', 'old generation');
    await waitFor(() => session.dispatchCalls.length === 1);

    // Reconnect bumps to generation 2 before the old send settles.
    second.ready.resolve(undefined);
    second.initialConfig.resolve({});
    await h.channel.reconnect();
    second.shell.push(SNAPSHOT_ITEM(1));
    await waitFor(
      () => h.channel.getSnapshot().generation === 2 && h.channel.getSnapshot().state === 'online',
    );
    gate.resolve();
    const late = await pendingSend;
    expect(late).toMatchObject({ ok: false, error: { code: 'authorization-invalid' } });
    expect(h.channel.getSnapshot().lastActionError?.code).toBe('authorization-invalid');
    expect(second.dispatchCalls).toHaveLength(0);
    await h.channel.stop();
  });

  it('reuses approval projection from snapshot and incremental runtime-request events', async () => {
    const h = harness({});
    const session = await onlineThread(h);
    session.threads['thread-1']!.push({
      kind: 'snapshot',
      snapshotSequence: 4,
      projection: approvalProjection('pending'),
    });
    await waitFor(() => h.channel.getSnapshot().pendingRequests?.approvals.length === 1);
    session.threads['thread-1']!.push({
      kind: 'event',
      sequence: 5,
      event: {
        type: 'runtime-request.updated',
        payload: {
          id: 'req-1',
          kind: 'tool_call',
          status: 'resolved',
          responseCapability: { type: 'live' },
          createdAt: '2026-12-23T00:00:00.000Z',
        },
      },
    });
    await waitFor(() => h.channel.getSnapshot().pendingRequests?.approvals.length === 0);
    expect(h.channel.getSnapshot().selectedThread?.sequence).toBe(5);
    await h.channel.stop();
  });
});
