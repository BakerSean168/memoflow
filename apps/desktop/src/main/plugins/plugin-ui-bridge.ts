import { randomBytes } from 'node:crypto';
import type { CapabilityId } from '@memoflow/plugin-contracts';
import {
  PLUGIN_UI_PROTOCOL_VERSION,
  PluginUiCallToolParamsSchema,
  PluginUiMethodParamsSchema,
  PluginUiOpenExternalParamsSchema,
  PluginUiRemoteRequestSchema,
  PluginUiSessionDescriptorSchema,
  PluginUiToolResultParamsSchema,
  PluginUiAckResultSchema,
  PluginUiCallToolResultSchema,
  PluginUiDisposeParamsSchema,
  PluginUiHostContextResultSchema,
  type PluginUiBridgeMethod,
  type PluginUiErrorCode,
  type PluginUiRemoteResponse,
  type PluginUiSessionDescriptor,
  type PluginSelectionSnapshot,
  type PluginUiProfileIdentity,
} from '@memoflow/plugin-contracts';
import type { PluginInstallation } from './plugin-registry';
import type { PluginRegistry } from './plugin-registry';
import { pluginUiResourceUrl } from './plugin-ui-protocol';

/** The configured GitHub repository is persisted by PluginInstaller, not declared by the manifest. */
export function isOfficialBodySenseProfilePresentation(installation: {
  manifest: { id: string };
  repository?: unknown;
}): boolean {
  return (
    installation.manifest.id === 'bodysense.body' &&
    typeof installation.repository === 'string' &&
    installation.repository.toLowerCase() === 'https://github.com/bakersean168/bodysense'
  );
}

/** The bounded capability face: `require` only, never repository or IPC handles. */
export interface PluginUiCapabilityFace {
  require(id: CapabilityId): (...args: unknown[]) => Promise<unknown>;
}

export interface PluginUiBridgeHostDeps {
  readonly registry: Pick<PluginRegistry, 'installations'>;
  readonly createCapabilities: (
    installation: Readonly<PluginInstallation>,
  ) => PluginUiCapabilityFace;
  /** Host-owned selection captured into each new session descriptor. */
  readonly selectionSnapshot?: () => PluginSelectionSnapshot;
  readonly profileIdentity?: (pluginId: string) => Promise<PluginUiProfileIdentity | undefined>;
  readonly invokePluginTool?: (
    pluginId: string,
    capability: string,
    input: unknown,
  ) => Promise<unknown>;
  readonly openExternal?: (url: string) => Promise<void>;
  readonly createSession?: () => string;
  readonly now?: () => number;
}

interface BridgeSession {
  readonly pluginId: string;
  readonly generation: number;
  readonly createdAt: number;
}

const sessionFailure = (
  code: PluginUiErrorCode,
  message: string,
  details?: string,
): PluginUiRemoteResponse => ({
  ok: false,
  error: { code, message, ...(details ? { details } : {}) },
});

const defaultSessionId = () => randomBytes(24).toString('base64url');

const REMOTE_METHODS = new Set<string>([
  'hostContext',
  'toolResult',
  'callTool',
  'openExternal',
  'dispose',
]);

/**
 * Main-process half of the plugin UI bridge. Sessions are created by the host
 * for an enabled generation; every remote call re-checks the nonce and the
 * current generation, so a disabled/updated plugin cannot keep using an old
 * frame. Capability calls always go through the existing proxy.
 */
export class PluginUiBridgeHost {
  private readonly sessions = new Map<string, BridgeSession>();
  private readonly createSession: () => string;
  private readonly now: () => number;

  constructor(private readonly deps: PluginUiBridgeHostDeps) {
    this.createSession = deps.createSession ?? defaultSessionId;
    this.now = deps.now ?? Date.now;
  }

  /** Called by the host renderer before it mounts the iframe. */
  open(pluginId: string): PluginUiSessionDescriptor {
    const installation = this.deps.registry.installations.get(pluginId);
    if (!installation) throw new Error('NOT_INSTALLED');
    if (installation.state !== 'enabled') throw new Error('PLUGIN_NOT_ENABLED');
    if (!installation.manifest.ui) throw new Error('PLUGIN_UI_UNAVAILABLE');
    const session = this.createSession();
    this.sessions.set(session, {
      pluginId,
      generation: installation.generation,
      createdAt: this.now(),
    });
    return PluginUiSessionDescriptorSchema.parse({
      session,
      protocolVersion: PLUGIN_UI_PROTOCOL_VERSION,
      plugin: { id: installation.manifest.id, version: installation.manifest.version },
      generation: installation.generation,
      // The session id rides in the URL so the sandboxed frame can learn it
      // before its first envelope; the resource parser ignores the query.
      url: `${pluginUiResourceUrl(
        installation.manifest.id,
        installation.manifest.version,
        installation.manifest.ui.entry,
      )}?session=${encodeURIComponent(session)}`,
      capabilities: [...installation.manifest.capabilities.imports],
      datasets: installation.manifest.context.datasets.map((dataset) => ({
        id: dataset.id,
        objectTypes: [...dataset.objectTypes],
        layers: [...dataset.layers],
      })),
      selection: this.deps.selectionSnapshot?.() ?? { revision: 0, entities: [] },
    });
  }

  close(session: string): void {
    this.sessions.delete(session);
  }

