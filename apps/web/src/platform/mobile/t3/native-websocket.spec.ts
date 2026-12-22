import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createNativeWebSocketConstructor,
  redactUrlForLogging,
  sanitizeNativeErrorMessage,
  NativeWebSocket,
  NativeWebSocketReadyState,
  resolveNativeSocketBridgeFromCapacitor,
  type NativeSocketBridge,
  type NativeSocketEvent,
  type NativeWebSocketEvent,
} from './native-websocket';
import { createCapacitorSocketBridge } from './socket-bridge';

/**
 * In-memory bridge used to test the facade and the fixed T3 client connection
 * lifecycle without a device or a real network.
 */
class FakeNativeBridge implements NativeSocketBridge {
  readonly calls = { open: [] as unknown[], send: [] as unknown[], close: [] as unknown[] };
  private readonly listeners = new Set<(event: NativeSocketEvent) => void>();
  private readonly opened = new Set<string>();
  private nextSequence = 0;

  readonly behavior: {
    failOpen?: Error;
    failSend?: Error;
    failClose?: Error;
    manualOpen?: boolean;
  };

  constructor(
    options: {
      failOpen?: Error;
      failSend?: Error;
      failClose?: Error;
      manualOpen?: boolean;
    } = {},
  ) {
    this.behavior = options;
  }

  open(input: { connectionId: string; url: string }): Promise<void> {
    this.calls.open.push(input);
    if (this.behavior.failOpen) return Promise.reject(this.behavior.failOpen);
    this.opened.add(input.connectionId);
    if (this.behavior.manualOpen !== true) {
      this.emit({ type: 'open', connectionId: input.connectionId });
    }
    return Promise.resolve();
  }

  send(input: { connectionId: string; text: string }): Promise<void> {
    this.calls.send.push(input);
    if (this.behavior.failSend) return Promise.reject(this.behavior.failSend);
    if (!this.opened.has(input.connectionId)) {
      return Promise.reject(new Error('Connection is not open'));
    }
    const parsed = JSON.parse(input.text) as Record<string, unknown>;
    this.emit({
      type: 'message',
      connectionId: input.connectionId,
      data: JSON.stringify({ reply: parsed, sequence: (this.nextSequence += 1) }),
    });
    return Promise.resolve();
  }

  close(input: { connectionId: string; code?: number }): Promise<void> {
    this.calls.close.push(input);
    if (this.behavior.failClose) return Promise.reject(this.behavior.failClose);
    this.opened.delete(input.connectionId);
    return Promise.resolve();
  }

