import {
  PLUGIN_UI_BRIDGE_METHODS,
  PLUGIN_UI_PROTOCOL_VERSION,
  PluginUiMethodParamsSchema,
  PluginUiRequestEnvelopeSchema,
  PluginUiInitializeResultSchema,
  PluginUiAckResultSchema,
  PLUGIN_UI_SELECTION_EVENT,
  PLUGIN_UI_THEME_EVENT,
  PluginUiThemeChangedEventSchema,
  type PluginSelectionSnapshot,
  type PluginThemeTokens,
  type PluginUiBridgeMethod,
  type PluginUiErrorCode,
  type PluginUiRemoteRequest,
  type PluginUiRemoteResponse,
  type PluginUiResponse,
  type PluginUiSessionDescriptor,
} from '@memoflow/plugin-contracts';

export interface PluginUiFrameMessageEvent {
  readonly source: unknown;
  readonly data: unknown;
}

export type PluginUiFrameOutcome =
  | {
      readonly action: 'ignore';
      readonly error?: { code: PluginUiErrorCode; message: string };
    }
  | { readonly action: 'reply'; readonly response: PluginUiResponse };

export interface PluginUiRemoteTransport {
  request(request: PluginUiRemoteRequest): Promise<PluginUiRemoteResponse>;
}

export interface PluginUiFrameSessionOptions {
  readonly frameWindow: unknown;
  readonly descriptor: PluginUiSessionDescriptor;
  readonly theme: PluginThemeTokens;
  readonly transport: PluginUiRemoteTransport;
  readonly onInitialize?: () => void;
  readonly onResize?: (height: number) => void;
  readonly onDispose?: () => void;
}

const METHODS = new Set<string>(PLUGIN_UI_BRIDGE_METHODS);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const requestIdOf = (data: unknown): string | undefined => {
  if (!isRecord(data)) return undefined;
  const id = data.id;
  return typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : undefined;
};

const success = (id: string, result: unknown): PluginUiResponse => ({
  protocol: PLUGIN_UI_PROTOCOL_VERSION,
  id,
  ok: true,
  result,
});

/**
 * Host-owned failure text per code. Remote messages are never echoed into the
 * frame: they can carry ids or paths the plugin must not see. The machine code
 * and the owner-visible capability code (`details`) still travel.
 */
const REMOTE_FAILURE_MESSAGES: Record<PluginUiErrorCode, string> = {
  BRIDGE_UNKNOWN_METHOD: 'Bridge method is not allowed',
  BRIDGE_BAD_SOURCE: 'Message did not come from the plugin frame',
  BRIDGE_BAD_NONCE: 'Bridge session nonce mismatch',
  BRIDGE_UNSUPPORTED_VERSION: 'Unsupported bridge protocol version',
  BRIDGE_INVALID_MESSAGE: 'Malformed bridge message',
  BRIDGE_STALE_SESSION: 'Plugin UI session is closed',
  BRIDGE_NOT_ALLOWED: 'Plugin UI call is not allowed',
  BRIDGE_TARGET_REJECTED: 'Host rejected the call',
  BRIDGE_SESSION_UNAVAILABLE: 'Plugin UI session is unavailable',
};

const failure = (
  id: string,
  code: PluginUiErrorCode,
  message: string,
  details?: string,
): PluginUiResponse => ({
  protocol: PLUGIN_UI_PROTOCOL_VERSION,
  id,
  ok: false,
  error: { code, message, ...(details ? { details } : {}) },
});

/**
 * Renderer half of the bridge. The iframe is cross-origin by construction
 * (`sandbox` without `allow-same-origin`), so every message is validated here:
 * origin window identity, nonce, protocol version, method whitelist and the
 * per-method parameter schema. Only `callTool` / `toolResult` / `openExternal`
 * reach Main, and Main re-validates the nonce and generation.
 */
export class PluginUiFrameSession {
  private closed = false;
  private readonly descriptor: PluginUiSessionDescriptor;
  private readonly frameWindow: unknown;
  private theme: PluginThemeTokens;
  private initialized = false;
  private readonly transport: PluginUiRemoteTransport;
  private readonly onInitialize?: () => void;
  private readonly onResize?: (height: number) => void;
  private readonly onDispose?: () => void;

  constructor(options: PluginUiFrameSessionOptions) {
    this.descriptor = options.descriptor;
    this.frameWindow = options.frameWindow;
    this.theme = options.theme;
    this.transport = options.transport;
    this.onInitialize = options.onInitialize;
    this.onResize = options.onResize;
    this.onDispose = options.onDispose;
  }

