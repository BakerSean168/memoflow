/**
 * Profile-scoped memory composition root (#1649, M11).
 *
 * One composition per active Profile owns every memory source the host can
 * offer: the built-in TXT/Markdown file source (M06 picker), the built-in
 * plain-text source, plugin context/memory contributions discovered host-side
 * (M04), and — only when the host operator configured one — a controlled
 * external MCP memory service (M07, Mnemosyne mapping by default). All of
 * them feed the single M05 memory service, which is handed to the AI
 * Electron module (M09 IPC) and to the BYOA runtime as its turn port (M08).
 * There is no second MCP exit and no global singleton: disposing this
 * composition invalidates bindings, handles and callbacks for the Profile.
 *
 * Authorization defaults closed. A plugin contribution is listed for
 * discovery but stays unusable until a user explicitly binds it in settings.
 * The durable Agent binding is the only consent record: the host derives
 * plugin permissions from committed bindings plus the installation identity
 * and contribution signature. Selecting a source never grants access or
 * contacts the provider; opening it is denied until the binding is durable.
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  type MemoryBindingRecord,
  createMemoryService,
  type MemoryCallContext,
  type MemoryDestination,
  type MemoryProviderPort,
  type MemoryService,
  type MemorySource,
} from '@memoflow/ai';
import type { MemorySourceDescriptor } from '@memoflow/ai-contracts';
import { DesktopMemoryBindingStore } from '../modules/ai/memory-binding-store';
import {
  createMcpMemoryProvider,
  type McpMemoryConnectionFactory,
  type McpMemoryMapping,
  type McpMemoryProviderHandle,
} from '../modules/ai/mcp-memory-provider';
import {
  MNEMOSYNE_MEMORY_CONTRIBUTION,
  MNEMOSYNE_MEMORY_PACKAGE,
} from '../modules/ai/mnemosyne-memory';
import { externalMemoryDisplayName } from '../modules/ai/external-memory-destination';
import {
  TextMemoryFilePicker,
  createTextMemoryFileProvider,
  stageTextFile,
  toMemoryFailure,
  type TextMemoryFileDialogs,
  type TextMemoryProvider,
} from '../modules/ai/text-memory-provider';
import {
  createPluginMemorySourceManager,
  pluginMemoryGrantKey,
  type PluginMemoryAccess,
  type PluginMemorySourceDiscovery,
} from '../plugins/plugin-memory-contributions';
import type { PluginRegistry } from '../plugins/plugin-registry';
import { createPluginResourceScope } from '../plugins/plugin-resource-scope';
import type { PluginRuntimeSupervisor } from '../plugins/plugin-runtime-supervisor';
import type { PluginToolRegistry } from '../plugins/plugin-tool-registry';

export const FILE_MEMORY_SOURCE_ID = 'memoflow.file';
export const TEXT_MEMORY_SOURCE_ID = 'memoflow.text';
export const EXTERNAL_MEMORY_SOURCE_ID = MNEMOSYNE_MEMORY_CONTRIBUTION.id;

/**
 * Host-configured external memory service. Absent means no external source
 * is offered and nothing connects. The credential is resolved by reference
 * at request time; it is never stored in the composition, the binding store
 * or any receipt. `connect`/`mapping` are the declarative replacement seam:
 * another service is another mapping plus connection factory, not new code.
 */
export interface ExternalMemoryConfig {
  readonly endpoint: string;
  readonly bank: string;
  readonly displayName?: string;
  readonly resolveCredential?: () => Promise<string | undefined>;
  readonly connect?: McpMemoryConnectionFactory;
  readonly mapping?: McpMemoryMapping;
  /**
   * Display name of the service template this destination belongs to. Used
   * only to label the destination when the user gave it no name of its own.
   */
  readonly serviceName?: string;
  /**
   * Provider factory of the service template. The host resolves it from the
   * shipped service registry, so the composition never asks which service it
   * is: the registry entry carries the mapping and the connection.
   */
  readonly createProvider?: MemoryServiceProviderFactory;
}

/**
 * Settings-driven external memory services (#1673, M19). The host reads the
 * Profile's configured services from the durable store before composing and
 * re-reads after every settings mutation; each configured service becomes one
 * external source. A source that disappears, rotates its grant or is disabled
 * invalidates bindings, selections and connections for its old destination.
 */
