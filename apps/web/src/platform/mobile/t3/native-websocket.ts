/**
 * Native transport for T3 Code WebSocket connections over the MemoFlow
 * Capacitor shell (issue #1690 C-a-1).
 *
 * The WebView origin (`https://localhost`) cannot reach a desktop relay in the
 * same LAN directly, so this module exposes a browser-shaped `WebSocket`
 * facade that forwards frames through `MobileT3SocketPlugin`. The facade is
 * structurally compatible with the pinned T3 client's
 * `Socket.WebSocketConstructor` (`WebSocketLike` in effect 4: `readyState`,
 * `addEventListener`, `removeEventListener`, `send`, `close`) so the pinned
 * client runtime can be injected without modifying T3 downstream code.
 *
 * Security boundaries enforced here:
 * - every socket gets its own connection id + generation; a closed or
 *   superseded connection never delivers late frames or events;
 * - the global `window.WebSocket` is never replaced;
 * - error events never carry the URL query string or a ticket;
 * - closing releases local listeners and native sockets.
 */

/** The WebSocket ready states shared by the DOM and effect's `WebSocketLike`. */
export const NativeWebSocketReadyState = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
} as const;

type WebSocketEventType = 'open' | 'message' | 'error' | 'close';
type WebSocketListener = (event: unknown) => void;