  /** Drops every session for one plugin; returns the invalidated nonces. */
  invalidate(pluginId: string): string[] {
    const removed: string[] = [];
    for (const [session, entry] of this.sessions) {
      if (entry.pluginId !== pluginId) continue;
      this.sessions.delete(session);
      removed.push(session);
    }
    return removed;
  }

  /** Drops every session; called when the profile runtime is torn down. */
  dispose(): void {
    this.sessions.clear();
  }

  private resolve(
    session: string,
  ): { installation: PluginInstallation } | { failure: PluginUiRemoteResponse } {
    const entry = this.sessions.get(session);
    if (!entry)
      return { failure: sessionFailure('BRIDGE_STALE_SESSION', 'Plugin UI session is not active') };
    const installation = this.deps.registry.installations.get(entry.pluginId);
    if (
      !installation ||
      installation.state !== 'enabled' ||
      installation.generation !== entry.generation
    ) {
      this.sessions.delete(session);
      return {
        failure: sessionFailure('BRIDGE_STALE_SESSION', 'Plugin UI session was invalidated'),
      };
    }
    return { installation };
  }

  private async dispatch(
    method: PluginUiBridgeMethod,
    params: Record<string, unknown>,
    installation: Readonly<PluginInstallation>,
  ): Promise<unknown> {
    switch (method) {
      case 'callTool': {
        const parsed = PluginUiCallToolParamsSchema.parse(params);
        if (parsed.capability.startsWith('plugin.')) {
          if (
            !parsed.capability.startsWith(`plugin.${installation.manifest.id}.`) ||
            !this.deps.invokePluginTool
          )
            throw Object.assign(new Error('Unavailable'), { code: 'UNAVAILABLE' });
          const result = await this.deps.invokePluginTool(
            installation.manifest.id,
            parsed.capability,
            parsed.input,
          );
          return PluginUiCallToolResultSchema.parse({ result });
        }
        const capabilities = this.deps.createCapabilities(installation);
        const result = await capabilities.require(parsed.capability as CapabilityId)(parsed.input);
        return PluginUiCallToolResultSchema.parse({ result });
      }
      case 'toolResult':
        PluginUiToolResultParamsSchema.parse(params);
        return PluginUiAckResultSchema.parse({ accepted: true });
      case 'hostContext': {
        const profileIdentity =
          params.includeProfileIdentity === true &&
          isOfficialBodySenseProfilePresentation(installation)
            ? await this.deps.profileIdentity?.(installation.manifest.id)
            : undefined;
        // Answered here, not in the renderer: the selection moves while the
        // frame is open and only Main owns its current value.
        return PluginUiHostContextResultSchema.parse({
          plugin: {
            id: installation.manifest.id,
            version: installation.manifest.version,
          },
          capabilities: [...installation.manifest.capabilities.imports],
          datasets: installation.manifest.context.datasets.map((dataset) => ({
            id: dataset.id,
            objectTypes: [...dataset.objectTypes],
            layers: [...dataset.layers],
          })),
          selection: this.deps.selectionSnapshot?.() ?? { revision: 0, entities: [] },
          ...(profileIdentity ? { profileIdentity } : {}),
        });
      }
      case 'openExternal': {
        const parsed = PluginUiOpenExternalParamsSchema.parse(params);
        if (!this.deps.openExternal)
          throw Object.assign(new Error('External links are unavailable'), { code: 'UNAVAILABLE' });
        await this.deps.openExternal(parsed.url);
        return PluginUiAckResultSchema.parse({ accepted: true });
      }
      case 'dispose':
        PluginUiDisposeParamsSchema.parse(params);
        return PluginUiAckResultSchema.parse({ accepted: true });
      default:
        throw Object.assign(new Error('Method is not handled by Main'), {
          code: 'BRIDGE_UNKNOWN_METHOD',
        });
    }
  }

  async request(session: string, raw: unknown): Promise<PluginUiRemoteResponse> {
    if (typeof raw === 'object' && raw !== null) {
      const method = (raw as { method?: unknown }).method;
      if (typeof method === 'string' && !REMOTE_METHODS.has(method))
        return sessionFailure(
          'BRIDGE_UNKNOWN_METHOD',
          `Bridge method "${method}" is not handled by the host process`,
        );
    }
    const parsed = PluginUiRemoteRequestSchema.safeParse(raw);
    if (!parsed.success)
      return sessionFailure('BRIDGE_INVALID_MESSAGE', 'Malformed bridge request');
    const resolved = this.resolve(session);
    if ('failure' in resolved) return resolved.failure;
    const method = parsed.data.method;
    const params = parsed.data.params;
    if (method === 'dispose') {
      this.sessions.delete(session);
      return { ok: true, result: PluginUiAckResultSchema.parse({ accepted: true }) };
    }
    const validated = PluginUiMethodParamsSchema[method].safeParse(params);
    if (!validated.success)
      return sessionFailure('BRIDGE_INVALID_MESSAGE', 'Invalid method params');
    try {
      const result = await this.dispatch(method, params, resolved.installation);
      const current = this.resolve(session);
      if ('failure' in current) return current.failure;
      return { ok: true, result };
    } catch (error) {
      const cause = error as { code?: unknown };
      const details = typeof cause.code === 'string' ? cause.code : undefined;
      // Never echo internal messages: they can carry ids or paths the plugin
      // must not see. Only the owner's stable capability code is exposed.
      return sessionFailure(
        'BRIDGE_TARGET_REJECTED',
        details ? 'Host rejected the capability call' : 'Host rejected the call',
        details,
      );
    }
  }
}
