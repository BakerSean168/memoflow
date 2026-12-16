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
 * discovery but stays unusable until the user explicitly binds it in
 * settings; that bind is the consent gesture that records a host grant for
 * the exact contribution signature. The grant alone gives no Agent access —
 * the per-Agent binding created by the same gesture is what the service
 * checks on every read/write. Grants persist in the Profile storage so a
 * restart keeps the authorized scope, while a plugin update that expands
 * its declaration changes the consent signature and the old grant (and any
 * binding made under it) stops matching.
 */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  MEMORY_MAX_TTL_MS,
  type MemoryRequest,
  type MemoryResult,
  type MemorySourceDescriptor,
} from '@memoflow/ai-contracts';
import {
  createMemoryService,
  type MemoryCallContext,
  type MemoryDestination,
  type MemoryProviderPort,
  type MemoryService,
  type MemorySource,
  type MemoryTurnContext,
  type MemoryTurnItem,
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
} from '../modules/ai/mnemosyne-memory';
import {
  TextMemoryFilePicker,
  createTextMemoryFileProvider,
  toMemoryFailure,
  type TextMemoryFileDialogs,
  type TextMemoryProvider,
} from '../modules/ai/text-memory-provider';
import {
  createPluginMemorySourceManager,
  type PluginMemoryAccess,
  type PluginMemoryAuthorizationPort,
  type PluginMemoryProviderFactory,
  type PluginMemorySourceDiscovery,
  type PluginMemorySourceManager,
} from '../plugins/plugin-memory-contributions';
import type { PluginRegistry } from '../plugins/plugin-registry';
import type { PluginRuntimeSupervisor } from '../plugins/plugin-runtime-supervisor';
import type { PluginToolRegistry } from '../plugins/plugin-tool-registry';
import { writeProfileDurableFile } from '../profile/profile-durable-file';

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
  /** Profile storage directory; bindings, grants and text sources live here. */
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

const GrantRecordSchema = z.strictObject({
  pluginId: z.string().min(1).max(256),
  contributionId: z.string().min(1).max(256),
  contributionKind: z.enum(['contextSource', 'memory']),
  consentKey: z.string().min(1).max(512),
  access: z.enum(['read', 'read_write']),
});
type GrantRecord = z.infer<typeof GrantRecordSchema>;

const GrantFileSchema = z.strictObject({
  version: z.literal(1),
  owner: z.strictObject({
    profileId: z.string().min(1).max(512),
    identityId: z.string().min(1).max(512),
  }),
  grants: z.array(GrantRecordSchema).max(200),
});

/**
 * Persisted explicit host grants for plugin memory contributions. A grant
 * records consent for one exact declaration signature; it is created only
 * by the bind gesture in the facade below and survives restarts. Corrupt or
 * foreign-owner files fail closed at composition time.
 */
class PluginMemoryGrantStore implements PluginMemoryAuthorizationPort {
  private readonly grants = new Map<string, GrantRecord>();
  private readonly listeners = new Set<() => void>();
  private saving: Promise<void> = Promise.resolve();

  private constructor(
    private readonly filename: string,
    private readonly owner: { profileId: string; identityId: string },
  ) {}