/** The subset of the browser WebSocket API consumed by the pinned T3 client. */
export interface NativeWebSocketLike {
  readonly readyState: number;
  readonly url: string;
  readonly protocol: string;
  readonly binaryType: string;
  addEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
  removeEventListener(type: WebSocketEventType, listener: WebSocketListener): void;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface NativeSocketOpenInput {
  readonly connectionId: string;
  readonly url: string;
}

export interface NativeSocketSendInput {
  readonly connectionId: string;
  readonly text: string;
}

export interface NativeSocketCloseInput {
  readonly connectionId: string;
  readonly code?: number;
}

/** The bridge contract implemented by `MobileT3SocketPlugin`. */
export interface NativeSocketBridge {
  open(input: NativeSocketOpenInput): Promise<void>;
  send(input: NativeSocketSendInput): Promise<void>;
  close(input: NativeSocketCloseInput): Promise<void>;
  /**
   * Subscribe to native socket events. Returns the unsubscribe function.
   * Event frames carry the owning `connectionId`; frames for unknown or closed
   * connections are ignored by the facade.
   */
  subscribe(listener: (event: NativeSocketEvent) => void): () => void;
}

export interface NativeSocketOpenEvent {
  readonly type: 'open';
  readonly connectionId: string;
}

export interface NativeSocketMessageEvent {
  readonly type: 'message';
  readonly connectionId: string;
  /** Text frames are strings; binary frames are base64 with `isBinary: true`. */
  readonly data: string;
  readonly isBinary?: boolean;
}

export interface NativeSocketErrorEvent {
  readonly type: 'error';
  readonly connectionId: string;
  /** A non-sensitive message. It must never include a URL query or a ticket. */
  readonly message?: string;
}

export interface NativeSocketCloseEvent {
  readonly type: 'close';
  readonly connectionId: string;
  readonly code?: number;
  readonly reason?: string;
}

export type NativeSocketEvent =
  | NativeSocketOpenEvent
  | NativeSocketMessageEvent
  | NativeSocketErrorEvent
  | NativeSocketCloseEvent;

/** A minimal event shaped like the DOM `WebSocketEvent` used by effect's socket. */
export interface NativeWebSocketEvent {
  readonly type: string;
  readonly data: unknown;
  readonly code: number;
  readonly reason: string;
  readonly wasClean: boolean;
  readonly target: NativeWebSocket;
}

/** The error payload surfaced to listeners. Never contains URL/ticket material. */
export interface NativeWebSocketErrorEvent {
  readonly type: 'error';
  readonly message: string;
}

export interface NativeWebSocketOptions {
  /** Optional hook for diagnostics/tests; receives only the sanitized message. */
  readonly onEventError?: (event: NativeSocketErrorEvent) => void;
}

export interface NativeWebSocketConstructor {
  new (url: string, protocols?: string | readonly string[]): NativeWebSocket;
  readonly CONNECTING: 0;
  readonly OPEN: 1;
  readonly CLOSING: 2;
  readonly CLOSED: 3;
}

/**
 * Strip any query or fragment before a URL could reach a log or an error
 * event. Tickets live in the query string; the origin and path are not secret.
 */
export function redactUrlForLogging(url: string): string {
  try {
    const parsed = new URL(url);
    const query = parsed.search ? '?[redacted]' : '';
    const hash = parsed.hash ? '#[redacted]' : '';
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${query}${hash}`;
  } catch {
    const index = url.search(/[?#]/u);
    return index === -1 ? url : `${url.slice(0, index)}[redacted]`;
  }
}

/**
 * Normalize a native error message so a ticket, a query value or an absolute
 * URL carried by a platform exception can never leak to the WebView listener.
 */
export function sanitizeNativeErrorMessage(message: string | undefined, url: string): string {
  let redacted = message ?? '';
  // Collapse every absolute ws/wss URL (including its query) first; a later
  // query-parameter pass would otherwise rewrite only the query part and make
  // the prefix/suffix match fail to replace the full URL.
  redacted = redacted.replace(/\b(?:wss?|https?):\/\/[^\s,;]+/giu, (match) =>
    redactUrlForLogging(match),
  );
  if (url) {
    const queryStart = url.indexOf('?');
    if (queryStart !== -1) {
      const rawQuery = url.slice(queryStart + 1).split('#')[0] ?? '';
      for (const pair of rawQuery.split('&')) {
        const value = pair.split('=').slice(1).join('=');
        if (value && value.length >= 4) redacted = redacted.split(value).join('[redacted]');
      }
    }
  }
  redacted = redacted.replace(/([?&][^=\s&#?]+=)[^\s&#]*/gu, '$1[redacted]');
  redacted = redacted.replace(
    /\b(authorization)(\s*[:=]?\s+)(?:bearer\s+)?[^\s,;]+/giu,
    (_match, key: string, separator: string) => `${key}${separator}[redacted]`,
  );
  redacted = redacted.replace(
    /\b(bearer)\s+[^\s,;]+/giu,
    (match) => `${match.split(/\s+/u)[0]} [redacted]`,
  );
  redacted = redacted.replace(/(\b(?:ticket|token)\s*[:=]\s*)[^\s,;]+/giu, '$1[redacted]');
  return redacted;
}

interface ListenerEntry {
  readonly listener: WebSocketListener;
  readonly once: boolean;
}

const DEFAULT_CLOSE_CODE = 1000;

function decodeBase64ToBytes(value: string): Uint8Array {
  // atob exists in browsers and Node >= 16; the facade never relies on Buffer.
  const binary = globalThis.atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function normalizeMessageData(event: NativeSocketMessageEvent): string | Uint8Array {
  if (event.isBinary === true) return decodeBase64ToBytes(event.data);
  return event.data;
}

/**
 * Browser-shaped WebSocket facade over `NativeSocketBridge`.
 *
 * `window.WebSocket` is intentionally never touched: the T3 bundle receives
 * this constructor through the effect `Socket.WebSocketConstructor` service.
 */
export class NativeWebSocket implements NativeWebSocketLike {
  readonly CONNECTING = NativeWebSocketReadyState.CONNECTING;
  readonly OPEN = NativeWebSocketReadyState.OPEN;
  readonly CLOSING = NativeWebSocketReadyState.CLOSING;
  readonly CLOSED = NativeWebSocketReadyState.CLOSED;

  readonly url: string;
  readonly connectionId: string;
  readonly generation: number;
  readonly protocol: string = '';
  binaryType = 'blob';

  private readonly bridge: NativeSocketBridge;
  private readonly listeners = new Map<WebSocketEventType, Set<ListenerEntry>>();
  private readonly unsubscribeFromBridge: () => void;
  private readonly onEventError: ((event: NativeSocketErrorEvent) => void) | undefined;
  private _readyState: number = NativeWebSocketReadyState.CONNECTING;
  private disposed = false;

  constructor(
    url: string,
    bridge: NativeSocketBridge,
    connectionId: string,
    generation: number,
    options: NativeWebSocketOptions = {},
  ) {
    this.url = url;
    this.bridge = bridge;
    this.connectionId = connectionId;
    this.generation = generation;
    this.onEventError = options.onEventError;
    this.unsubscribeFromBridge = bridge.subscribe((event) => {
      this.handleNativeEvent(event);
    });
    // Fire-and-forget open; failures surface as the normal `error` + `close`
    // lifecycle events instead of throwing from the constructor.
    void Promise.resolve()
      .then(() => bridge.open({ connectionId, url }))
      .catch((error: unknown) => {
        if (this.disposed || this._readyState === NativeWebSocketReadyState.CLOSED) return;
        this.emitError(error instanceof Error ? error.message : String(error));
        this.finishClose(1006, '', false);
      });
  }

  get readyState(): number {
    return this._readyState;
  }

  addEventListener(type: WebSocketEventType, listener: WebSocketListener): void {
    if (this.disposed) return;
    const set = this.listeners.get(type) ?? new Set<ListenerEntry>();
    for (const entry of set) {
      if (entry.listener === listener && entry.once === false) return;
    }
    set.add({ listener, once: false });
    this.listeners.set(type, set);
  }

  removeEventListener(type: WebSocketEventType, listener: WebSocketListener): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const entry of set) {
      if (entry.listener === listener) set.delete(entry);
    }
    if (set.size === 0) this.listeners.delete(type);
  }

  send(data: string | Uint8Array): void {
    if (this._readyState !== NativeWebSocketReadyState.OPEN) {
      throw new Error(
        `Cannot send while socket is ${this._readyState === NativeWebSocketReadyState.CONNECTING ? 'CONNECTING' : 'closing/closed'}`,
      );
    }
    const text = typeof data === 'string' ? data : uint8ArrayToBinaryString(data);
    void this.bridge.send({ connectionId: this.connectionId, text }).catch((error: unknown) => {
      if (this.disposed) return;
      this.emitError(error instanceof Error ? error.message : String(error));
    });
  }

  close(code?: number, reason?: string): void {
    if (this._readyState === NativeWebSocketReadyState.CLOSED) {
      this.dispose();
      return;
    }
    if (this._readyState === NativeWebSocketReadyState.CLOSING) return;
    const wasConnecting = this._readyState === NativeWebSocketReadyState.CONNECTING;
    this._readyState = NativeWebSocketReadyState.CLOSING;
    void this.bridge
      .close({ connectionId: this.connectionId, code })
      .catch(() => undefined)
      .finally(() => {
        if (!this.disposed) this.finishClose(code ?? DEFAULT_CLOSE_CODE, reason ?? '', false);
      });
    // A socket closed while still CONNECTING never emits `open`; release it now
    // so the native side cannot leak a half-open connection.
    if (wasConnecting) {
      this.finishClose(code ?? DEFAULT_CLOSE_CODE, reason ?? '', false);
    }
  }

  private handleNativeEvent(event: NativeSocketEvent): void {
    if (this.disposed || event.connectionId !== this.connectionId) return;
    switch (event.type) {
      case 'open':
        if (this._readyState !== NativeWebSocketReadyState.CONNECTING) return;
        this._readyState = NativeWebSocketReadyState.OPEN;
        this.dispatch('open', {});
        return;
      case 'message': {
        if (this._readyState !== NativeWebSocketReadyState.OPEN) return;
        let data: string | Uint8Array;
        try {
          data = normalizeMessageData(event);
        } catch {
          this.emitError('Invalid native binary frame encoding');
          return;
        }
        this.dispatch('message', { data });
        return;
      }
      case 'error': {
        if (this._readyState === NativeWebSocketReadyState.CLOSED) return;
        this.emitError(event.message);
        return;
      }
      case 'close': {
        if (this._readyState === NativeWebSocketReadyState.CLOSED) return;
        this.finishClose(event.code ?? DEFAULT_CLOSE_CODE, event.reason ?? '', true);
        return;
      }
    }
  }

  private emitError(message: string | undefined): void {
    const safeMessage = sanitizeNativeErrorMessage(message, this.url) || 'Native socket error';
    this.onEventError?.({ type: 'error', connectionId: this.connectionId, message: safeMessage });
    this.dispatch('error', { message: safeMessage });
  }

  private finishClose(code: number, reason: string, fromNative: boolean): void {
    if (this.disposed) return;
    if (this._readyState !== NativeWebSocketReadyState.CLOSED) {
      this._readyState = NativeWebSocketReadyState.CLOSED;
    }
    this.dispatch('close', {
      code,
      reason,
      wasClean: code === DEFAULT_CLOSE_CODE && fromNative,
      target: this,
    });
    // Late frames from the bridge are dropped by the disposed guard above.
    this.dispose();
  }

  private dispatch(
    type: WebSocketEventType,
    init: {
      data?: unknown;
      code?: number;
      reason?: string;
      wasClean?: boolean;
      target?: NativeWebSocket;
      message?: string;
    },
  ): void {
    if (this.disposed) return;
    const set = this.listeners.get(type);
    if (!set || set.size === 0) return;
    const event: NativeWebSocketEvent = {
      type,
      data: init.data,
      code: init.code ?? 0,
      reason: init.reason ?? '',
      wasClean: init.wasClean === true,
      target: init.target ?? this,
    };
    for (const entry of [...set]) {
      if (!set.has(entry)) continue;
      if (entry.once) set.delete(entry);
      try {
        entry.listener(event);
      } catch {
        // A listener failure must not prevent the remaining listeners or native cleanup.
      }
    }
    if (set.size === 0) this.listeners.delete(type);
  }

  private dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeFromBridge();
    this.listeners.clear();
  }
}

function uint8ArrayToBinaryString(bytes: Uint8Array): string {
  let result = '';
  for (let index = 0; index < bytes.length; index += 1) result += String.fromCharCode(bytes[index]);
  return result;
}

export interface NativeWebSocketFactoryOptions {
  readonly bridge: NativeSocketBridge;
  readonly onEventError?: (event: NativeSocketErrorEvent) => void;
}

export type NativeWebSocketConstructorFactory = NativeWebSocketConstructor & {
  readonly nextGeneration: () => number;
};

/**
 * Create a `Socket.WebSocketConstructor`-compatible factory that mints a fresh
 * connection id + generation for every socket. The returned factory can be
 * handed to `Layer.succeed(Socket.WebSocketConstructor, factory)`.
 */
export function createNativeWebSocketConstructor(
  options: NativeWebSocketFactoryOptions,
): NativeWebSocketConstructorFactory {
  let sequence = 0;
  let generationCounter = 0;
  const nextGeneration = (): number => {
    generationCounter += 1;
    return generationCounter;
  };
  class NativeConstructedWebSocket extends NativeWebSocket {
    constructor(url: string, _protocols?: string | readonly string[]) {
      sequence += 1;
      super(
        url,
        options.bridge,
        `native-ws-${sequence}`,
        nextGeneration(),
        options.onEventError ? { onEventError: options.onEventError } : {},
      );
    }
  }
  return Object.assign(NativeConstructedWebSocket, {
    CONNECTING: NativeWebSocketReadyState.CONNECTING,
    OPEN: NativeWebSocketReadyState.OPEN,
    CLOSING: NativeWebSocketReadyState.CLOSING,
    CLOSED: NativeWebSocketReadyState.CLOSED,
    nextGeneration,
  }) as unknown as NativeWebSocketConstructorFactory;
}

/**
 * Resolve the native bridge from the Capacitor global without importing
 * `@capacitor/core` into plain web builds.
 */
export function resolveNativeSocketBridgeFromCapacitor(
  capacitor: { Plugins?: Record<string, unknown> } | undefined,
): NativeSocketBridge | undefined {
  const plugin = capacitor?.Plugins?.MobileT3Socket as Partial<NativeSocketBridge> | undefined;
  if (!plugin) return undefined;
  if (
    typeof plugin.open !== 'function' ||
    typeof plugin.send !== 'function' ||
    typeof plugin.close !== 'function' ||
    typeof plugin.subscribe !== 'function'
  ) {
    return undefined;
  }
  return plugin as NativeSocketBridge;
}
