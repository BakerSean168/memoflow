import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { MemoryCallContext, MemoryProviderPort } from '@memoflow/ai';
import {
  MemoryCapabilitiesSchema,
  MemoryFailureSchema,
  type MemoryCapabilities,
  type MemoryFailure,
  type MemorySourceDescriptor,
} from '@memoflow/ai-contracts';
import {
  PluginContextSourceContributionSchema,
  PluginMemoryContributionSchema,
  type PluginMemoryContribution,
  type PluginManifest,
} from '@memoflow/plugin-contracts';
import type { PluginInstallation, PluginRegistry } from './plugin-registry';
import type { PluginRuntimeSupervisor } from './plugin-runtime-supervisor';
import type { PluginTool, PluginToolRegistry } from './plugin-tool-registry';
import {
  contributionConsentKey,
  type PluginContribution,
  type PluginContributionKind,
} from './plugin-contributions';

/**
 * M04 host-only resolution for M03 `contributes.contextSources` / `contributes.memory`.
 *
 * A contribution becomes callable only when its plugin is enabled,
 * its generation is current, its declaration maps declared exports of the same
 * plugin with the right read/write effects, and the host has an explicit grant
 * for the exact permission signature the user consented to. The legacy
 * `plugin_grants` full-declaration fallback never counts as memory consent.
 * Binding and read/read_write access remain M05's responsibility; this module
 * exposes discovery metadata, binding-only selection for declared destinations,
 * plus the M01 `MemoryProviderPort` adapter.
 */

export type PluginMemoryAccess = 'read' | 'read_write';

export interface PluginMemoryConsentSource {
  readonly pluginId: string;
  readonly contributionKind: PluginContributionKind;
  readonly contribution: PluginContribution;
  readonly consentKey: string;
}

export interface PluginMemoryAuthorizationGrant {
  readonly access: PluginMemoryAccess;
  readonly consentKey: string;
}

/**
 * Host-owned explicit authorization port. It must be supplied by M05/M11 (or a
 * test double); absence denies every contribution. The grant carries the exact
 * consent key so an update that changes operations/exports cannot reuse it.
 */
export interface PluginMemoryAuthorizationPort {
  grantFor(source: PluginMemoryConsentSource): PluginMemoryAuthorizationGrant | undefined;
  subscribe?(listener: () => void): () => void;
}