  static async load(
    storageDir: string,
    owner: { profileId: string; identityId: string },
  ): Promise<PluginMemoryGrantStore> {
    const store = new PluginMemoryGrantStore(
      path.join(storageDir, 'memory', 'plugin-authorizations.json'),
      owner,
    );
    let raw: string;
    try {
      raw = await fs.readFile(store.filename, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return store;
      throw error;
    }
    const parsed = GrantFileSchema.parse(JSON.parse(raw));
    if (
      parsed.owner.profileId !== owner.profileId ||
      parsed.owner.identityId !== owner.identityId
    ) {
      throw new Error('Plugin memory authorization store owner mismatch');
    }
    for (const grant of parsed.grants) {
      store.grants.set(PluginMemoryGrantStore.key(grant.pluginId, grant.contributionId), grant);
    }
    return store;
  }

  private static key(pluginId: string, contributionId: string): string {
    return `${pluginId}\0${contributionId}`;
  }

  grantFor(source: {
    pluginId: string;
    contribution: { id: string };
    consentKey: string;
  }): { access: PluginMemoryAccess; consentKey: string } | undefined {
    const grant = this.grants.get(
      PluginMemoryGrantStore.key(source.pluginId, source.contribution.id),
    );
    return grant && grant.consentKey === source.consentKey
      ? { access: grant.access, consentKey: grant.consentKey }
      : undefined;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get(pluginId: string, contributionId: string): GrantRecord | undefined {
    return this.grants.get(PluginMemoryGrantStore.key(pluginId, contributionId));
  }

  /** Apply and durably persist a grant change; rolls back on write failure. */
  async apply(
    next: GrantRecord | undefined,
    pluginId: string,
    contributionId: string,
  ): Promise<void> {
    const key = PluginMemoryGrantStore.key(pluginId, contributionId);
    const prior = this.grants.get(key);
    if (next) this.grants.set(key, next);
    else this.grants.delete(key);
    this.notify();
    const write = this.saving.then(() =>
      writeProfileDurableFile(
        this.filename,
        JSON.stringify({
          version: 1,
          owner: this.owner,
          grants: [...this.grants.values()],
        }) + '\n',
      ),
    );
    this.saving = write.catch(() => undefined);
    try {
      await write;
    } catch (error) {
      if (prior) this.grants.set(key, prior);
      else this.grants.delete(key);
      this.notify();
      throw error;
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // Observers cannot veto a committed host authorization change.
      }
    }
  }
}

interface PendingConsent {
  readonly agentInstanceId: string;
  readonly sourceId: string;
  readonly pluginId: string;
  readonly contributionId: string;
  readonly contributionKind: 'contextSource' | 'memory';
  readonly consentKey: string;
  readonly grantAccess: PluginMemoryAccess;
  readonly expiresAt: number;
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
  const openProviders = new Set<{ close(): Promise<void> }>();
  const externalHandles = new Set<McpMemoryProviderHandle>();
  const pendingConsents = new Map<string, PendingConsent>();
  const supervisorUnsubscribers: Array<() => void> = [];

  const grants = await PluginMemoryGrantStore.load(storageDir, { profileId, identityId });
  const picker = new TextMemoryFilePicker({ dialogs: dependencies.dialogs, now });