  get session(): string {
    return this.descriptor.session;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Unmount path: the nonce stops working even if a late message arrives. */
  dispose(): void {
    this.closed = true;
  }

  /**
   * Host-initiated selection push. The frame is cross-origin, so a structured
   * event (not a request/response) is the only way to hand it the new set
   * without the plugin asking again.
   */
  notifySelectionChanged(selection: PluginSelectionSnapshot): void {
    if (this.closed) return;
    const target = this.frameWindow as {
      postMessage?: (message: unknown, target: string) => void;
    };
    target.postMessage?.({ event: PLUGIN_UI_SELECTION_EVENT, selection }, '*');
  }

  /** Update the existing frame without discarding its unsaved state. */
  notifyThemeChanged(theme: PluginThemeTokens): void {
    if (this.closed) return;
    this.theme = theme;
    if (!this.initialized) return;
    const target = this.frameWindow as {
      postMessage?: (message: unknown, target: string) => void;
    };
    target.postMessage?.(
      PluginUiThemeChangedEventSchema.parse({
        event: PLUGIN_UI_THEME_EVENT,
        session: this.descriptor.session,
        theme,
      }),
      '*',
    );
  }

  private reply(id: string, response: PluginUiResponse): PluginUiFrameOutcome {
    return { action: 'reply', response };
  }

  private failed(id: string, code: PluginUiErrorCode, message: string, details?: string) {
    return this.reply(id, failure(id, code, message, details));
  }

  private async dispatch(
    method: PluginUiBridgeMethod,
    params: Record<string, unknown>,
    id: string,
  ): Promise<PluginUiFrameOutcome> {
    switch (method) {
      case 'initialize': {
        const result = PluginUiInitializeResultSchema.parse({
          protocolVersion: PLUGIN_UI_PROTOCOL_VERSION,
          plugin: this.descriptor.plugin,
          theme: this.theme,
        });
        this.initialized = true;
        this.onInitialize?.();
        return this.reply(id, success(id, result));
      }
      case 'requestResize': {
        const { height } = params as { height: number };
        this.onResize?.(height);
        return this.reply(id, success(id, PluginUiAckResultSchema.parse({ accepted: true })));
      }
      case 'dispose':
        this.closed = true;
        this.onDispose?.();
        return this.reply(id, success(id, PluginUiAckResultSchema.parse({ accepted: true })));
      case 'hostContext':
      case 'toolResult':
      case 'callTool':
      case 'openExternal': {
        const remote = await this.transport.request({
          protocol: PLUGIN_UI_PROTOCOL_VERSION,
          session: this.descriptor.session,
          method,
          params,
        });
        if (remote.ok) return this.reply(id, success(id, remote.result));
        return this.failed(
          id,
          remote.error.code,
          REMOTE_FAILURE_MESSAGES[remote.error.code],
          remote.error.details,
        );
      }
      default:
        return this.failed(id, 'BRIDGE_UNKNOWN_METHOD', `Bridge method "${method}" is not allowed`);
    }
  }

  async handleMessage(event: PluginUiFrameMessageEvent): Promise<PluginUiFrameOutcome> {
    if (!this.frameWindow || event.source !== this.frameWindow)
      return {
        action: 'ignore',
        error: {
          code: 'BRIDGE_BAD_SOURCE',
          message: 'Message did not come from the plugin frame',
        },
      };
    const id = requestIdOf(event.data);
    if (this.closed) {
      return id
        ? this.failed(id, 'BRIDGE_STALE_SESSION', 'Plugin UI session is closed')
        : {
            action: 'ignore',
            error: {
              code: 'BRIDGE_STALE_SESSION',
              message: 'Plugin UI session is closed',
            },
          };
    }
    if (!isRecord(event.data)) {
      return id
        ? this.failed(id, 'BRIDGE_INVALID_MESSAGE', 'Bridge message must be an object')
        : {
            action: 'ignore',
            error: { code: 'BRIDGE_INVALID_MESSAGE', message: 'Not an object' },
          };
    }
    const protocol = event.data.protocol;
    if (protocol !== undefined && protocol !== PLUGIN_UI_PROTOCOL_VERSION) {
      return id
        ? this.failed(id, 'BRIDGE_UNSUPPORTED_VERSION', 'Unsupported bridge protocol version')
        : {
            action: 'ignore',
            error: {
              code: 'BRIDGE_UNSUPPORTED_VERSION',
              message: 'Unsupported version',
            },
          };
    }
    const method = event.data.method;
    if (typeof method === 'string' && !METHODS.has(method)) {
      return id
        ? this.failed(id, 'BRIDGE_UNKNOWN_METHOD', `Bridge method "${method}" is not allowed`)
        : {
            action: 'ignore',
            error: { code: 'BRIDGE_UNKNOWN_METHOD', message: 'Unknown method' },
          };
    }
    const envelope = PluginUiRequestEnvelopeSchema.safeParse(event.data);
    if (!envelope.success) {
      return id
        ? this.failed(id, 'BRIDGE_INVALID_MESSAGE', 'Malformed bridge message')
        : {
            action: 'ignore',
            error: { code: 'BRIDGE_INVALID_MESSAGE', message: 'Malformed' },
          };
    }
    if (envelope.data.session !== this.descriptor.session)
      return this.failed(envelope.data.id, 'BRIDGE_BAD_NONCE', 'Bridge session nonce mismatch');
    const params = PluginUiMethodParamsSchema[envelope.data.method].safeParse(envelope.data.params);
    if (!params.success)
      return this.failed(envelope.data.id, 'BRIDGE_INVALID_MESSAGE', 'Invalid method params');
    try {
      return await this.dispatch(envelope.data.method, envelope.data.params, envelope.data.id);
    } catch (error) {
      const cause = error as { code?: unknown; message?: unknown };
      return this.failed(
        envelope.data.id,
        'BRIDGE_TARGET_REJECTED',
        typeof cause.message === 'string' ? cause.message : 'Host rejected the call',
        typeof cause.code === 'string' ? cause.code : undefined,
      );
    }
  }
}
