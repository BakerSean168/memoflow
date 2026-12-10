import { PluginChannels } from '@memoflow/desktop-contracts';
import {
  PLUGIN_UI_SCHEME,
  PluginSelectionUpdateSchema,
  PluginUiCloseSessionRequestSchema,
  PluginUiOpenSessionRequestSchema,
  type PluginUiOpenSessionResponse,
  type PluginUiRemoteResponse,
} from '@memoflow/plugin-contracts';
import { PluginUiBridgeHost, type PluginUiBridgeHostDeps } from './plugin-ui-bridge';
import type { PluginSelectionStore } from './plugin-selection-store';
import {
  createPluginUiResourceHandler,
  type PluginUiResourceRequest,
  type PluginUiResourceResponse,
} from './plugin-ui-protocol';

export interface PluginUiProtocolPort {
  handle(
    scheme: string,
    handler: (request: PluginUiResourceRequest) => Promise<PluginUiResourceResponse>,
  ): void;
  unhandle(scheme: string): void;
}

export interface PluginUiIpcPort {
  handle(channel: string, listener: (event: unknown, payload: unknown) => unknown): void;
  removeHandler(channel: string): void;
  send(channel: string, payload: unknown): void;
}

export interface PluginUiHostPorts {
  readonly protocol: PluginUiProtocolPort;
  readonly ipc: PluginUiIpcPort;
}

export interface PluginUiRuntimeDeps extends PluginUiBridgeHostDeps {
  readonly codeRoot: string;
  /** Host-owned selection; absent in tests and non-Electron hosts. */
  readonly selection?: PluginSelectionStore;
}

/**
 * One plugin UI runtime per active Profile. It owns the read-only protocol
 * handler and the bridge session table; attaching it binds Electron ports,
 * detaching (profile switch/logout) invalidates every nonce.
 */
export function createPluginUiRuntime(deps: PluginUiRuntimeDeps) {
  const resources = createPluginUiResourceHandler({
    registry: deps.registry,
    codeRoot: deps.codeRoot,
  });
  const bridge = new PluginUiBridgeHost(deps);
  let attached: PluginUiHostPorts | undefined;

  // Selection changes are pushed to the mounted renderer, which forwards them
  // into each plugin frame; the same snapshot backs the next `hostContext`.
  deps.selection?.subscribe((snapshot) => {
    attached?.ipc.send(PluginChannels.SELECTION_CHANGED, snapshot);
  });

  const openSession = (pluginId: string) => bridge.open(pluginId);

  const handleOpenSession = (payload: unknown): PluginUiOpenSessionResponse => {
    const parsed = PluginUiOpenSessionRequestSchema.safeParse(payload);
    if (!parsed.success)
      return {
        ok: false,
        error: { code: 'BRIDGE_INVALID_MESSAGE', message: 'Invalid open request' },
      };
    try {
      return { ok: true, session: openSession(parsed.data.pluginId) };
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'BRIDGE_SESSION_UNAVAILABLE',
          message: error instanceof Error ? error.message : 'Plugin UI session unavailable',
        },
      };
    }
  };

  const closeSession = (payload: unknown) => {
    const parsed = PluginUiCloseSessionRequestSchema.safeParse(payload);
    if (parsed.success) bridge.close(parsed.data.session);
    return { ok: true } as const;
  };

  const remoteRequest = (payload: unknown): Promise<PluginUiRemoteResponse> => {
    const session =
      typeof payload === 'object' &&
      payload !== null &&
      typeof (payload as { session?: unknown }).session === 'string'
        ? (payload as { session: string }).session
        : '';
    return bridge.request(session, payload);
  };

  /**
   * The supervisor calls this after generation++ (disable/update/uninstall):
   * every mounting renderer drops its iframe and the old nonce is dead.
   */
  const notifyInvalidated = (pluginId: string): void => {
    const removed = bridge.invalidate(pluginId);
    if (!attached || removed.length === 0) return;
    for (const session of removed)
      attached.ipc.send(PluginChannels.UI_SESSION_CLOSED, { pluginId, session });
  };

  const detach = () => {
    const ports = attached;
    attached = undefined;
    bridge.dispose();
    if (!ports) return;
    ports.protocol.unhandle(PLUGIN_UI_SCHEME);
    ports.ipc.removeHandler(PluginChannels.UI_OPEN_SESSION);
    ports.ipc.removeHandler(PluginChannels.UI_CLOSE_SESSION);
    ports.ipc.removeHandler(PluginChannels.UI_REQUEST);
    ports.ipc.removeHandler(PluginChannels.SELECTION_UPDATE);
  };

  const attach = (ports: PluginUiHostPorts) => {
    if (attached) detach();
    ports.protocol.handle(PLUGIN_UI_SCHEME, resources);
    ports.ipc.handle(PluginChannels.UI_OPEN_SESSION, (_event, payload) =>
      handleOpenSession(payload),
    );
    ports.ipc.handle(PluginChannels.UI_CLOSE_SESSION, (_event, payload) => closeSession(payload));
    ports.ipc.handle(PluginChannels.UI_REQUEST, (_event, payload) => remoteRequest(payload));
    ports.ipc.handle(PluginChannels.SELECTION_UPDATE, (_event, payload) => {
      const parsed = PluginSelectionUpdateSchema.safeParse(payload);
      if (!parsed.success) return { ok: false } as const;
      deps.selection?.update(parsed.data);
      return { ok: true } as const;
    });
    attached = ports;
  };

  return {
    bridge,
    resources,
    openSession,
    closeSession,
    remoteRequest,
    notifyInvalidated,
    attach,
    detach,
  };
}

export type PluginUiRuntime = ReturnType<typeof createPluginUiRuntime>;