  const trackProvider = (provider: TextMemoryProvider): MemoryProviderPort => {
    openProviders.add(provider);
    return provider;
  };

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
    grantKey: stableKey([FILE_MEMORY_SOURCE_ID, 1]),
    generation: lifetime.signal,
    async select(context: MemoryCallContext): Promise<MemoryDestination> {
      const picked = await picker.pick({ signal: context.signal });
      if (picked.status === 'cancelled') return { status: 'cancelled' };
      if (picked.status === 'failed') return { status: picked.failure };
      try {
        const target = await picker.resolve(picked.selection.selectionId, {
          signal: context.signal,
        });
        const destinationRef = JSON.stringify({
          path: target.path,
          readOnly: target.readOnly,
        });
        if (destinationRef.length > 4096) return { status: 'failed' };
        return {
          status: 'ok',
          destinationRef,
          displayName: target.displayName,
          access: target.readOnly ? 'read' : 'read_write',
        };
      } catch (error) {
        return toMemoryFailure(error);
      } finally {
        picker.release(picked.selection.selectionId);
      }
    },
    open(destinationRef: string): MemoryProviderPort {
      let target: { path?: unknown; readOnly?: unknown };
      try {
        target = JSON.parse(destinationRef) as typeof target;
      } catch {
        throw new Error('Invalid file memory destination');
      }
      if (typeof target.path !== 'string' || !path.isAbsolute(target.path)) {
        throw new Error('Invalid file memory destination');
      }
      return trackProvider(
        createTextMemoryFileProvider({
          path: target.path,
          readOnly: target.readOnly === true,
        }),
      );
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
    async createText(_context: MemoryCallContext, text: string): Promise<MemoryDestination> {
      const id = randomUUID();
      const content = text.endsWith('\n') ? text : `${text}\n`;
      await writeProfileDurableFile(path.join(textDirectory, `${id}.md`), content);
      return {
        status: 'ok',
        destinationRef: id,
        displayName: 'Plain text',
        access: 'read_write',
      };
    },
    open(destinationRef: string): MemoryProviderPort {
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
          destinationRef,
        )
      ) {
        throw new Error('Invalid text memory destination');
      }
      return trackProvider(
        createTextMemoryFileProvider({ path: path.join(textDirectory, `${destinationRef}.md`) }),
      );
    },
  };

  // ── External MCP source (M07), only when host-configured ───────────────
  const external = dependencies.external;
  let externalHandle: McpMemoryProviderHandle | undefined;
  const externalDestinationRef = external
    ? stableKey(['external-memory', external.endpoint, external.bank])
    : undefined;
  const externalSource: MemorySource | undefined = external
    ? {
        descriptor: {
          sourceId: EXTERNAL_MEMORY_SOURCE_ID,
          contractVersion: 1,
          displayName: external.displayName ?? MNEMOSYNE_MEMORY_CONTRIBUTION.displayName,
          kind: 'external',
          capabilities: {
            search: true,
            ...((external.mapping ?? MNEMOSYNE_MEMORY_PACKAGE.mapping).get
              ? { get: true as const }
              : {}),
            ...((external.mapping ?? MNEMOSYNE_MEMORY_PACKAGE.mapping).remember
              ? { remember: true as const }
              : {}),
          },
        },
        // Remapping endpoint or bank rotates the grant: old bindings stop
        // matching instead of silently reading a different data space.
        grantKey: stableKey([EXTERNAL_MEMORY_SOURCE_ID, external.endpoint, external.bank]),
        generation: lifetime.signal,
        async select(): Promise<MemoryDestination> {
          // Selecting never connects; the first authorized preview does.
          return {
            status: 'ok',
            destinationRef: externalDestinationRef!,
            displayName: external.displayName ?? MNEMOSYNE_MEMORY_CONTRIBUTION.displayName,
            access: (external.mapping ?? MNEMOSYNE_MEMORY_PACKAGE.mapping).remember
              ? 'read_write'
              : 'read',
          };
        },
        open(destinationRef: string): MemoryProviderPort {
          if (destinationRef !== externalDestinationRef) {
            throw new Error('External memory destination no longer configured');
          }
          // One shared handle per destination so the provider revision
          // advances on confirmed writes and revalidation can see them.
          externalHandle ??= external.connect
            ? createMcpMemoryProvider({
                mapping: external.mapping ?? MNEMOSYNE_MEMORY_PACKAGE.mapping,
                connect: external.connect,
                bank: external.bank,
                authorized: () => !disposed && dependencies.isActive(),
                destinationLabel: external.displayName ?? 'External memory',
              })
            : MNEMOSYNE_MEMORY_PACKAGE.createProvider({
                endpoint: external.endpoint,
                bank: external.bank,
                authorized: () => !disposed && dependencies.isActive(),
                resolveCredential: external.resolveCredential,
              });
          externalHandles.add(externalHandle);
          return externalHandle.provider;
        },
      }
    : undefined;

  // ── Plugin contributions (M04) ──────────────────────────────────────────
  // A contribution that declares the Mnemosyne mapping shape is served by
  // the controlled MCP provider when the host configured that service;
  // every other contribution uses its host-only declared exports. The
  // factory returns undefined to fall back, so no plugin id is special
  // beyond the one declarative package M07 ships.
  const pluginExternalHandles = new Map<string, McpMemoryProviderHandle>();
  const providerFactory: PluginMemoryProviderFactory = (context) => {
    if (!external || context.contributionId !== MNEMOSYNE_MEMORY_CONTRIBUTION.id) {
      return undefined;
    }
    const cacheKey = `${context.contributionId}\0${context.consentKey}`;
    let handle = pluginExternalHandles.get(cacheKey);
    if (!handle) {
      handle = external.connect
        ? createMcpMemoryProvider({
            mapping: external.mapping ?? MNEMOSYNE_MEMORY_PACKAGE.mapping,
            connect: external.connect,
            bank: external.bank,
            authorized: () =>
              !disposed &&
              dependencies.isActive() &&
              grants.get(context.pluginId, context.contributionId)?.consentKey ===
                context.consentKey,
            destinationLabel: external.displayName ?? 'External memory',
          })
        : MNEMOSYNE_MEMORY_PACKAGE.createProvider({
            endpoint: external.endpoint,
            bank: external.bank,
            authorized: () =>
              !disposed &&
              dependencies.isActive() &&
              grants.get(context.pluginId, context.contributionId)?.consentKey ===
                context.consentKey,
            resolveCredential: external.resolveCredential,
          });
      pluginExternalHandles.set(cacheKey, handle);
      externalHandles.add(handle);
    }
    return handle.provider;
  };

  const pluginManager: PluginMemorySourceManager = createPluginMemorySourceManager({
    registry: dependencies.registry,
    tools: dependencies.tools,
    authorization: grants,
    providerFactory,
  });

  // The manager's grant key embeds the runtime generation, which rotates on
  // every Profile load; bindings must survive restarts under the same
  // consent, so the composed source pins identity to plugin + contribution
  // + consent signature. Generation invalidation still applies through the
  // manager's own generation signal and per-call currency checks.
  const wrappedPluginSources = new WeakMap<object, MemorySource>();
  const pluginSources = (): readonly MemorySource[] => {
    const discoveries = new Map(
      pluginManager.discover().map((entry) => [entry.contributionId, entry]),
    );
    return pluginManager.sources().map((source) => {
      const cached = wrappedPluginSources.get(source);
      if (cached) return cached;
      const entry = discoveries.get(source.descriptor.sourceId);
      const wrapped: MemorySource = {
        ...source,
        grantKey: stableKey([
          'plugin-memory',
          entry?.pluginId ?? source.descriptor.sourceId,
          source.descriptor.sourceId,
          entry?.consentKey ?? source.grantKey,
        ]),
      };
      wrappedPluginSources.set(source, wrapped);
      return wrapped;
    });
  };

  const sources = (): readonly MemorySource[] => {
    const plugins = pluginSources();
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
      store: new DesktopMemoryBindingStore(storageDir),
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

  const contextCurrent = (context: MemoryCallContext, agentInstanceId: string): boolean =>
    !disposed &&
    dependencies.isActive() &&
    context.profileId === profileId &&
    context.identityId === identityId &&
    context.agentInstanceId === agentInstanceId &&
    !context.signal.aborted;

  // ── Facade: consent-on-bind for plugin contributions ────────────────────
  const service: MemoryService = {
    async discover(context, request) {
      const result = await inner.discover(context, request);
      if (result.status !== 'ok') return result;
      const discoveries = pluginManager.discover();
      const known = new Set(result.value.sources.map((source) => source.sourceId));
      const extra: MemorySourceDescriptor[] = [];
      for (const entry of discoveries) {
        if (result.value.sources.length + extra.length >= 100) break;
        if (entry.available || known.has(entry.contributionId)) continue;
        if (!entry.declaredCapabilities.search && !entry.declaredCapabilities.get) continue;
        extra.push({
          sourceId: entry.contributionId,
          contractVersion: 1,
          displayName: entry.displayName,
          kind: 'external',
          capabilities: entry.declaredCapabilities,
        });
      }
      const unauthorizedIds = new Set(
        discoveries.filter((entry) => !entry.available).map((entry) => entry.contributionId),
      );
      return {
        status: 'ok',
        value: {
          sources: [...result.value.sources, ...extra],
          bindings: result.value.bindings.map((binding) =>
            binding.state === 'unavailable' && unauthorizedIds.has(binding.sourceId)
              ? { ...binding, state: 'unauthorized' as const }
              : binding,
          ),
        },
      };
    },

    async select(context, request: MemoryRequest<'select'>): Promise<MemoryResult<'select'>> {
      const entry = pluginManager
        .discover()
        .find((candidate) => candidate.contributionId === request.sourceId);
      if (!entry || entry.available) return inner.select(context, request);
      // Not-yet-authorized plugin contribution: selecting records intent
      // only. No grant is created and no provider is called until bind.
      if (!contextCurrent(context, request.agentInstanceId)) return { status: 'unauthorized' };
      if (!entry.declaredCapabilities.search && !entry.declaredCapabilities.get) {
        return { status: 'unavailable' };
      }
      const issuedAt = Math.floor(now());
      for (const [id, pending] of pendingConsents) {
        if (issuedAt >= pending.expiresAt) pendingConsents.delete(id);
      }
      const selectionId = randomUUID();
      pendingConsents.set(selectionId, {
        agentInstanceId: request.agentInstanceId,
        sourceId: request.sourceId,
        pluginId: entry.pluginId,
        contributionId: entry.contributionId,
        contributionKind: entry.contributionKind,
        consentKey: entry.consentKey,
        grantAccess:
          entry.contributionKind === 'memory' && entry.declaredCapabilities.remember
            ? 'read_write'
            : 'read',
        expiresAt: issuedAt + MEMORY_MAX_TTL_MS,
      });
      return {
        status: 'ok',
        value: {
          selectionId,
          displayName: entry.displayName,
          issuedAt,
          expiresAt: issuedAt + MEMORY_MAX_TTL_MS,
        },
      };
    },

    async bind(context, request: MemoryRequest<'bind'>): Promise<MemoryResult<'bind'>> {
      if (request.input.kind !== 'selection') return inner.bind(context, request);
      const pending = pendingConsents.get(request.input.selectionId);
      if (!pending) return inner.bind(context, request);
      pendingConsents.delete(request.input.selectionId);
      if (
        !contextCurrent(context, request.agentInstanceId) ||
        pending.agentInstanceId !== request.agentInstanceId ||
        pending.sourceId !== request.sourceId
      ) {
        return { status: 'unauthorized' };
      }
      if (now() >= pending.expiresAt) return { status: 'expired' };
      const entry = pluginManager
        .discover()
        .find((candidate) => candidate.contributionId === pending.contributionId);
      if (
        !entry ||
        entry.pluginId !== pending.pluginId ||
        entry.consentKey !== pending.consentKey
      ) {
        return { status: 'unauthorized' };
      }
      // The explicit bind is the consent gesture. The host grant covers the
      // declared operations; the per-Agent binding access chosen in the
      // same gesture is what the service enforces for that Agent.
      const prior = grants.get(pending.pluginId, pending.contributionId);
      const changed =
        !prior || prior.consentKey !== pending.consentKey || prior.access !== pending.grantAccess;
      if (changed) {
        try {
          await grants.apply(
            {
              pluginId: pending.pluginId,
              contributionId: pending.contributionId,
              contributionKind: pending.contributionKind,
              consentKey: pending.consentKey,
              access: pending.grantAccess,
            },
            pending.pluginId,
            pending.contributionId,
          );
        } catch {
          return { status: 'failed' };
        }
      }
      const rollback = async () => {
        if (!changed) return;
        // A prior grant may still back other Agents' bindings; only a
        // brand-new grant is safe to withdraw after a failed bind.
        if (!prior) {
          await grants
            .apply(undefined, pending.pluginId, pending.contributionId)
            .catch(() => undefined);
        }
      };
      const selected = await inner.select(context, {
        agentInstanceId: request.agentInstanceId,
        sourceId: request.sourceId,
      });
      if (selected.status !== 'ok') {
        await rollback();
        return selected;
      }
      const bound = await inner.bind(context, {
        ...request,
        input: { kind: 'selection', selectionId: selected.value.selectionId },
      });
      if (bound.status !== 'ok') await rollback();
      return bound;
    },

    revoke: (context, request) => inner.revoke(context, request),
    preview: (context, request) => inner.preview(context, request),
    prepare: (context, request) => inner.prepare(context, request),
    confirm: (context, request) => inner.confirm(context, request),
    cancel: (context, request) => inner.cancel(context, request),
    resolve: (context: MemoryTurnContext, refs) => inner.resolve(context, refs),
    revalidate: (context: MemoryTurnContext, items: readonly MemoryTurnItem[]) =>
      inner.revalidate(context, items),
    dispose: () => composed.dispose(),
  };

  const composed: ComposedMemory = {
    profileId,
    identityId,
    service,
    attachSupervisor(supervisor) {
      if (disposed) return;
      supervisorUnsubscribers.push(
        supervisor.addInvalidationListener((pluginId) => pluginManager.invalidate(pluginId)),
      );
    },
    discoverPluginSources: () => pluginManager.discover(),
    dispose() {
      disposePromise ??= (async () => {
        // 1. Invalidate bindings, handles and callbacks first.
        disposed = true;
        lifetime.abort();
        pendingConsents.clear();
        picker.close();
        for (const unsubscribe of supervisorUnsubscribers.splice(0)) {
          try {
            unsubscribe();
          } catch {
            // Already released.
          }
        }
        // 2. Cancel in-flight operations and drain durable commits.
        await pluginManager.dispose();
        await inner.dispose();
        // 3. Release connections and provider handles. User files and
        // remote data are never deleted by teardown.
        await Promise.allSettled([
          ...[...externalHandles].map((handle) => handle.dispose()),
          ...[...openProviders].map((provider) => provider.close()),
        ]);
        externalHandles.clear();
        pluginExternalHandles.clear();
        openProviders.clear();
      })();
      return disposePromise;
    },
  };
  return composed;
}
