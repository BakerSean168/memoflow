/**
 * Capacitor bridge adapter for the native T3 WebSocket transport (issue #1690
 * C-a-1).
 *
 * `MobileT3SocketPlugin` is registered in `MainActivity` and exposed to the
 * WebView as `Capacitor.Plugins.MobileT3Socket`. This module wraps the
 * Capacitor plugin proxy (`open`/`send`/`close`/`addListener`/`removeAllListeners`)
 * behind the synchronous, listener-based `NativeSocketBridge` contract used by
 * `NativeWebSocket`.
 *
 * Capacitor's `addListener` returns a `Promise<PluginListenerHandle>`; the
 * facade expects `subscribe` to be synchronous and to return an unsubscribe
 * callback immediately, so one plugin-level listener registration backs all
 * sockets and is removed when the last unsubscribe happens.
 */
import type {
  NativeSocketBridge,
  NativeSocketCloseInput,
  NativeSocketEvent,
  NativeSocketOpenInput,
  NativeSocketSendInput,
} from './native-websocket';

type PluginEventName = 'open' | 'message' | 'error' | 'close';

export interface CapacitorPluginListenerHandle {
  remove(): Promise<void> | void;
}

export interface CapacitorMobileT3SocketPluginProxy {
  open(options: NativeSocketOpenInput): Promise<unknown>;
  send(options: NativeSocketSendInput): Promise<unknown>;
  close(options: NativeSocketCloseInput): Promise<unknown>;
  addListener(
    eventName: PluginEventName,
    listener: (event: NativeSocketEvent) => void,
  ): Promise<CapacitorPluginListenerHandle> | CapacitorPluginListenerHandle;
  removeAllListeners?(): Promise<void> | void;
}

export interface CreateCapacitorSocketBridgeOptions {
  /** Forward low-volume diagnostics; must not receive URL query strings. */
  readonly onDiagnostic?: (message: string) => void;
}

const EVENT_NAMES: readonly PluginEventName[] = ['open', 'message', 'error', 'close'];

/**
 * Build the `NativeSocketBridge` from the Capacitor plugin proxy. Returns
 * `undefined` when the plugin is absent so plain web builds can no-op.
 */
export function createCapacitorSocketBridge(
  plugin: CapacitorMobileT3SocketPluginProxy | undefined,
  options: CreateCapacitorSocketBridgeOptions = {},
): NativeSocketBridge | undefined {
  if (!plugin) return undefined;
  return new CapacitorSocketBridge(plugin, options);
}

class CapacitorSocketBridge implements NativeSocketBridge {
  private readonly listeners = new Set<(event: NativeSocketEvent) => void>();
  private handles: CapacitorPluginListenerHandle[] = [];
  private attaching: Promise<void> | undefined;

  constructor(
    private readonly plugin: CapacitorMobileT3SocketPluginProxy,
    private readonly options: CreateCapacitorSocketBridgeOptions,
  ) {}

  async open(input: NativeSocketOpenInput): Promise<void> {
    await this.attach();
    await this.plugin.open({ connectionId: input.connectionId, url: input.url });
  }

  async send(input: NativeSocketSendInput): Promise<void> {
    await this.attach();
    await this.plugin.send({ connectionId: input.connectionId, text: input.text });
  }

  async close(input: NativeSocketCloseInput): Promise<void> {
    await this.attach();
    await this.plugin.close({
      connectionId: input.connectionId,
      ...(input.code === undefined ? {} : { code: input.code }),
    });
  }

  subscribe(listener: (event: NativeSocketEvent) => void): () => void {
    this.listeners.add(listener);
    void this.attach().catch(() => undefined);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.listeners.delete(listener);
      if (this.listeners.size === 0) void this.detach();
    };
  }

  private attach(): Promise<void> {
    if (this.attaching) return this.attaching;
    this.attaching = Promise.all(
      EVENT_NAMES.map((eventName) =>
        Promise.resolve()
          .then(() =>
            this.plugin.addListener(eventName, (event) => {
              for (const listener of [...this.listeners]) {
                try {
                  listener(event);
                } catch {
                  // Listener failures stay local to that listener.
                }
              }
            }),
          )
          .then((handle) => handle),
      ),
    )
      .then((handles) => {
        this.handles = handles;
      })
      .catch((error: unknown) => {
        this.attaching = undefined;
        this.options.onDiagnostic?.(
          `MobileT3Socket listener registration failed: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
        throw error;
      });
    return this.attaching;
  }

  private async detach(): Promise<void> {
    const handles = this.handles;
    this.handles = [];
    this.attaching = undefined;
    for (const handle of handles) {
      try {
        await handle.remove();
      } catch {
        // Removing a listener after the WebView navigated away is best effort.
      }
    }
    try {
      await this.plugin.removeAllListeners?.();
    } catch {
      // Best effort.
    }
  }
}