export interface ExternalMemorySourceConfig extends ExternalMemoryConfig {
  readonly configId: string;
  readonly serviceId: string;
  /**
   * Catalog source id for this destination. Multiple destinations of one
   * service template need distinct ids; callers derive it with
   * `memoryServiceSourceId(serviceId, configId)`. Falls back to `serviceId`
   * when omitted.
   */
  readonly sourceId?: string;
  readonly revision: number;
  readonly toolMap?: McpMemoryMapping;
}

/** Build the provider for one configured external destination. */
export type MemoryServiceProviderFactory = (options: {
  readonly endpoint: string;
  readonly bank: string;
  readonly mapping: McpMemoryMapping;
  readonly authorized: () => boolean;
  readonly resolveCredential?: () => Promise<string | undefined>;
  readonly timeoutMs?: number;
}) => McpMemoryProviderHandle;

export interface ComposeMemoryDependencies {
  readonly profileId: string;
  readonly identityId: string;
  /** Profile storage directory; bindings and text sources live here. */
  readonly storageDir: string;
  readonly dialogs: TextMemoryFileDialogs;
  readonly registry: Pick<PluginRegistry, 'installations' | 'subscribeGrants'>;
  readonly tools: Pick<PluginToolRegistry, 'checkCapability' | 'invokeHostOnly'>;
  /** Synchronous host truth: this Profile is still the active one. */
  readonly isActive: () => boolean;
  /**
   * Legacy host-environment external service (M11). Kept for operators who
   * still configure MEMOFLOW_MEMORY_MCP_*; see `main.ts` for the precedence
   * and dedup rule against settings-driven services.
   */
  readonly external?: ExternalMemoryConfig;
  /** Settings-driven external services (M19); may be empty. */
  readonly externalServices?: readonly ExternalMemorySourceConfig[];
  /** Re-evaluate external sources after a settings change. */
  readonly now?: () => number;
}

export interface ComposedMemory {
  readonly profileId: string;
  readonly identityId: string;
  /** M05 service facade: management port (M09) plus turn port (M08). */
  readonly service: MemoryService;
  /**
   * Wire plugin lifecycle invalidation once `composePlugins` has built the
   * supervisor (AI composes first, plugins fill the same tool registry).
   */
  attachSupervisor(supervisor: Pick<PluginRuntimeSupervisor, 'addInvalidationListener'>): void;
  /** Discovery metadata including not-yet-authorized plugin contributions. */
  discoverPluginSources(): readonly PluginMemorySourceDiscovery[];
  /**
   * Reconfigure settings-driven external services (#1673, M19). Changed,
   * disabled or removed destinations abort their old generation (selections,
   * drafts and connections); untouched services keep their connection.
   */
  refreshExternalServices(services: readonly ExternalMemorySourceConfig[]): Promise<void>;
  /** Invalidate first, then cancel in-flight work and release connections. */
  dispose(): Promise<void>;
}

