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
  externalMemoryDisplayName,
} from '../modules/ai/mnemosyne-memory';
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
}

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
  readonly external?: ExternalMemoryConfig;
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

  // ── External MCP source (M07), only when host-configured ───────────────
  const external = dependencies.external;
  let externalHandle: McpMemoryProviderHandle | undefined;
  function externalSourceFor(config: ExternalMemoryConfig): MemorySource | undefined {
    const mapping = config.mapping ?? MNEMOSYNE_MEMORY_PACKAGE.mapping;
    // A get-by-id operation is not an unfiltered preview. The public get
    // request intentionally carries no provider record id.
    const previewAll =
      mapping.get &&
      !Object.values(mapping.get.args).some(
        (value) => typeof value === 'string' && value.includes('{itemId}'),
      );
    if (!mapping.search && !previewAll) return undefined;
    const destination = stableKey(['external-memory', config.endpoint, config.bank]);
    const displayName = externalMemoryDisplayName(config.endpoint, config.displayName);
    const authorized = () => !disposed && dependencies.isActive();
    return {
      descriptor: {
        sourceId: EXTERNAL_MEMORY_SOURCE_ID,
        contractVersion: 1,
        displayName,
        kind: 'external',
        capabilities: {
          ...(mapping.search ? { search: true } : {}),
          ...(previewAll ? { get: true } : {}),
          ...(mapping.remember ? { remember: true } : {}),
        },
      },
      grantKey: stableKey([EXTERNAL_MEMORY_SOURCE_ID, config.endpoint, config.bank, mapping]),
      generation: lifetime.signal,
      async select() {
        return {
          status: 'ok',
          destinationRef: destination,
          displayName,
          access: mapping.remember ? 'read_write' : 'read',
        };
      },
      open(destinationRef) {
        if (destinationRef !== destination) throw new Error('Invalid external memory destination');
        externalHandle ??= config.connect
          ? createMcpMemoryProvider({
              mapping,
              connect: config.connect,
              bank: config.bank,
              authorized,
              destinationLabel: displayName,
            })
          : MNEMOSYNE_MEMORY_PACKAGE.createProvider({
              endpoint: config.endpoint,
              mapping,
              bank: config.bank,
              authorized,
              resolveCredential: config.resolveCredential,
            });
        return externalHandle.provider;
      },
    };
  }
  const externalSource = external && externalSourceFor(external);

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
    return [
      fileSource,
      textSource,
      // A plugin declaring the same external contribution wins over the
      // built-in registration; the catalog never carries duplicate ids.
      ...(externalSource && !pluginIds.has(externalSource.descriptor.sourceId)
        ? [externalSource]
        : []),
      ...plugins,
    ];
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
          externalHandle?.dispose(),
          ...[...openProviders.values()].map((provider) => provider.close()),
        ]);
        openProviders.clear();
      })();
      return disposePromise;
    },
  };
  return composed;
}