  subscribe(listener: (event: NativeSocketEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: NativeSocketEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  get openedIds(): string[] {
    return [...this.opened];
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

function nextTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function collectEvents(socket: NativeWebSocket, names: readonly string[]): NativeWebSocketEvent[] {
  const events: NativeWebSocketEvent[] = [];
  for (const name of names) {
    socket.addEventListener(name as 'open', (event) => {
      const webSocketEvent = event as NativeWebSocketEvent;
      events.push(
        webSocketEvent.type === 'error'
          ? { ...webSocketEvent, data: (webSocketEvent as unknown as { message?: string }).message }
          : webSocketEvent,
      );
    });
  }
  return events;
}

describe('NativeWebSocket facade', () => {
  it('opens, receives text and binary frames, sends text, and closes', async () => {
    const bridge = new FakeNativeBridge();
    const socket = new NativeWebSocket('ws://127.0.0.1:4001/ws', bridge, 'conn-1', 1);
    const events = collectEvents(socket, ['open', 'message', 'close']);
    expect(socket.readyState).toBe(NativeWebSocketReadyState.CONNECTING);

    await nextTick();
    expect(socket.readyState).toBe(NativeWebSocketReadyState.OPEN);
    expect(events.map((event) => event.type)).toEqual(['open']);

    bridge.emit({ type: 'message', connectionId: 'conn-1', data: '{"a":1}' });
    bridge.emit({
      type: 'message',
      connectionId: 'conn-1',
      data: globalThis.btoa('hello'),
      isBinary: true,
    });
    expect(events[1]?.data).toBe('{"a":1}');
    expect(events[2]?.data).toBeInstanceOf(Uint8Array);
    expect(Array.from(events[2]?.data as Uint8Array)).toEqual([104, 101, 108, 108, 111]);

    socket.send('{"request":1}');
    await nextTick();
    expect(bridge.calls.send).toEqual([{ connectionId: 'conn-1', text: '{"request":1}' }]);
    expect(
      events.some((event) => event.type === 'message' && String(event.data).includes('reply')),
    ).toBe(true);

    socket.close(1000, 'bye');
    await nextTick();
    expect(bridge.calls.close).toEqual([{ connectionId: 'conn-1', code: 1000 }]);
    expect(socket.readyState).toBe(NativeWebSocketReadyState.CLOSED);
    expect(events[events.length - 1]).toMatchObject({ type: 'close', code: 1000, reason: 'bye' });
  });

  it('forwards frames only to the socket that owns the connection id (dual-connection isolation)', async () => {
    const bridge = new FakeNativeBridge();
    const a = new NativeWebSocket('ws://127.0.0.1:4001/a', bridge, 'conn-a', 1);
    const b = new NativeWebSocket('ws://127.0.0.1:4001/b', bridge, 'conn-b', 2);
    const eventsA = collectEvents(a, ['open', 'message', 'close']);
    const eventsB = collectEvents(b, ['open', 'message', 'close']);
    await nextTick();

    bridge.emit({ type: 'message', connectionId: 'conn-a', data: 'for-a' });
    bridge.emit({ type: 'message', connectionId: 'conn-b', data: 'for-b' });
    bridge.emit({ type: 'message', connectionId: 'conn-a', data: 'for-a-2' });

    expect(eventsA.filter((event) => event.type === 'message').map((event) => event.data)).toEqual([
      'for-a',
      'for-a-2',
    ]);
    expect(eventsB.filter((event) => event.type === 'message').map((event) => event.data)).toEqual([
      'for-b',
    ]);

    // Unknown connection ids never reach either socket.
    bridge.emit({ type: 'message', connectionId: 'conn-unknown', data: 'nobody' });
    expect(eventsA).toHaveLength(3);
    expect(eventsB).toHaveLength(2);
  });

  it('drops late frames and late close/error events after a socket closed', async () => {
    const bridge = new FakeNativeBridge();
    const socket = new NativeWebSocket('ws://127.0.0.1:4001/ws', bridge, 'conn-1', 1);
    const events = collectEvents(socket, ['open', 'message', 'error', 'close']);
    await nextTick();
    socket.close(1000);
    await nextTick();
    expect(socket.readyState).toBe(NativeWebSocketReadyState.CLOSED);
    const countAfterClose = events.length;

    bridge.emit({ type: 'message', connectionId: 'conn-1', data: 'late' });
    bridge.emit({ type: 'error', connectionId: 'conn-1', message: 'late-error' });
    bridge.emit({ type: 'close', connectionId: 'conn-1', code: 1006, reason: 'late' });

    expect(events).toHaveLength(countAfterClose);
    expect(bridge.listenerCount).toBe(0);
  });

  it('rejects send before open and does not forward it to the bridge', () => {
    const bridge = new FakeNativeBridge();
    const socket = new NativeWebSocket('ws://127.0.0.1:4001/ws', bridge, 'conn-1', 1);
    expect(() => socket.send('{"early":true}')).toThrow(/CONNECTING/u);
    expect(bridge.calls.send).toHaveLength(0);
  });

  it('closes a socket that is still CONNECTING and releases its listener', async () => {
    const bridge = new FakeNativeBridge({ manualOpen: true });
    const socket = new NativeWebSocket('ws://127.0.0.1:4001/ws', bridge, 'conn-1', 1);
    const events = collectEvents(socket, ['open', 'message', 'close']);
    await nextTick();
    expect(socket.readyState).toBe(NativeWebSocketReadyState.CONNECTING);
    expect(bridge.calls.open).toHaveLength(1);
    socket.close(1000, 'cancel');
    expect(socket.readyState).toBe(NativeWebSocketReadyState.CLOSED);
    expect(events.map((event) => event.type)).toEqual(['close']);
    expect(bridge.calls.close).toEqual([{ connectionId: 'conn-1', code: 1000 }]);
    // A late native open frame must not revive the closed socket.
    bridge.emit({ type: 'open', connectionId: 'conn-1' });
    expect(events.map((event) => event.type)).toEqual(['close']);
    expect(bridge.listenerCount).toBe(0);
  });

  it('surfaces open failure as error + close without leaking constructor throws', async () => {
    const bridge = new FakeNativeBridge({
      failOpen: new Error('connect failed for ws://127.0.0.1:4001/ws?ticket=secret-ticket-123'),
    });
    const socket = new NativeWebSocket(
      'ws://127.0.0.1:4001/ws?ticket=secret-ticket-123',
      bridge,
      'conn-1',
      1,
    );
    const events = collectEvents(socket, ['open', 'error', 'close']);
    await nextTick();
    expect(socket.readyState).toBe(NativeWebSocketReadyState.CLOSED);
    expect(events.map((event) => event.type)).toEqual(['error', 'close']);
    expect(String(events[0]?.data).includes('secret-ticket-123')).toBe(false);
    expect(String(events[0]?.data)).not.toContain('ticket=');
  });

  it('removes listeners and ignores events after removeEventListener', async () => {
    const bridge = new FakeNativeBridge();
    const socket = new NativeWebSocket('ws://127.0.0.1:4001/ws', bridge, 'conn-1', 1);
    const seen: string[] = [];
    const listener = (event: unknown) => seen.push((event as NativeWebSocketEvent).type);
    socket.addEventListener('message', listener);
    await nextTick();
    bridge.emit({ type: 'message', connectionId: 'conn-1', data: 'one' });
    socket.removeEventListener('message', listener);
    bridge.emit({ type: 'message', connectionId: 'conn-1', data: 'two' });
    expect(seen).toEqual(['message']);
  });
});

describe('error and URL redaction', () => {
  it('redacts query strings from URLs before logging', () => {
    expect(redactUrlForLogging('wss://relay.example.test/ws?ticket=abc&frameParts=1#frag')).toBe(
      'wss://relay.example.test/ws?[redacted]#[redacted]',
    );
    expect(redactUrlForLogging('ws://127.0.0.1:4001/ws')).toBe('ws://127.0.0.1:4001/ws');
    expect(redactUrlForLogging('not-a-url?ticket=abc')).toBe('not-a-url[redacted]');
  });

  it('strips tickets, query values and absolute URLs from native error messages', () => {
    const url = 'wss://relay.example.test/ws?ticket=secret-ticket-123&frameParts=1';
    const sanitized = sanitizeNativeErrorMessage(
      'failed wss://relay.example.test/ws?ticket=secret-ticket-123&frameParts=1: Authorization: Bearer abc-secret-token ticket=secret-ticket-123',
      url,
    );
    expect(sanitized).not.toContain('secret-ticket-123');
    expect(sanitized).not.toContain('abc-secret-token');
    expect(sanitized).toContain('wss://relay.example.test/ws?[redacted]');
  });

  it('never emits the URL query or ticket in error events', async () => {
    const ticket = 'ticket-value-xyz';
    const url = `wss://relay.example.test/ws?ticket=${ticket}`;
    const bridge = new FakeNativeBridge();
    const socket = new NativeWebSocket(url, bridge, 'conn-1', 1);
    const errors: string[] = [];
    socket.addEventListener('error', (event) => {
      errors.push(String((event as unknown as { message?: string }).message));
    });
    await nextTick();
    bridge.emit({
      type: 'error',
      connectionId: 'conn-1',
      message: `native failure at ${url} (ticket=${ticket})`,
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toContain(ticket);
    expect(errors[0]).not.toContain('ticket=');
  });
});

describe('native WebSocket constructor factory', () => {
  it('assigns each connection an isolated id and generation', async () => {
    const bridge = new FakeNativeBridge();
    const Constructor = createNativeWebSocketConstructor({ bridge });
    const first = new Constructor('ws://127.0.0.1:4001/ws');
    const second = new Constructor('ws://127.0.0.1:4001/ws');
    await nextTick();
    expect(first.connectionId).not.toBe(second.connectionId);
    expect(first.generation).toBe(1);
    expect(second.generation).toBe(2);
    expect(first.readyState).toBe(NativeWebSocketReadyState.OPEN);
    expect(second.readyState).toBe(NativeWebSocketReadyState.OPEN);
    first.close();
    await nextTick();
    expect(second.readyState).toBe(NativeWebSocketReadyState.OPEN);
  });

  it('never touches global window.WebSocket', async () => {
    const original = (globalThis as { WebSocket?: unknown }).WebSocket;
    const sentinel = { marker: 'unchanged-global-websocket' };
    (globalThis as { WebSocket?: unknown }).WebSocket = sentinel;
    try {
      const bridge = new FakeNativeBridge();
      const Constructor = createNativeWebSocketConstructor({ bridge });
      const socket = new Constructor('ws://127.0.0.1:4001/ws');
      await nextTick();
      socket.close();
      await nextTick();
      expect((globalThis as { WebSocket?: unknown }).WebSocket).toBe(sentinel);
    } finally {
      if (original === undefined) delete (globalThis as { WebSocket?: unknown }).WebSocket;
      else (globalThis as { WebSocket?: unknown }).WebSocket = original;
    }
  });

  it('is structurally a Socket.WebSocketConstructor and can drive the fixed client lifecycle', async () => {
    const bridge = new FakeNativeBridge();
    const Constructor = createNativeWebSocketConstructor({ bridge });
    const urls: string[] = [];
    const lifecycle: string[] = [];
    const createSocket = (url: string) => {
      urls.push(url);
      const socket = new Constructor(url);
      socket.addEventListener('open', () => lifecycle.push('open'));
      socket.addEventListener('message', () => lifecycle.push('message'));
      socket.addEventListener('close', () => lifecycle.push('close'));
      return socket;
    };
    const socket = createSocket('ws://127.0.0.1:4001/ws?frameParts=1');
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ type: 'Ping' }));
    });
    await nextTick();
    await nextTick();
    await nextTick();
    socket.close(1000, 'done');
    await nextTick();
    expect(urls).toEqual(['ws://127.0.0.1:4001/ws?frameParts=1']);
    expect(lifecycle).toEqual(['open', 'message', 'close']);
    expect(bridge.calls.send).toEqual([
      { connectionId: socket.connectionId, text: '{"type":"Ping"}' },
    ]);
    expect(bridge.calls.close).toEqual([{ connectionId: socket.connectionId, code: 1000 }]);
    expect(bridge.listenerCount).toBe(0);
  });
});

describe('Capacitor bridge adapter', () => {
  it('resolves the plugin from the Capacitor global only when fully implemented', () => {
    const complete = {
      open: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
      subscribe: vi.fn(),
    };
    expect(resolveNativeSocketBridgeFromCapacitor({ Plugins: { MobileT3Socket: complete } })).toBe(
      complete,
    );
    expect(
      resolveNativeSocketBridgeFromCapacitor({ Plugins: { MobileT3Socket: {} } }),
    ).toBeUndefined();
    expect(resolveNativeSocketBridgeFromCapacitor(undefined)).toBeUndefined();
  });

  it('routes subscribe/open/send/close through the Capacitor plugin proxy and detaches listeners', async () => {
    const nativeListeners = new Map<string, (event: NativeSocketEvent) => void>();
    const remove = vi.fn();
    const proxy = {
      open: vi.fn(async () => undefined),
      send: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      addListener: vi.fn((name: string, listener: (event: NativeSocketEvent) => void) => {
        nativeListeners.set(name, listener);
        return Promise.resolve({ remove });
      }),
    };
    const bridge = createCapacitorSocketBridge(proxy);
    expect(bridge).toBeDefined();
    const events: NativeSocketEvent[] = [];
    const unsubscribe = bridge!.subscribe((event) => events.push(event));
    await bridge!.open({ connectionId: 'conn-1', url: 'ws://127.0.0.1:4001/ws' });
    expect(proxy.open).toHaveBeenCalledWith({
      connectionId: 'conn-1',
      url: 'ws://127.0.0.1:4001/ws',
    });
    expect([...nativeListeners.keys()].sort()).toEqual(['close', 'error', 'message', 'open']);

    nativeListeners.get('open')?.({ type: 'open', connectionId: 'conn-1' });
    nativeListeners.get('message')?.({ type: 'message', connectionId: 'conn-1', data: 'hi' });
    expect(events.map((event) => event.type)).toEqual(['open', 'message']);

    await bridge!.send({ connectionId: 'conn-1', text: 'hi' });
    expect(proxy.send).toHaveBeenCalledWith({ connectionId: 'conn-1', text: 'hi' });
    await bridge!.close({ connectionId: 'conn-1', code: 1000 });
    expect(proxy.close).toHaveBeenCalledWith({ connectionId: 'conn-1', code: 1000 });

    unsubscribe();
    await nextTick();
    expect(remove).toHaveBeenCalledTimes(4);
  });

  it('works end to end with the facade over the Capacitor proxy', async () => {
    const nativeListeners = new Map<string, (event: NativeSocketEvent) => void>();
    const proxy = {
      open: vi.fn(async (input: { connectionId: string }) => {
        nativeListeners.get('open')?.({ type: 'open', connectionId: input.connectionId });
      }),
      send: vi.fn(async (input: { connectionId: string; text: string }) => {
        nativeListeners.get('message')?.({
          type: 'message',
          connectionId: input.connectionId,
          data: `echo:${input.text}`,
        });
      }),
      close: vi.fn(async (input: { connectionId: string; code?: number }) => {
        nativeListeners.get('close')?.({
          type: 'close',
          connectionId: input.connectionId,
          code: input.code ?? 1000,
        });
      }),
      addListener: vi.fn((name: string, listener: (event: NativeSocketEvent) => void) => {
        nativeListeners.set(name, listener);
        return Promise.resolve({ remove: async () => undefined });
      }),
    };
    const bridge = createCapacitorSocketBridge(proxy)!;
    const Constructor = createNativeWebSocketConstructor({ bridge });
    const socket = new Constructor('ws://127.0.0.1:4001/ws');
    const received: string[] = [];
    socket.addEventListener('message', (event) => {
      received.push(String((event as NativeWebSocketEvent).data));
    });
    await nextTick();
    expect(socket.readyState).toBe(NativeWebSocketReadyState.OPEN);
    socket.send('ping');
    await nextTick();
    expect(received).toEqual(['echo:ping']);
    socket.close(1000);
    await nextTick();
    expect(socket.readyState).toBe(NativeWebSocketReadyState.CLOSED);
  });
});