function stableKey(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export async function composeMemory(
  dependencies: ComposeMemoryDependencies,
): Promise<ComposedMemory> {
  const { profileId, identityId, storageDir } = dependencies;
  if (!path.isAbsolute(storageDir)) {
    throw new Error('Memory storage directory must be absolute');
  }
  const now = dependencies.now ?? Date.now;
  const lifetime = new AbortController();
  let disposed = false;
  let disposePromise: Promise<void> | undefined;
  // One provider per destination: every Agent that binds the same file shares
  // its handle and write queue instead of opening a second writer.
  const openProviders = new Map<string, TextMemoryProvider>();
  /**
   * Plugin subscriptions, provider connections and open handles belong to one
   * Profile scope, so teardown releases each exactly once and one failing
   * release cannot skip the rest (M18; see `plugin-resource-scope`).
   */
  const pluginScope = createPluginResourceScope('memory-plugins');

  const picker = new TextMemoryFilePicker({ dialogs: dependencies.dialogs, now });

  // One queue per destination. Probe, preview and confirmation all open the
  // same destination and should not retain another handle on every request.
  function fileProvider(
    filename: string,
    readOnly = false,
    identityKey?: string,
  ): TextMemoryProvider {
    const key = JSON.stringify([filename, readOnly, identityKey]);
    let provider = openProviders.get(key);
    if (!provider) {
      provider = createTextMemoryFileProvider({
        path: filename,
        readOnly,
        ...(identityKey === undefined ? {} : { identityKey }),
      });
      openProviders.set(key, provider);
    }
    return provider;
  }

  // ── Built-in file source (M06) ──────────────────────────────────────────
  // The destination reference is the host-only picker target, persisted only
  // through the protected binding store; the renderer never sees the path.
  const fileSource: MemorySource = {
    descriptor: {
      sourceId: FILE_MEMORY_SOURCE_ID,
      contractVersion: 1,
      displayName: 'TXT / Markdown file',
      kind: 'file',
      capabilities: { get: true, remember: true },
    },
    // Rotated with the destination shape: the reference now pins file identity,
    // so bindings issued before the change must be authorized again.
    grantKey: stableKey([FILE_MEMORY_SOURCE_ID, 2]),
    generation: lifetime.signal,
    async select(context: MemoryCallContext): Promise<MemoryDestination> {
      const picked = await picker.pick({ signal: context.signal });
      if (picked.status === 'cancelled') return { status: 'cancelled' };
      if (picked.status === 'failed') return { status: picked.failure };
      try {
        const target = await picker.resolve(picked.selection.selectionId, {
          signal: context.signal,
        });
        // The identity key makes the reference specific to the file the user
        // actually chose: replacing the path later fails as a conflict instead
        // of inheriting the earlier consent.
        const destinationRef = JSON.stringify({
          path: target.path,
          identityKey: target.identityKey,
          readOnly: target.readOnly,
        });
        if (destinationRef.length > 4096) return { status: 'failed' };
        return {
          status: 'ok',
          destinationRef,
          displayName: target.displayName,
          async validate(signal) {
            const provider = createTextMemoryFileProvider(target);
            try {
              return await provider.probe(signal);
            } finally {
              await provider.close();
            }
          },
          access: target.readOnly ? 'read' : 'read_write',
        };
      } catch (error) {
        return toMemoryFailure(error);
      } finally {
        picker.release(picked.selection.selectionId);
      }
    },
    open(destinationRef: string): MemoryProviderPort {
      let target: { path?: unknown; identityKey?: unknown; readOnly?: unknown };
      try {
        target = JSON.parse(destinationRef) as typeof target;
      } catch {
        throw new Error('Invalid file memory destination');
      }
      if (
        typeof target.path !== 'string' ||
        !path.isAbsolute(target.path) ||
        typeof target.identityKey !== 'string' ||
        !target.identityKey ||
        typeof target.readOnly !== 'boolean'
      ) {
        throw new Error('Invalid file memory destination');
      }
      return fileProvider(target.path, target.readOnly, target.identityKey);
    },
  };

  // ── Built-in plain-text source (M06) ────────────────────────────────────
  // User text is stored as a Profile-private Markdown file so confirmed
  // appends and restarts behave exactly like the file source; the binding
  // only carries an opaque id, never the text itself.
  const textDirectory = path.join(storageDir, 'memory', 'text');
  const textSource: MemorySource = {
    descriptor: {
      sourceId: TEXT_MEMORY_SOURCE_ID,
      contractVersion: 1,
      displayName: 'Plain text',
      kind: 'text',
      capabilities: { get: true, remember: true },
    },
    grantKey: stableKey([TEXT_MEMORY_SOURCE_ID, 1]),
    generation: lifetime.signal,
    // Staging allocates an id only. The memory service publishes the file
    // inside the binding commit and discards it when that commit does not
    // land, so no unbound text is ever left on disk (interface agreed with
    // M17).
    stageText(text) {
      return stageTextFile({ directory: textDirectory, text });
    },
    open(destinationRef: string): MemoryProviderPort {
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
          destinationRef,
        )
      ) {
        throw new Error('Invalid text memory destination');
      }
      return fileProvider(path.join(textDirectory, `${destinationRef}.md`), false);
    },
  };

  // ── External MCP sources: legacy env config (M11) + settings-driven (M19) ─
  // A settings-driven service takes precedence over a legacy env service with
  // the same (endpoint, bank): the catalog never carries two sources for the
  // same destination, and the settings entry — with its mapped operations and
  // credential reference — wins. See `main.ts` for the exact dedup rule.
  //
  // #1665 semantics kept: (a) the user-visible destination label is the
  // configured name or a bounded origin (domain suffix + port, no path/query);
  // (b) a mapped `get` without an `{itemId}` placeholder is not an unfiltered
  // preview, so it must not be advertised as a read capability; (c) the grant
  // key includes the mapping so remapping rotates the grant.
  const legacyExternal = dependencies.external;
  interface ExternalRuntime {
    readonly sourceId: string;
    readonly config: ExternalMemoryConfig;
    readonly configId?: string;
    readonly mapping: McpMemoryMapping;
    readonly destinationRef: string;
    readonly descriptor: MemorySourceDescriptor;
    readonly grantKey: string;
    readonly previewAll: boolean;
    /** Aborted when this destination is disabled, changed or removed. */
    readonly generation: AbortController;
  }
  const settingsServices = [...(dependencies.externalServices ?? [])];
  const legacySuperseded = legacyExternal
    ? settingsServices.some(
        (service) =>
          service.endpoint === legacyExternal.endpoint && service.bank === legacyExternal.bank,
      )
    : false;
  const externalRuntimes: ExternalRuntime[] = [];
  const externalSourceByConfigKey = new Map<string, MemorySource>();
  const externalHandlesByRuntimeKey = new Map<string, McpMemoryProviderHandle>();
  const externalHandles = new Set<McpMemoryProviderHandle>();
  const generationSignalHandles = new Map<AbortController, McpMemoryProviderHandle>();

  /** A `get` without an `{itemId}` placeholder is not an unfiltered preview. */
  function mappingPreviewAll(mapping: McpMemoryMapping): boolean {
    return Boolean(
      mapping.get &&
      !Object.values(mapping.get.args).some(
        (value) => typeof value === 'string' && value.includes('{itemId}'),
      ),
    );
  }

  function buildExternalRuntime(
    sourceId: string,
    config: ExternalMemoryConfig,
    mapping: McpMemoryMapping,
    configId?: string,
  ): ExternalRuntime {
    const displayName = externalMemoryDisplayName(
      config.endpoint,
      config.displayName,
      config.serviceName,
    );
    const destinationRef = stableKey(['external-memory', config.endpoint, config.bank]);
    const previewAll = mappingPreviewAll(mapping);
    const readable = Boolean(mapping.search) || previewAll;
    const capabilities = {
      ...(mapping.search ? { search: true as const } : {}),
      ...(previewAll ? { get: true as const } : {}),
      ...(mapping.remember ? { remember: true as const } : {}),
    };
    const generation = new AbortController();
    const runtimeKey = configId ?? `legacy:${sourceId}:${config.endpoint}:${config.bank}`;
    generation.signal.addEventListener('abort', () => {
      // Any change/disable aborts in-flight reads and drafts for the old
      // destination; the connection handle is released by its own dispose.
      const held = generationSignalHandles.get(generation);
      if (held) {
        externalHandles.delete(held);
        externalHandlesByRuntimeKey.delete(runtimeKey);
        void held.dispose().catch(() => undefined);
      }
    });
    return {
      sourceId,
      ...(configId ? { configId } : {}),
      config,
      mapping,
      destinationRef,
      descriptor: {
        sourceId,
        contractVersion: 1,
        displayName,
        kind: 'external',
        capabilities: readable ? capabilities : { search: true as const },
      },
      // Remapping endpoint, bank or mapping rotates the grant: old bindings
      // stop matching instead of silently reading a different data space.
      grantKey: stableKey([sourceId, config.endpoint, config.bank, mapping]),
      previewAll,
      generation,
    };
  }

  function externalSourceFor(runtime: ExternalRuntime): MemorySource {
    const runtimeKey =
      runtime.configId ??
      `legacy:${runtime.sourceId}:${runtime.config.endpoint}:${runtime.config.bank}`;
    const source: MemorySource = {
      descriptor: runtime.descriptor,
      grantKey: runtime.grantKey,
      generation: AbortSignal.any([lifetime.signal, runtime.generation.signal]),
      async select(): Promise<MemoryDestination> {
        // Selecting never connects; the first authorized preview does.
        return {
          status: 'ok',
          destinationRef: runtime.destinationRef,
          displayName: runtime.descriptor.displayName,
          access: runtime.mapping.remember ? 'read_write' : 'read',
        };
      },
      open(destinationRef: string): MemoryProviderPort {
        if (destinationRef !== runtime.destinationRef) {
          throw new Error('Invalid external memory destination');
        }
        // One shared handle per destination so the provider revision advances
        // on confirmed writes and revalidation can see them.
        let handle = externalHandlesByRuntimeKey.get(runtimeKey);
        if (!handle) {
          const authorized = () => !disposed && dependencies.isActive();
          const created = runtime.config.connect
            ? createMcpMemoryProvider({
                mapping: runtime.mapping,
                connect: runtime.config.connect,
                bank: runtime.config.bank,
                authorized,
                destinationLabel: runtime.descriptor.displayName,
              })
            : runtime.config.createProvider
              ? runtime.config.createProvider({
                  endpoint: runtime.config.endpoint,
                  bank: runtime.config.bank,
                  mapping: runtime.mapping,
                  authorized,
                  resolveCredential: runtime.config.resolveCredential,
                })
              : // Legacy host-environment service (M11): it is a Mnemosyne
                // deployment by definition, so it keeps the Mnemosyne package.
                MNEMOSYNE_MEMORY_PACKAGE.createProvider({
                  endpoint: runtime.config.endpoint,
                  bank: runtime.config.bank,
                  mapping: runtime.mapping,
                  authorized,
                  resolveCredential: runtime.config.resolveCredential,
                });
          handle = created;
          externalHandlesByRuntimeKey.set(runtimeKey, created);
          externalHandles.add(created);
          generationSignalHandles.set(runtime.generation, created);
        }
        return handle.provider;
      },
    };
    return source;
  }

  // One runtime per settings-driven service; the source key is the config id
  // so multiple destinations of one template never collide.
  const LEGACY_EXTERNAL_KEY = 'legacy-env';
  const addExternalRuntime = (service: ExternalMemorySourceConfig): void => {
    const runtime = buildExternalRuntime(
      service.sourceId ?? service.serviceId,
      service,
      service.toolMap ?? service.mapping ?? MNEMOSYNE_MEMORY_PACKAGE.mapping,
      service.configId,
    );
    externalRuntimes.push(runtime);
    externalSourceByConfigKey.set(service.configId, externalSourceFor(runtime));
  };
  for (const service of settingsServices) addExternalRuntime(service);
  // Legacy env service keeps its own key; it is invalidated with the
  // composition, never by a settings change.
  if (legacyExternal && !legacySuperseded) {
    const runtime = buildExternalRuntime(
      EXTERNAL_MEMORY_SOURCE_ID,
      {
        ...legacyExternal,
        // The legacy host-environment service is a Mnemosyne deployment by
        // definition; it keeps naming itself in the consent label.
        serviceName: MNEMOSYNE_MEMORY_CONTRIBUTION.displayName,
      },
      legacyExternal.mapping ?? MNEMOSYNE_MEMORY_PACKAGE.mapping,
      LEGACY_EXTERNAL_KEY,
    );
    externalRuntimes.push(runtime);
    externalSourceByConfigKey.set(LEGACY_EXTERNAL_KEY, externalSourceFor(runtime));
  }

  /**
   * Re-read the settings-driven external services after a settings mutation.
   *
   * Rules (M19):
   * - A service whose config id still exists keeps its runtime when its
   *   effective target (endpoint, bank, mapping, display name) is unchanged.
   * - A service whose target changed is replaced: the old generation is
   *   aborted (invalidating selections, drafts and the shared handle) and its
   *   grantKey rotation already makes old bindings stop matching.
   * - A removed service loses its source entirely; its old bindings report
   *   `unavailable` without touching remote data.
   * - A newly added service becomes a new source (unverified until the user
   *   probes it and binds it).
   * No remote data is migrated or deleted by any of this.
   */
  async function refreshExternalServices(
    next: readonly ExternalMemorySourceConfig[],
  ): Promise<void> {
    const nextById = new Map(next.map((service) => [service.configId, service]));
    // 1. Abort runtimes that were removed or changed (the legacy env service
    // is never touched by a settings change).
    for (const runtime of [...externalRuntimes]) {
      if (runtime.configId === LEGACY_EXTERNAL_KEY) continue;
      const incoming = runtime.configId ? nextById.get(runtime.configId) : undefined;
      const unchanged =
        incoming !== undefined &&
        incoming.endpoint === runtime.config.endpoint &&
        incoming.bank === runtime.config.bank &&
        (incoming.sourceId ?? incoming.serviceId) === runtime.sourceId &&
        JSON.stringify(incoming.toolMap ?? incoming.mapping ?? MNEMOSYNE_MEMORY_PACKAGE.mapping) ===
          JSON.stringify(runtime.mapping) &&
        externalMemoryDisplayName(incoming.endpoint, incoming.displayName, incoming.serviceName) ===
          runtime.descriptor.displayName;
      if (unchanged) continue;
      runtime.generation.abort();
      if (runtime.configId) {
        externalSourceByConfigKey.delete(runtime.configId);
        externalRuntimes.splice(externalRuntimes.indexOf(runtime), 1);
      }
    }
    // 2. Add runtimes for new/changed services.
    for (const service of next) {
      if (externalSourceByConfigKey.has(service.configId)) continue;
      addExternalRuntime(service);
    }
  }

  // Plugin contributions use their own host-only exports. A configured
  // transport belongs exclusively to the host, never to a matching plugin id.
  const store = new DesktopMemoryBindingStore(storageDir);
  const grants = new Map<string, PluginMemoryAccess>();
  function updateGrants(records: readonly MemoryBindingRecord[]) {
    grants.clear();
    for (const record of records) {
      if (grants.get(record.grantKey) !== 'read_write') {
        grants.set(record.grantKey, record.access);
      }
    }
  }
  const pluginManager = createPluginMemorySourceManager({
    registry: dependencies.registry,
    tools: dependencies.tools,
    authorization: {
      grantFor({ pluginId, contribution, consentKey }) {
        const installationId = dependencies.registry.installations.get(pluginId)?.installationId;
        if (!installationId) return undefined;
        const access = grants.get(
          pluginMemoryGrantKey(pluginId, contribution.id, consentKey, installationId),
        );
        return access && { access, consentKey };
      },
    },
  });

  const sources = (): readonly MemorySource[] => {
    const plugins = pluginManager.bindingSources();
    const pluginIds = new Set(plugins.map((source) => source.descriptor.sourceId));
    const external = [...externalSourceByConfigKey.values()].filter(
      (source) => !pluginIds.has(source.descriptor.sourceId),
    );
    return [fileSource, textSource, ...external, ...plugins];
  };

  let inner: MemoryService;
  try {
    inner = await createMemoryService({
      profileId,
      identityId,
      store: {
        async load(owner) {
          const records = await store.load(owner);
          updateGrants(records);
          return records;
        },
        async save(owner, records, check) {
          await store.save(owner, records, check);
          updateGrants(records);
        },
      },
      sources,
      isCurrent: (context) =>
        !disposed &&
        dependencies.isActive() &&
        context.profileId === profileId &&
        context.identityId === identityId,
      now,
    });
  } catch (error) {
    // Startup failure must not leak subscriptions or picker grants into a
    // degraded Profile that continues without memory.
    disposed = true;
    lifetime.abort();
    picker.close();
    await pluginManager.dispose().catch(() => undefined);
    throw error;
  }

  const composed: ComposedMemory = {
    profileId,
    identityId,
    service: { ...inner, dispose: () => composed.dispose() },
    attachSupervisor(supervisor) {
      if (disposed) return;
      pluginScope.track(
        supervisor.addInvalidationListener((pluginId) => pluginManager.invalidate(pluginId)),
        'supervisor-invalidation',
      );
    },
    discoverPluginSources: () => pluginManager.discover(),
    refreshExternalServices: (services) => {
      if (disposed) return Promise.resolve();
      return refreshExternalServices(services);
    },
    dispose() {
      disposePromise ??= (async () => {
        // 1. Invalidate bindings, handles and callbacks first. The lifetime
        // aborts before any await, so a late provider result cannot be
        // delivered while connections below are still closing.
        disposed = true;
        lifetime.abort();
        picker.close();
        // 2. Cancel in-flight operations and drain durable commits.
        await pluginManager.dispose();
        await inner.dispose();
        // 3. Release plugin subscriptions, connections and provider handles.
        // One failing release is reported but never skips the others, and the
        // same dispose is never run twice. User files and remote data are
        // never deleted by teardown.
        await pluginScope.release();
        await Promise.allSettled([
          ...[...externalHandles].map((handle) => handle.dispose()),
          ...[...openProviders.values()].map((provider) => provider.close()),
        ]);
        externalHandles.clear();
        externalHandlesByRuntimeKey.clear();
        openProviders.clear();
      })();
      return disposePromise;
    },
  };
  return composed;
}