/** Small host-side store for tests and M11 wiring; callers may persist elsewhere. */
export function createPluginMemoryAuthorizationStore() {
  const grants = new Map<string, PluginMemoryAuthorizationGrant>();
  const listeners = new Set<() => void>();
  const key = (pluginId: string, contributionId: string) => `${pluginId}\0${contributionId}`;
  const notify = () => {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Observers cannot veto a committed host authorization change.
      }
    }
  };
  return {
    grant(
      pluginId: string,
      contribution: PluginContribution,
      access: PluginMemoryAccess,
    ): PluginMemoryAuthorizationGrant {
      const consentKey = contributionConsentKey(pluginId, contribution);
      const grant = { access, consentKey };
      grants.set(key(pluginId, contribution.id), grant);
      notify();
      return grant;
    },
    revoke(pluginId: string, contributionId: string): void {
      if (grants.delete(key(pluginId, contributionId))) notify();
    },
    clear(): void {
      if (grants.size === 0) return;
      grants.clear();
      notify();
    },
    grantFor(source: PluginMemoryConsentSource): PluginMemoryAuthorizationGrant | undefined {
      const grant = grants.get(key(source.pluginId, source.contribution.id));
      return grant && grant.consentKey === source.consentKey ? grant : undefined;
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export interface PluginMemoryProviderContext {
  readonly pluginId: string;
  readonly contributionKind: PluginContributionKind;
  readonly contribution: PluginContribution;
  readonly contributionId: string;
  readonly installation: Readonly<PluginInstallation>;
  readonly access: PluginMemoryAccess;
  readonly consentKey: string;
  readonly signal: AbortSignal;
}

/**
 * M07 seam for controlled standard MCP connections. Returning a provider uses
 * it instead of the declaration-export adapter; returning undefined falls back
 * to the package-local export path. Credentials, banks and transport stay in
 * the injected provider closure.
 */
export type PluginMemoryProviderFactory = (
  context: PluginMemoryProviderContext,
) => MemoryProviderPort | undefined;

export interface PluginMemorySourceDiscovery {
  readonly pluginId: string;
  readonly contributionId: string;
  readonly contributionKind: PluginContributionKind;
  readonly displayName: string;
  readonly description?: string;
  readonly contractVersion: 1;
  readonly consentKey: string;
  readonly declaredCapabilities: MemoryCapabilities;
  readonly capabilities: MemoryCapabilities;
  readonly authorization?: PluginMemoryAccess;
  readonly available: boolean;
}

export interface PluginMemoryDestinationOk {
  readonly status: 'ok';
  readonly destinationRef: string;
  readonly displayName: string;
  readonly access: PluginMemoryAccess;
}
export type PluginMemoryDestination = MemoryFailure | PluginMemoryDestinationOk;

/** Structurally compatible with M05 `MemorySource`. */
export interface PluginMemorySource {
  readonly descriptor: MemorySourceDescriptor;
  readonly grantKey: string;
  readonly generation: AbortSignal;
  select?(context: MemoryCallContext): Promise<PluginMemoryDestination>;
  open(
    destinationRef: string,
    signal: AbortSignal,
  ): MemoryProviderPort | Promise<MemoryProviderPort>;
}

export interface PluginMemorySourceManagerDeps {
  readonly registry: Pick<PluginRegistry, 'installations' | 'subscribeGrants'>;
  readonly tools: Pick<PluginToolRegistry, 'checkCapability' | 'invokeHostOnly'>;
  readonly supervisor?: Pick<PluginRuntimeSupervisor, 'addInvalidationListener'>;
  readonly authorization?: PluginMemoryAuthorizationPort;
  readonly providerFactory?: PluginMemoryProviderFactory;
}

const ProviderItemSchema = z
  .object({
    id: z.string().min(1),
    text: z.string().refine((value) => value.trim().length > 0),
    truncated: z.boolean(),
  })
  .strict();

const ReadOkSchema = z
  .object({
    status: z.literal('ok'),
    revision: z.string().min(1),
    items: z.array(ProviderItemSchema),
  })
  .strict();
const ReadResultSchema = z.union([MemoryFailureSchema, ReadOkSchema]);
const ProbeOkSchema = z
  .object({
    status: z.literal('ok'),
    capabilities: MemoryCapabilitiesSchema,
    revision: z.string().min(1),
  })
  .strict();
const RememberResultSchema = z.union([
  z.object({ status: z.literal('saved'), revision: z.string().min(1) }).strict(),
  z.object({ status: z.literal('unknown') }).strict(),
  MemoryFailureSchema,
]);

const SearchInputSchema = z
  .object({
    query: z.string(),
    limit: z.number().int().min(0).max(1000),
    maxChars: z.number().int().min(0).max(1_000_000),
  })
  .strict();
const GetInputSchema = z
  .object({
    itemId: z.string().min(1).max(1000).optional(),
    limit: z.number().int().min(0).max(1000),
    maxChars: z.number().int().min(0).max(1_000_000),
  })
  .strict();
const RememberInputSchema = z
  .object({
    text: z.string().min(1),
    expectedRevision: z.string().min(1),
    draftId: z.string().min(1),
  })
  .strict();

interface CollectedEntry {
  readonly pluginId: string;
  readonly contributionId: string;
  readonly contributionKind: PluginContributionKind;
  readonly contribution: PluginContribution;
  readonly installation: Readonly<PluginInstallation>;
  readonly generation: number;
  readonly consentKey: string;
  readonly access?: PluginMemoryAccess;
  readonly declaredCapabilities: MemoryCapabilities;
  readonly capabilities: MemoryCapabilities;
  readonly ready: boolean;
  readonly available: boolean;
  readonly signature: string;
}

interface ActiveSource {
  readonly signature: string;
  readonly controller: AbortController;
  readonly source: PluginMemorySource;
  readonly entry: CollectedEntry;
  readonly pluginId: string;
}

const failure = (status: MemoryFailure['status']): MemoryFailure => ({ status });
// Stable across process restarts, but rotated by any consent surface change.
// Runtime generation is enforced independently via the source AbortSignal.
export function pluginMemoryGrantKey(pluginId: string, contributionId: string, consentKey: string) {
  return createHash('sha256')
    .update(JSON.stringify(['plugin-memory', pluginId, contributionId, consentKey]))
    .digest('hex');
}

function errorFailure(error: unknown, callerSignal: AbortSignal, sourceAborted: boolean) {
  if (sourceAborted) return failure('unauthorized');
  if (callerSignal.aborted) return failure('cancelled');
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'TIMEOUT') return failure('timeout');
  if (code === 'CANCELLED') return failure('cancelled');
  if (error instanceof z.ZodError) return failure('failed');
  if (code === 'UNAVAILABLE') return failure('unavailable');
  return failure('failed');
}

function validateReadItems(
  result: z.infer<typeof ReadOkSchema>,
  limit: number,
  maxChars: number,
): boolean {
  if (result.items.length > limit) return false;
  let chars = 0;
  for (const item of result.items) {
    if (item.text.trim().length === 0) return false;
    chars += item.text.length;
  }
  return chars <= maxChars;
}

function contributionFor(
  manifest: PluginManifest,
  kind: PluginContributionKind,
  contributionId: string,
): PluginContribution | undefined {
  if (kind === 'memory') {
    return manifest.contributes?.memory.find((item) => item.id === contributionId);
  }
  return manifest.contributes?.contextSources.find((item) => item.id === contributionId);
}

function parseContribution(
  kind: PluginContributionKind,
  raw: unknown,
): PluginContribution | undefined {
  const parsed =
    kind === 'memory'
      ? PluginMemoryContributionSchema.safeParse(raw)
      : PluginContextSourceContributionSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function effectiveCapabilities(
  kind: PluginContributionKind,
  contribution: PluginContribution,
  access: PluginMemoryAccess | undefined,
): { declared: MemoryCapabilities; effective: MemoryCapabilities } {
  const operations = contribution.operations;
  const declared: MemoryCapabilities = {
    ...(operations.search ? { search: true as const } : {}),
    ...(operations.get ? { get: true as const } : {}),
    ...(kind === 'memory' && rememberOperation(contribution) ? { remember: true as const } : {}),
  };
  const effective: MemoryCapabilities = {
    ...(operations.search ? { search: true as const } : {}),
    ...(operations.get ? { get: true as const } : {}),
    ...(kind === 'memory' && rememberOperation(contribution) && access === 'read_write'
      ? { remember: true as const }
      : {}),
  };
  return { declared, effective };
}

function operationEffect(operation: string): PluginTool['effect'] {
  return operation === 'remember' ? 'write' : 'read';
}

/** Only memory contributions declare `remember`; context sources never do. */
function rememberOperation(contribution: PluginContribution) {
  return (contribution as PluginMemoryContribution).operations.remember;
}

/**
 * Builds a per-profile source manager. M11 should pass it the same registry,
 * tool registry and supervisor used by `composePlugins`, then wire M05 with
 * `sources: () => manager.bindingSources()` for declared destinations that can
 * be selected before consent, use `manager.sources()` only for authorized
 * callers, expose discovery UI with `manager.discover()`, and call `dispose()`
 * during profile teardown.
 */
export function createPluginMemorySourceManager(deps: PluginMemorySourceManagerDeps) {
  const active = new Map<string, ActiveSource>();
  const unsubscribers: Array<() => void> = [];
  let disposed = false;

  function authorizationFor(
    pluginId: string,
    kind: PluginContributionKind,
    contribution: PluginContribution,
    consentKey: string,
  ): PluginMemoryAccess | undefined {
    const grant = deps.authorization?.grantFor({
      pluginId,
      contributionKind: kind,
      contribution,
      consentKey,
    });
    if (!grant || grant.consentKey !== consentKey) return undefined;
    if (grant.access !== 'read' && grant.access !== 'read_write') return undefined;
    // Context sources are read-only by contract even if a host grant says otherwise.
    return kind === 'contextSource' ? 'read' : grant.access;
  }

  function collectEntries(): CollectedEntry[] {
    const entries: CollectedEntry[] = [];
    if (disposed) return entries;
    const seen = new Set<string>();
    const ambiguous = new Set<string>();
    for (const installation of deps.registry.installations.values()) {
      if (installation.state !== 'enabled') continue;
      const pluginId = installation.manifest.id;
      const declaredExports = new Set(installation.manifest.capabilities.exports);
      for (const kind of ['contextSource', 'memory'] as const) {
        const rawList =
          kind === 'memory'
            ? (installation.manifest.contributes?.memory ?? [])
            : (installation.manifest.contributes?.contextSources ?? []);
        for (const raw of rawList) {
          const contribution = parseContribution(kind, raw);
          if (!contribution) continue;
          if (!contribution.id.startsWith(pluginId + '.')) continue;
          if (seen.has(contribution.id)) {
            ambiguous.add(contribution.id);
            continue;
          }
          seen.add(contribution.id);
          let declarationValid = true;
          for (const [operation, mapped] of Object.entries(contribution.operations)) {
            if (!mapped) continue;
            if (
              !mapped.export.startsWith(`plugin.${pluginId}.`) ||
              !declaredExports.has(mapped.export)
            ) {
              declarationValid = false;
              break;
            }
          }
          if (!declarationValid) continue;
          let ready = true;
          if (!deps.providerFactory) {
            for (const [operation, mapped] of Object.entries(contribution.operations)) {
              if (!mapped) continue;
              try {
                const access = deps.tools.checkCapability(mapped.export, {
                  ownerPluginId: pluginId,
                  effect: operationEffect(operation),
                  allowHostOnly: true,
                });
                access.assert();
              } catch {
                ready = false;
                break;
              }
            }
          }
          const consentKey = contributionConsentKey(pluginId, contribution);
          const access = authorizationFor(pluginId, kind, contribution, consentKey);
          const { declared, effective } = effectiveCapabilities(kind, contribution, access);
          const available =
            ready && access !== undefined && (effective.search === true || effective.get === true);
          const signature = createHash('sha256')
            .update(
              JSON.stringify([
                pluginId,
                installation.generation,
                kind,
                contribution.id,
                consentKey,
                access ?? null,
                ready,
                available,
              ]),
            )
            .digest('hex');
          entries.push({
            pluginId,
            contributionId: contribution.id,
            contributionKind: kind,
            contribution,
            installation,
            generation: installation.generation,
            consentKey,
            access,
            declaredCapabilities: declared,
            capabilities: effective,
            ready,
            available,
            signature,
          });
        }
      }
    }
    return entries.filter((entry) => !ambiguous.has(entry.contributionId));
  }

  function sourceStillCurrent(entry: CollectedEntry, controller: AbortController): boolean {
    if (disposed || controller.signal.aborted) return false;
    const current = active.get(entry.contributionId);
    if (!current || current.controller !== controller || current.signature !== entry.signature) {
      return false;
    }
    const installation = deps.registry.installations.get(entry.pluginId);
    if (
      !installation ||
      installation.state !== 'enabled' ||
      installation.generation !== entry.generation
    ) {
      return false;
    }
    const contribution = contributionFor(
      installation.manifest,
      entry.contributionKind,
      entry.contributionId,
    );
    if (!contribution) return false;
    const parsed = parseContribution(entry.contributionKind, contribution);
    if (!parsed || contributionConsentKey(entry.pluginId, parsed) !== entry.consentKey) {
      return false;
    }
    const access = authorizationFor(
      entry.pluginId,
      entry.contributionKind,
      parsed,
      entry.consentKey,
    );
    return access !== undefined && access === entry.access;
  }

  function unavailableProvider(entry: CollectedEntry, status: MemoryFailure['status']) {
    const result = async () => failure(status);
    const provider = {
      probe: result,
      search: result,
      get: result,
      ...(entry.contributionKind === 'memory' && rememberOperation(entry.contribution)
        ? { remember: result }
        : {}),
    };
    return provider as unknown as MemoryProviderPort;
  }

  function wrapInjectedProvider(
    provider: MemoryProviderPort,
    entry: CollectedEntry,
    controller: AbortController,
    destinationRef: string,
  ): MemoryProviderPort {
    const check = (callerSignal: AbortSignal): MemoryFailure | undefined => {
      if (!sourceStillCurrent(entry, controller)) return failure('unauthorized');
      if (destinationRef !== entry.contributionId) return failure('unauthorized');
      if (controller.signal.aborted) return failure('unauthorized');
      if (callerSignal.aborted) return failure('cancelled');
      return undefined;
    };
    const scope = (callerSignal: AbortSignal) => AbortSignal.any([callerSignal, controller.signal]);
    const probe = async (signal: AbortSignal) => {
      const pre = check(signal);
      if (pre) return pre;
      try {
        const raw = await provider.probe(scope(signal));
        const parsed = z
          .union([
            MemoryFailureSchema,
            z
              .object({
                status: z.literal('ok'),
                capabilities: MemoryCapabilitiesSchema,
                revision: z.string().min(1),
              })
              .strict(),
          ])
          .safeParse(raw);
        if (!parsed.success) return failure('failed');
        const post = check(signal);
        if (post) return post;
        if ('status' in parsed.data && parsed.data.status !== 'ok') return parsed.data;
        const result = parsed.data as z.infer<typeof ProbeOkSchema>;
        const capabilities: MemoryCapabilities = {
          ...(entry.capabilities.search && result.capabilities.search
            ? { search: true as const }
            : {}),
          ...(entry.capabilities.get && result.capabilities.get ? { get: true as const } : {}),
          ...(entry.capabilities.remember && result.capabilities.remember
            ? { remember: true as const }
            : {}),
        };
        if (!capabilities.search && !capabilities.get) return failure('unavailable');
        return { status: 'ok' as const, capabilities, revision: result.revision };
      } catch (error) {
        return errorFailure(error, signal, controller.signal.aborted);
      }
    };
    const read =
      (operation: 'search' | 'get') =>
      async (input: {
        signal: AbortSignal;
        limit: number;
        maxChars: number;
        query?: string;
        itemId?: string;
      }) => {
        const callerSignal = input.signal;
        const pre = check(callerSignal);
        if (pre) return pre;
        const parsedInput =
          operation === 'search'
            ? SearchInputSchema.safeParse({
                query: input.query,
                limit: input.limit,
                maxChars: input.maxChars,
              })
            : GetInputSchema.safeParse({
                itemId: input.itemId,
                limit: input.limit,
                maxChars: input.maxChars,
              });
        if (!parsedInput.success) return failure('failed');
        if (operation === 'search' && !provider.search) return failure('unavailable');
        if (operation === 'get' && !provider.get) return failure('unavailable');
        try {
          const raw =
            operation === 'search'
              ? await provider.search!({
                  signal: scope(callerSignal),
                  query: input.query ?? '',
                  limit: input.limit,
                  maxChars: input.maxChars,
                })
              : await provider.get!({
                  signal: scope(callerSignal),
                  ...(input.itemId ? { itemId: input.itemId } : {}),
                  limit: input.limit,
                  maxChars: input.maxChars,
                });
          const parsed = ReadResultSchema.safeParse(raw);
          if (!parsed.success) return failure('failed');
          if ('status' in parsed.data && parsed.data.status !== 'ok') return parsed.data;
          if (
            !validateReadItems(
              parsed.data as z.infer<typeof ReadOkSchema>,
              input.limit,
              input.maxChars,
            )
          ) {
            return failure('failed');
          }
          const post = check(callerSignal);
          if (post) return post;
          return parsed.data;
        } catch (error) {
          return errorFailure(error, callerSignal, controller.signal.aborted);
        }
      };
    const remember = async (input: {
      signal: AbortSignal;
      text: string;
      expectedRevision: string;
      draftId: string;
    }) => {
      const pre = check(input.signal);
      if (pre) return pre;
      if (!provider.remember) return failure('unavailable');
      if (
        !RememberInputSchema.safeParse({
          text: input.text,
          expectedRevision: input.expectedRevision,
          draftId: input.draftId,
        }).success
      ) {
        return failure('failed');
      }
      try {
        const raw = await provider.remember({
          signal: scope(input.signal),
          text: input.text,
          expectedRevision: input.expectedRevision,
          draftId: input.draftId,
        });
        const parsed = RememberResultSchema.safeParse(raw);
        if (!parsed.success) return { status: 'unknown' as const };
        if (parsed.data.status === 'saved' && !sourceStillCurrent(entry, controller)) {
          return { status: 'unknown' as const };
        }
        return parsed.data;
      } catch {
        return { status: 'unknown' as const };
      }
    };
    const wrapped: MemoryProviderPort = {
      probe,
      ...(entry.contribution.operations.search && provider.search
        ? { search: read('search') }
        : {}),
      ...(entry.contribution.operations.get && provider.get ? { get: read('get') } : {}),
      ...(entry.capabilities.remember && provider.remember
        ? { remember: remember as NonNullable<MemoryProviderPort['remember']> }
        : {}),
    } as MemoryProviderPort;
    return wrapped;
  }

  function createExportProvider(
    entry: CollectedEntry,
    controller: AbortController,
    destinationRef: string,
  ): MemoryProviderPort {
    const operations = entry.contribution.operations;
    const check = (callerSignal: AbortSignal): MemoryFailure | undefined => {
      if (!sourceStillCurrent(entry, controller)) return failure('unauthorized');
      if (destinationRef !== entry.contributionId) return failure('unauthorized');
      if (controller.signal.aborted) return failure('unauthorized');
      if (callerSignal.aborted) return failure('cancelled');
      return undefined;
    };
    const callExport = async (
      capability: string,
      input: unknown,
      effect: PluginTool['effect'],
      callerSignal: AbortSignal,
    ) =>
      deps.tools.invokeHostOnly(capability, input, {
        ownerPluginId: entry.pluginId,
        effect,
        signal: AbortSignal.any([callerSignal, controller.signal]),
      });
    const probe = async (signal: AbortSignal) => {
      const pre = check(signal);
      if (pre) return pre;
      const probeOperation = operations.get ? 'get' : 'search';
      const mapped = probeOperation === 'get' ? operations.get : operations.search;
      if (!mapped) return failure('unavailable');
      try {
        const raw = await callExport(
          mapped.export,
          probeOperation === 'get'
            ? { probe: true, limit: 0, maxChars: 0 }
            : { probe: true, query: '', limit: 0, maxChars: 0 },
          'read',
          signal,
        );
        const parsed = ReadResultSchema.safeParse(raw);
        if (!parsed.success) return failure('failed');
        if ('status' in parsed.data && parsed.data.status !== 'ok') return parsed.data;
        const ok = parsed.data as z.infer<typeof ReadOkSchema>;
        if (!validateReadItems(ok, 0, 0)) return failure('failed');
        const post = check(signal);
        if (post) return post;
        return {
          status: 'ok' as const,
          capabilities: entry.capabilities,
          revision: ok.revision,
        };
      } catch (error) {
        return errorFailure(error, signal, controller.signal.aborted);
      }
    };
    const read =
      (operation: 'search' | 'get') =>
      async (input: {
        signal: AbortSignal;
        limit: number;
        maxChars: number;
        query?: string;
        itemId?: string;
      }) => {
        const callerSignal = input.signal;
        const pre = check(callerSignal);
        if (pre) return pre;
        const mapped = operation === 'search' ? operations.search : operations.get;
        if (!mapped) return failure('unavailable');
        const parsedInput =
          operation === 'search'
            ? SearchInputSchema.safeParse({
                query: input.query,
                limit: input.limit,
                maxChars: input.maxChars,
              })
            : GetInputSchema.safeParse({
                itemId: input.itemId,
                limit: input.limit,
                maxChars: input.maxChars,
              });
        if (!parsedInput.success) return failure('failed');
        try {
          const payload =
            operation === 'search'
              ? { query: input.query ?? '', limit: input.limit, maxChars: input.maxChars }
              : {
                  ...(input.itemId ? { itemId: input.itemId } : {}),
                  limit: input.limit,
                  maxChars: input.maxChars,
                };
          const raw = await callExport(mapped.export, payload, 'read', callerSignal);
          const parsed = ReadResultSchema.safeParse(raw);
          if (!parsed.success) return failure('failed');
          if ('status' in parsed.data && parsed.data.status !== 'ok') return parsed.data;
          const ok = parsed.data as z.infer<typeof ReadOkSchema>;
          if (!validateReadItems(ok, input.limit, input.maxChars)) return failure('failed');
          const post = check(callerSignal);
          if (post) return post;
          return ok;
        } catch (error) {
          return errorFailure(error, callerSignal, controller.signal.aborted);
        }
      };
    const remember = async (input: {
      signal: AbortSignal;
      text: string;
      expectedRevision: string;
      draftId: string;
    }) => {
      const callerSignal = input.signal;
      const pre = check(callerSignal);
      if (pre) return pre;
      const mapped = rememberOperation(entry.contribution);
      if (!mapped) return failure('unavailable');
      if (
        !RememberInputSchema.safeParse({
          text: input.text,
          expectedRevision: input.expectedRevision,
          draftId: input.draftId,
        }).success
      ) {
        return failure('failed');
      }
      try {
        const access = deps.tools.checkCapability(mapped.export, {
          ownerPluginId: entry.pluginId,
          effect: 'write',
          allowHostOnly: true,
        });
        access.assert();
      } catch (error) {
        return errorFailure(error, callerSignal, controller.signal.aborted);
      }
      if (callerSignal.aborted) return failure('cancelled');
      if (controller.signal.aborted) return failure('unauthorized');
      try {
        const raw = await callExport(
          mapped.export,
          {
            text: input.text,
            expectedRevision: input.expectedRevision,
            draftId: input.draftId,
          },
          'write',
          callerSignal,
        );
        const parsed = RememberResultSchema.safeParse(raw);
        if (!parsed.success) return { status: 'unknown' as const };
        if (parsed.data.status === 'saved' && !sourceStillCurrent(entry, controller)) {
          return { status: 'unknown' as const };
        }
        return parsed.data;
      } catch {
        // After dispatch an exception, timeout or cancellation is ambiguous.
        return { status: 'unknown' as const };
      }
    };
    const provider = {
      probe,
      ...(operations.search ? { search: read('search') } : {}),
      ...(operations.get ? { get: read('get') } : {}),
      ...(entry.capabilities.remember && rememberOperation(entry.contribution)
        ? { remember: remember as NonNullable<MemoryProviderPort['remember']> }
        : {}),
    };
    return provider as MemoryProviderPort;
  }

  function createSource(
    entry: CollectedEntry,
    controller: AbortController,
    forBinding = false,
  ): PluginMemorySource {
    const descriptor: MemorySourceDescriptor = {
      sourceId: entry.contributionId,
      contractVersion: 1,
      displayName: entry.contribution.displayName,
      kind: 'external',
      capabilities: forBinding ? entry.declaredCapabilities : entry.capabilities,
    };
    return {
      descriptor,
      grantKey: pluginMemoryGrantKey(entry.pluginId, entry.contributionId, entry.consentKey),
      generation: controller.signal,
      async select(context: MemoryCallContext): Promise<PluginMemoryDestination> {
        // Selection exposes only the declared destination. Opening it still
        // requires a committed binding with a matching consent signature.
        if (controller.signal.aborted || (!forBinding && !sourceStillCurrent(entry, controller)))
          return failure('unauthorized');
        if (context.signal.aborted) return failure('cancelled');
        return {
          status: 'ok',
          destinationRef: entry.contributionId,
          displayName: entry.contribution.displayName,
          access: descriptor.capabilities.remember ? 'read_write' : 'read',
        };
      },
      open(destinationRef: string, signal: AbortSignal): MemoryProviderPort {
        if (!sourceStillCurrent(entry, controller) || destinationRef !== entry.contributionId) {
          return unavailableProvider(entry, 'unauthorized');
        }
        const scopeSignal = AbortSignal.any([signal, controller.signal]);
        if (deps.providerFactory) {
          try {
            const injected = deps.providerFactory({
              pluginId: entry.pluginId,
              contributionKind: entry.contributionKind,
              contribution: entry.contribution,
              contributionId: entry.contributionId,
              installation: entry.installation,
              access: entry.access ?? 'read',
              consentKey: entry.consentKey,
              signal: scopeSignal,
            });
            if (injected) {
              return wrapInjectedProvider(injected, entry, controller, destinationRef);
            }
          } catch {
            return unavailableProvider(entry, 'unavailable');
          }
        }
        return createExportProvider(entry, controller, destinationRef);
      },
    };
  }

  function reconcile(): CollectedEntry[] {
    const entries = collectEntries();
    const byId = new Map(entries.map((entry) => [entry.contributionId, entry]));
    for (const [id, current] of [...active]) {
      const desired = byId.get(id);
      if (!desired || !desired.ready || desired.signature !== current.signature) {
        current.controller.abort();
        active.delete(id);
      }
    }
    for (const entry of entries) {
      if (!entry.ready) continue;
      const existing = active.get(entry.contributionId);
      if (existing && existing.signature === entry.signature) continue;
      if (existing) {
        existing.controller.abort();
        active.delete(entry.contributionId);
      }
      const controller = new AbortController();
      const source = createSource(entry, controller);
      active.set(entry.contributionId, {
        signature: entry.signature,
        controller,
        source,
        entry,
        pluginId: entry.pluginId,
      });
    }
    return entries;
  }

  function discover(): readonly PluginMemorySourceDiscovery[] {
    return reconcile().map((entry) => ({
      pluginId: entry.pluginId,
      contributionId: entry.contributionId,
      contributionKind: entry.contributionKind,
      displayName: entry.contribution.displayName,
      ...(entry.contribution.description ? { description: entry.contribution.description } : {}),
      contractVersion: 1,
      consentKey: entry.consentKey,
      declaredCapabilities: entry.declaredCapabilities,
      capabilities: entry.capabilities,
      ...(entry.access ? { authorization: entry.access } : {}),
      available: entry.available,
    }));
  }

  function listSources(forBinding: boolean): readonly PluginMemorySource[] {
    const entries = reconcile();
    const ordered: PluginMemorySource[] = [];
    for (const entry of entries) {
      if (!entry.ready || (!forBinding && !entry.available)) continue;
      const current = active.get(entry.contributionId);
      if (current && current.signature === entry.signature) {
        ordered.push(forBinding ? createSource(entry, current.controller, true) : current.source);
      }
    }
    return ordered;
  }

  function refresh(): void {
    reconcile();
  }

  function invalidate(pluginId: string): void {
    for (const [id, current] of [...active]) {
      if (current.pluginId !== pluginId) continue;
      current.controller.abort();
      active.delete(id);
    }
  }

  async function dispose(): Promise<void> {
    disposed = true;
    for (const current of active.values()) current.controller.abort();
    active.clear();
    for (const unsubscribe of unsubscribers.splice(0)) {
      try {
        unsubscribe();
      } catch {
        // Already released.
      }
    }
  }

  if (deps.supervisor) {
    unsubscribers.push(deps.supervisor.addInvalidationListener((pluginId) => invalidate(pluginId)));
  }
  unsubscribers.push(deps.registry.subscribeGrants((pluginId) => invalidate(pluginId)));
  if (deps.authorization?.subscribe) {
    unsubscribers.push(deps.authorization.subscribe(() => refresh()));
  }

  return {
    discover,
    sources: () => listSources(false),
    bindingSources: () => listSources(true),
    refresh,
    invalidate,
    dispose,
  };
}

export type PluginMemorySourceManager = ReturnType<typeof createPluginMemorySourceManager>;
