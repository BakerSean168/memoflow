import type {
  LocalAgentConnection,
  LocalAgentDriver,
  LocalAgentStatus,
  LocalAgentExecutionFailure,
  NativeSessionSelection,
} from '@memoflow/ai-contracts';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import {
  providerModelsFromSettings,
  LOCAL_AGENT_DEFAULT_EXECUTABLES,
  USER_ADDED_LOCAL_AGENT_DRIVERS,
} from '@memoflow/ai-contracts';
import { AntigravityLoginManager } from './drivers/antigravity-login';
import { DshSessionListing } from './provider-acp/dsh-session-listing';
import { LocalAgentError } from '../../shared/local-agent-error';
import { nativeModelVisibilityContext } from './native-identity';
import { antigravityHasCachedAuth } from './drivers/antigravity-native';
import {
  cheapVerdict,
  nativeExecutableSignature,
  resolveEffectiveExecutable,
} from './snapshot-cheap-check';
import {
  AdmissionQueue,
  SNAPSHOT_SOFT_TTL_MS,
  REFRESH_MIN_INTERVAL_MS,
  CHEAP_RECONFIRM_INTERVAL_MS,
  REFRESH_BACKOFF_MS,
  BACKGROUND_REFRESH_QUEUE_LIMIT,
  observedCatalogSchema,
  connectionIdentity,
  statusReason,
  type CatalogAuthority,
  type Driver,
  type LocalAgentRuntimeOptions,
  type LocalAgentSnapshotChange,
  type ObservedNativeCatalog,
  type ProbeOutcome,
  type SnapshotReason,
} from './runtime-types';

/**
 * Catalog and discovery module.
 *
 * Holds persisted model-catalog snapshots, fingerprint validation, probe
 * flights/backoff and refresh scheduling. Extracted from `local-agent-runtime.ts`
 * for #1677 Phase 3; the runtime class keeps thin delegating methods for its
 * public API.
 */
export interface RuntimeCatalogContext {
  readonly options: LocalAgentRuntimeOptions;
  assertActive(): void;
  persist<T>(work: () => Promise<T>): Promise<T>;
  emitSnapshotChange(change: LocalAgentSnapshotChange): void;
  readonly executionFailures: Map<string, { context: string; failure: LocalAgentExecutionFailure }>;
  readonly probes: Set<Pick<Driver, 'cancel' | 'close'>>;
  readonly probeFlights: Map<string, { promise: Promise<ProbeOutcome>; full: boolean }>;
  readonly refreshQueue: Map<string, { identityId: string; connectionId: string }>;
  readonly nextAttemptAt: Map<string, number>;
  readonly failureStreak: Map<string, number>;
  refreshDraining: boolean;
  readonly backgroundWork: Set<Promise<unknown>>;
  readonly probeSlots: AdmissionQueue;
  stopped: boolean;
  readonly nativeCatalogObservations: Map<string, ObservedNativeCatalog>;
  readonly logins: AntigravityLoginManager;
  driver(connection: LocalAgentConnection, identityId?: string): Driver;
  cancelConnection(identityId: string, connectionId: string): void;
}

export function catalogFile(
  ctx: RuntimeCatalogContext,
  identityId: string,
  connectionId: string,
): string {
  // Profile directory is already scoped by the Desktop path resolver. The
  // filename intentionally contains neither login identity nor native token.
  const key = createHash('sha256')
    .update(JSON.stringify([identityId, connectionId]))
    .digest('hex');
  return join(ctx.options.cwd, 'model-catalog', key + '.json');
}

export async function readCatalog(
  ctx: RuntimeCatalogContext,
  identityId: string,
  connectionId: string,
): Promise<ObservedNativeCatalog | null> {
  try {
    const parsed = observedCatalogSchema.safeParse(
      JSON.parse(await readFile(catalogFile(ctx, identityId, connectionId), 'utf8')),
    );
    if (!parsed.success) return null;
    const schemaVersion = parsed.data.schemaVersion ?? 1;
    // v1 only ever contained a verified ready status; anything else is not a v1 file.
    if (schemaVersion === 1 && parsed.data.status.status !== 'ready') return null;
    return {
      ...parsed.data,
      schemaVersion,
      // v1 had one timestamp; the observation was also the validation moment.
      validatedAt: parsed.data.validatedAt ?? parsed.data.checkedAt,
    };
  } catch {
    return null;
  }
}

export function projectStatus(
  ctx: RuntimeCatalogContext,
  status: LocalAgentStatus,
): LocalAgentStatus {
  if (status.status !== 'ready') return { status: status.status, message: status.message };
  return {
    status: 'ready',
    models: status.models,
    ...(status.version ? { version: status.version } : {}),
    ...(status.modelVisibilityContext
      ? { modelVisibilityContext: status.modelVisibilityContext }
      : {}),
  };
}

export async function catalogCheckedAt(
  ctx: RuntimeCatalogContext,
  identityId: string,
  connectionId: string,
): Promise<number | null> {
  try {
    const parsed = z
      .object({ checkedAt: z.number().finite() })
      .safeParse(JSON.parse(await readFile(catalogFile(ctx, identityId, connectionId), 'utf8')));
    return parsed.success ? parsed.data.checkedAt : null;
  } catch {
    return null;
  }
}

export async function saveCatalog(
  ctx: RuntimeCatalogContext,
  identityId: string,
  connectionId: string,
  observation: ObservedNativeCatalog,
  allowEqualReplace = true,
): Promise<boolean> {
  const filename = catalogFile(ctx, identityId, connectionId);
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    // Cheap confirmations and full probes can cross-write; never let the older
    // `checkedAt` win. A cheap downgrade also loses a same-millisecond probe result,
    // while a complete probe may replace an equal-timestamp observation in place.
    const current = await catalogCheckedAt(ctx, identityId, connectionId);
    if (
      current !== null &&
      (current > observation.checkedAt || (!allowEqualReplace && current === observation.checkedAt))
    )
      return false;
    await mkdir(join(ctx.options.cwd, 'model-catalog'), {
      recursive: true,
      mode: 0o700,
    });
    // Do not persist account labels, emails, token data or prior execution errors.
    await writeFile(
      temporary,
      JSON.stringify({
        schemaVersion: 2,
        revision: observation.revision,
        driver: observation.driver,
        executablePath: observation.executablePath,
        ...(observation.resolvedExecutablePath
          ? { resolvedExecutablePath: observation.resolvedExecutablePath }
          : {}),
        ...(observation.executableSignature
          ? { executableSignature: observation.executableSignature }
          : {}),
        homePath: observation.homePath,
        identity: observation.identity,
        ...(observation.visibilityContext
          ? { visibilityContext: observation.visibilityContext }
          : {}),
        checkedAt: observation.checkedAt,
        ...(observation.validatedAt !== undefined ? { validatedAt: observation.validatedAt } : {}),
        ...(observation.reason ? { reason: observation.reason } : {}),
        status: projectStatus(ctx, observation.status),
      }),
      { mode: 0o600 },
    );
    await rename(temporary, filename);
    return true;
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function clearCatalog(
  ctx: RuntimeCatalogContext,
  identityId: string,
  connectionId: string,
) {
  const key = JSON.stringify([identityId, connectionId]);
  const hadSnapshot = ctx.nativeCatalogObservations.delete(key);
  let existed = hadSnapshot;
  if (!existed) {
    try {
      await readFile(catalogFile(ctx, identityId, connectionId));
      existed = true;
    } catch {
      // No persisted snapshot to announce.
    }
  }
  await rm(catalogFile(ctx, identityId, connectionId), { force: true }).catch(() => undefined);
  if (existed) emitSnapshotChange(ctx, { key: connectionId, status: null });
}

export function probeOnce(
  ctx: RuntimeCatalogContext,
  key: string,
  work: () => Promise<ProbeOutcome>,
  full = true,
): Promise<ProbeOutcome> {
  const existing = ctx.probeFlights.get(key);
  if (existing && (existing.full || !full)) return existing.promise;
  const run = existing ? existing.promise.then(work, work) : work();
  const entry = { promise: run, full };
  ctx.probeFlights.set(key, entry);
  void run
    .finally(() => {
      if (ctx.probeFlights.get(key) === entry) ctx.probeFlights.delete(key);
    })
    // Callers observe the rejection; this cleanup branch must not leak it.
    .catch(() => undefined);
  return run;
}

export async function observeConnection(
  ctx: RuntimeCatalogContext,
  identityId: string,
  id: string,
): Promise<ProbeOutcome> {
  let probedConnection: LocalAgentConnection | undefined;
  let outcome: ProbeOutcome;
  try {
    outcome = await runCatalogProbe(
      ctx,
      async () => {
        const connection = await ctx.persist(() => ctx.options.store.getConnection(identityId, id));
        probedConnection = connection;
        return connection;
      },
      identityId,
    );
  } catch (error) {
    // Explicit verify keeps its synchronous failure, but a failed attempt is
    // still the newest discovery fact for the next snapshot read.
    if (probedConnection && !ctx.stopped && ctx.options.isActive?.() !== false) {
      const failure = failureOutcome(ctx, error);
      if (failure)
        await recordCatalog(
          ctx,
          identityId,
          id,
          probedConnection,
          failure.status,
          failure.reason,
        ).catch(() => undefined);
    }
    throw error;
  }
  return probedConnection
    ? publishCatalogProbe(ctx, identityId, id, probedConnection, outcome)
    : outcome;
}

export function failureOutcome(ctx: RuntimeCatalogContext, error: unknown): ProbeOutcome | null {
  if (error instanceof LocalAgentError) {
    if (error.code === 'LOCAL_AGENT_PERMISSION_DENIED' || error.code === 'NOT_FOUND') return null;
    if (error.code === 'LOCAL_AGENT_NOT_INSTALLED')
      return {
        status: { status: 'not_installed', message: error.message },
        reason: 'not_installed',
      };
    if (error.code === 'LOCAL_AGENT_LOGIN_REQUIRED')
      return { status: { status: 'login_required', message: error.message }, reason: 'login' };
    if (error.code === 'LOCAL_AGENT_PROTOCOL_ERROR')
      return {
        status: { status: 'unavailable', message: error.message },
        reason: 'protocol_error',
      };
  }
  return {
    status: { status: 'unavailable', message: 'The local Agent probe failed.' },
    reason: 'spawn_failed',
  };
}

export async function publishCatalogProbe(
  ctx: RuntimeCatalogContext,
  owner: string,
  id: string,
  connection: LocalAgentConnection,
  outcome: ProbeOutcome,
): Promise<ProbeOutcome> {
  const accepted = await recordCatalog(
    ctx,
    owner,
    id,
    connection,
    outcome.status,
    outcome.reason,
    true,
    outcome.authority,
  ).catch(() => undefined);
  ctx.assertActive();
  if (outcome.status.status !== 'ready' && !outcome.authority) return outcome;
  if (
    accepted === false ||
    !outcome.authority ||
    !(await isCurrentCatalogAuthority(ctx, owner, connection, outcome.authority))
  )
    return supersededCatalog(ctx);
  ctx.assertActive();
  return outcome;
}

export function supersededCatalog(_ctx: RuntimeCatalogContext): ProbeOutcome {
  return {
    status: {
      status: 'unavailable',
      message: 'The Agent changed during discovery. Recheck the Agent.',
    },
    reason: 'unknown',
  };
}

export async function recordCatalog(
  ctx: RuntimeCatalogContext,
  identityId: string,
  connectionId: string,
  observed: LocalAgentConnection,
  status: LocalAgentStatus,
  reason?: SnapshotReason,
  allowEqualReplace = true,
  authority?: CatalogAuthority,
): Promise<false | void> {
  try {
    const latest = observed.id.startsWith('implicit:')
      ? observed
      : await ctx.persist(() => ctx.options.store.getConnection(identityId, connectionId));
    if (
      latest.driver !== observed.driver ||
      latest.revision !== observed.revision ||
      latest.executablePath !== observed.executablePath ||
      latest.wslDistribution !== observed.wslDistribution ||
      (latest.homePath ?? null) !== (observed.homePath ?? null)
    )
      return authority ? false : undefined;
    let identity: string;
    try {
      identity = await connectionIdentity(latest);
    } catch {
      // A malformed credential file is itself a discovery result. Only a ready
      // catalog is unusable without an identity; failures may store a placeholder
      // digest that the next read rejects once nativeIdentity can run again.
      if (status.status === 'ready') return false;
      identity = createHash('sha256')
        .update(JSON.stringify(['unverified', latest.driver, latest.homePath ?? null]))
        .digest('hex');
    }
    const executable = executableFacts(ctx, latest);
    if (
      authority &&
      (authority.identity !== identity ||
        authority.resolvedExecutablePath !== executable.resolvedExecutablePath ||
        authority.executableSignature !== executable.executableSignature)
    )
      return false;
    if (latest.driver === 'antigravity' && status.status === 'ready') {
      // AGY probes bind models to the exact native OAuth identity. Only a ready
      // snapshot has a model visibility partition, so this strict comparison is
      // deliberately ready-only; non-ready snapshots carry no models.
      const context = nativeModelVisibilityContext(latest, identity);
      if (status.modelVisibilityContext !== context)
        return status.modelVisibilityContext ? false : undefined;
    }
    const key = JSON.stringify([identityId, connectionId]);
    const visibilityContext = status.status === 'ready' ? status.modelVisibilityContext : undefined;
    const previousStatus = ctx.nativeCatalogObservations.get(key)?.status;
    const observation: ObservedNativeCatalog = {
      schemaVersion: 2,
      revision: latest.revision,
      driver: latest.driver,
      executablePath: latest.executablePath,
      ...executable,
      homePath: latest.homePath ?? null,
      identity,
      ...(visibilityContext ? { visibilityContext } : {}),
      checkedAt: Date.now(),
      ...(reason ? { reason } : {}),
      status,
    };
    if (!(await saveCatalog(ctx, identityId, connectionId, observation, allowEqualReplace))) return;
    // Publishing a ready observation after an asynchronous write also requires
    // its original proof. The file is still fenced when read after a process restart.
    if (authority && !(await isCurrentCatalogAuthority(ctx, identityId, latest, authority)))
      return false;
    ctx.assertActive();
    // The disk accepted this observation, so the memory cache may follow it.
    ctx.nativeCatalogObservations.set(key, observation);
    // Small, bounded in-memory cache; never persisted or shared across profiles.
    if (ctx.nativeCatalogObservations.size > 100)
      ctx.nativeCatalogObservations.delete(ctx.nativeCatalogObservations.keys().next().value!);
    if (
      JSON.stringify(previousStatus ? projectStatus(ctx, previousStatus) : null) !==
      JSON.stringify(projectStatus(ctx, status))
    )
      emitSnapshotChange(ctx, { key: connectionId, status: projectStatus(ctx, status) });
  } catch {
    // Discovery still produced a result. Cache invalidation is best effort.
  }
}

export function executableFacts(
  ctx: RuntimeCatalogContext,
  connection: LocalAgentConnection,
): {
  resolvedExecutablePath?: string;
  executableSignature?: string;
} {
  try {
    const environment = { launchCwd: ctx.options.cwd };
    const resolved = resolveEffectiveExecutable(connection, environment);
    const signature = nativeExecutableSignature(connection, environment);
    return {
      resolvedExecutablePath: resolved,
      ...(signature ? { executableSignature: signature } : {}),
    };
  } catch {
    return {};
  }
}

export function emitSnapshotChange(
  ctx: RuntimeCatalogContext,
  change: LocalAgentSnapshotChange,
): void {
  if (ctx.stopped || ctx.options.isActive?.() === false) return;
  try {
    ctx.options.onSnapshotChange?.(change);
  } catch {
    // Renderer push failures must never break discovery.
  }
}

export async function cachedCatalogConnection(
  ctx: RuntimeCatalogContext,
  identityId: string,
  id: string,
): Promise<LocalAgentStatus | null> {
  return (await readSnapshot(ctx, identityId, id)).status;
}

export async function readSnapshot(
  ctx: RuntimeCatalogContext,
  identityId: string,
  id: string,
): Promise<{ status: LocalAgentStatus | null; fresh: boolean }> {
  ctx.assertActive();
  const key = JSON.stringify([identityId, id]);
  const connection = await loadCatalogConnection(ctx, identityId, id);
  if (!connection) return { status: null, fresh: false };
  // R2: a disabled instance is not an authority to delete or refresh its snapshot.
  if (!connection.enabled) return { status: null, fresh: false };

  let proof = ctx.nativeCatalogObservations.get(key);
  if (!proof) {
    proof = (await readCatalog(ctx, identityId, id)) ?? undefined;
    if (proof) ctx.nativeCatalogObservations.set(key, proof);
  }
  if (!proof) {
    scheduleRefresh(ctx, identityId, id);
    return { status: null, fresh: false };
  }

  // R3–R6: revision, driver, executable and Home must still describe this instance.
  if (
    connection.driver !== proof.driver ||
    connection.revision !== proof.revision ||
    connection.executablePath !== proof.executablePath ||
    (connection.homePath ?? null) !== proof.homePath
  ) {
    await clearCatalog(ctx, identityId, id);
    scheduleRefresh(ctx, identityId, id);
    return { status: null, fresh: false };
  }

  // R7: credential identity is recomputed on every read; a cached digest never suffices.
  let identity: string;
  try {
    identity = await connectionIdentity(connection);
    ctx.assertActive();
  } catch {
    await clearCatalog(ctx, identityId, id);
    scheduleRefresh(ctx, identityId, id);
    return { status: null, fresh: false };
  }
  if (identity !== proof.identity) {
    await clearCatalog(ctx, identityId, id);
    scheduleRefresh(ctx, identityId, id);
    return { status: null, fresh: false };
  }

  // File replacement at the same configured path invalidates the model list,
  // not just the displayed executable. A shared binary may affect multiple Homes.
  const file = executableFacts(ctx, connection);
  if (
    proof.status.status === 'ready' &&
    ((!ctx.options.createDriver && (!file.resolvedExecutablePath || !file.executableSignature)) ||
      file.resolvedExecutablePath !== proof.resolvedExecutablePath ||
      file.executableSignature !== proof.executableSignature)
  ) {
    await clearCatalog(ctx, identityId, id);
    scheduleRefresh(ctx, identityId, id);
    return { status: null, fresh: false };
  }

  // R8/R9: AGY visibility context and cached auth are ready-only checks. A non-ready
  // snapshot has no models and therefore no visibility partition to protect; the
  // ready branch below stays a strict full comparison.
  if (proof.status.status === 'ready' && connection.driver === 'antigravity') {
    if (
      nativeModelVisibilityContext(connection, identity) !== proof.visibilityContext ||
      !antigravityHasCachedAuth(connection.homePath)
    ) {
      await clearCatalog(ctx, identityId, id);
      scheduleRefresh(ctx, identityId, id);
      return { status: null, fresh: false };
    }
  }

  // R10: age only decides whether a refresh is due, never whether the value is served.
  const fresh = Date.now() - proof.checkedAt < SNAPSHOT_SOFT_TTL_MS;
  // Non-ready snapshots retry on read, bounded by backoff/min interval; ready ones
  // only revalidate once the soft TTL has elapsed.
  if (proof.status.status !== 'ready' || !fresh) scheduleRefresh(ctx, identityId, id);

  const failure = ctx.executionFailures.get(key);
  let observedStatus = proof.status;
  if (observedStatus.resolvedExecutablePath) {
    if (
      file.resolvedExecutablePath !== observedStatus.resolvedExecutablePath ||
      file.executableSignature !== proof.executableSignature
    ) {
      const { resolvedExecutablePath: _path, ...withoutPath } = observedStatus;
      observedStatus = withoutPath;
    }
  }
  const status =
    observedStatus.status === 'ready' && failure && failure.context === proof.visibilityContext
      ? { ...observedStatus, lastExecutionFailure: failure.failure }
      : observedStatus;
  return { status, fresh };
}

export async function loadCatalogConnection(
  ctx: RuntimeCatalogContext,
  identityId: string,
  id: string,
): Promise<LocalAgentConnection | null> {
  if (id.startsWith('implicit:'))
    return implicitConnection(ctx, id.slice('implicit:'.length) as LocalAgentDriver);
  try {
    return await ctx.persist(() => ctx.options.store.getConnection(identityId, id));
  } catch (error) {
    if (error instanceof LocalAgentError && error.code === 'NOT_FOUND') return null;
    throw error;
  }
}

export function scheduleBackoff(ctx: RuntimeCatalogContext, key: string): void {
  const streak = (ctx.failureStreak.get(key) ?? 0) + 1;
  ctx.failureStreak.set(key, streak);
  const delay = REFRESH_BACKOFF_MS[Math.min(streak - 1, REFRESH_BACKOFF_MS.length - 1)]!;
  ctx.nextAttemptAt.set(key, Date.now() + delay);
}

export function resetRefreshPolicy(ctx: RuntimeCatalogContext, key: string, delay: number): void {
  ctx.failureStreak.delete(key);
  ctx.nextAttemptAt.set(key, Date.now() + delay);
}

export function scheduleRefresh(ctx: RuntimeCatalogContext, identityId: string, id: string): void {
  if (ctx.stopped || ctx.options.isActive?.() === false) return;
  const key = JSON.stringify([identityId, id]);
  if (ctx.probeFlights.has(key)) return;
  if (ctx.refreshQueue.has(key)) return;
  if (Date.now() < (ctx.nextAttemptAt.get(key) ?? 0)) return;
  if (ctx.refreshQueue.size >= BACKGROUND_REFRESH_QUEUE_LIMIT) {
    // Drop the oldest background attempt; its snapshot stays as-is for the next TTL.
    const oldest = ctx.refreshQueue.keys().next().value;
    if (oldest !== undefined) ctx.refreshQueue.delete(oldest);
  }
  ctx.refreshQueue.set(key, { identityId, connectionId: id });
  if (!ctx.refreshDraining) {
    const drain = drainRefreshQueue(ctx);
    ctx.backgroundWork.add(drain);
    void drain.finally(() => ctx.backgroundWork.delete(drain)).catch(() => undefined);
  }
}

export async function drainRefreshQueue(ctx: RuntimeCatalogContext): Promise<void> {
  if (ctx.refreshDraining) return;
  ctx.refreshDraining = true;
  try {
    for (;;) {
      if (ctx.stopped || ctx.options.isActive?.() === false) {
        ctx.refreshQueue.clear();
        return;
      }
      const entry = ctx.refreshQueue.entries().next();
      if (entry.done) return;
      const [key, item] = entry.value;
      ctx.refreshQueue.delete(key);
      try {
        await probeOnce(
          ctx,
          key,
          () => refreshConnection(ctx, item.identityId, item.connectionId),
          false,
        );
      } catch {
        // Background failures are already folded into snapshots; Profile shutdown is not.
      }
    }
  } finally {
    ctx.refreshDraining = false;
  }
}

export async function refreshConnection(
  ctx: RuntimeCatalogContext,
  identityId: string,
  id: string,
): Promise<ProbeOutcome> {
  const connection = await loadCatalogConnection(ctx, identityId, id);
  if (!connection) throw new LocalAgentError('NOT_FOUND');
  if (!connection.enabled) throw new LocalAgentError('NOT_FOUND');
  const key = JSON.stringify([identityId, id]);
  const proof =
    ctx.nativeCatalogObservations.get(key) ?? (await readCatalog(ctx, identityId, id)) ?? null;
  if (proof) ctx.nativeCatalogObservations.set(key, proof);

  const verdict = await cheapVerdict(
    connection,
    // `unchanged` may only preserve a ready directory; a failed/absent status
    // always needs a complete probe to prove availability again.
    proof && proof.status.status === 'ready'
      ? {
          identity: proof.identity,
          executableSignature: proof.executableSignature,
          checkedAt: proof.checkedAt,
        }
      : null,
    { launchCwd: ctx.options.cwd },
  );
  ctx.assertActive();
  if (verdict.kind === 'not_installed') {
    const outcome: ProbeOutcome = {
      status: { status: 'not_installed', message: verdict.message },
      reason: 'not_installed',
    };
    await recordCatalog(ctx, identityId, id, connection, outcome.status, outcome.reason, false);
    resetRefreshPolicy(ctx, key, CHEAP_RECONFIRM_INTERVAL_MS);
    return outcome;
  }
  if (verdict.kind === 'login_required') {
    const outcome: ProbeOutcome = {
      status: { status: 'login_required', message: verdict.message },
      reason: 'login',
    };
    await recordCatalog(ctx, identityId, id, connection, outcome.status, outcome.reason, false);
    resetRefreshPolicy(ctx, key, CHEAP_RECONFIRM_INTERVAL_MS);
    return outcome;
  }
  if (verdict.kind === 'unchanged') {
    if (proof) await markValidated(ctx, identityId, id, proof);
    resetRefreshPolicy(ctx, key, REFRESH_MIN_INTERVAL_MS);
    return { status: proof!.status };
  }

  try {
    const outcome = await publishCatalogProbe(
      ctx,
      identityId,
      id,
      connection,
      await runCatalogProbe(ctx, async () => connection, identityId),
    );
    if (outcome.status.status === 'ready') resetRefreshPolicy(ctx, key, REFRESH_MIN_INTERVAL_MS);
    else if (outcome.status.status === 'unavailable') scheduleBackoff(ctx, key);
    else resetRefreshPolicy(ctx, key, CHEAP_RECONFIRM_INTERVAL_MS);
    return outcome;
  } catch (error) {
    const failure = failureOutcome(ctx, error);
    if (!failure) throw error;
    await recordCatalog(ctx, identityId, id, connection, failure.status, failure.reason);
    scheduleBackoff(ctx, key);
    return failure;
  }
}

export async function markValidated(
  ctx: RuntimeCatalogContext,
  identityId: string,
  id: string,
  proof: ObservedNativeCatalog,
): Promise<void> {
  const validated: ObservedNativeCatalog = {
    ...proof,
    schemaVersion: 2,
    validatedAt: Date.now(),
  };
  if (await saveCatalog(ctx, identityId, id, validated))
    ctx.nativeCatalogObservations.set(JSON.stringify([identityId, id]), validated);
}

export function implicitConnection(
  ctx: RuntimeCatalogContext,
  kind: LocalAgentDriver,
): LocalAgentConnection | null {
  if (!Object.prototype.hasOwnProperty.call(LOCAL_AGENT_DEFAULT_EXECUTABLES, kind)) return null;
  // A user-added Agent has no implicit default: it exists only as a saved,
  // separately named instance with its own command and entry arguments.
  if (USER_ADDED_LOCAL_AGENT_DRIVERS.includes(kind)) return null;
  return {
    id: `implicit:${kind}`,
    driver: kind,
    name: kind,
    executablePath: LOCAL_AGENT_DEFAULT_EXECUTABLES[kind],
    enabled: true,
    writeScopes: [],
    revision: 1,
    createdAt: 0,
    updatedAt: 0,
  };
}

export async function startLogin(
  ctx: RuntimeCatalogContext,
  identityId: string,
  connectionId: string,
) {
  ctx.assertActive();
  await clearCatalog(ctx, identityId, connectionId);
  return ctx.logins.start(identityId, connectionId);
}

export function loginStatus(ctx: RuntimeCatalogContext, identityId: string, connectionId: string) {
  ctx.assertActive();
  return ctx.logins.status(identityId, connectionId);
}

export function cancelLogin(
  ctx: RuntimeCatalogContext,
  identityId: string,
  connectionId: string,
  flowId: string,
) {
  ctx.assertActive();
  return ctx.logins.cancel(identityId, connectionId, flowId);
}

export function completeLogin(
  ctx: RuntimeCatalogContext,
  identityId: string,
  connectionId: string,
  flowId: string,
  callbackUrl: string,
) {
  ctx.assertActive();
  return ctx.logins.complete(identityId, connectionId, flowId, callbackUrl);
}

export async function signOutLogin(
  ctx: RuntimeCatalogContext,
  identityId: string,
  connectionId: string,
) {
  ctx.assertActive();
  await clearCatalog(ctx, identityId, connectionId);
  return ctx.logins.signOut(identityId, connectionId);
}

export async function probeDefaultDriver(
  ctx: RuntimeCatalogContext,
  identityId: string,
  kind: LocalAgentDriver,
): Promise<LocalAgentStatus> {
  const connection = implicitConnection(ctx, kind);
  if (!connection) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  const { status } = await probeOnce(ctx, JSON.stringify([identityId, connection.id]), async () => {
    let outcome: ProbeOutcome;
    try {
      outcome = await runCatalogProbe(ctx, async () => connection, identityId);
    } catch (error) {
      // Explicit verify still rejects, but the failed attempt is persisted first.
      if (!ctx.stopped && ctx.options.isActive?.() !== false) {
        const failure = failureOutcome(ctx, error);
        if (failure)
          await recordCatalog(
            ctx,
            identityId,
            connection.id,
            connection,
            failure.status,
            failure.reason,
          ).catch(() => undefined);
      }
      throw error;
    }
    return publishCatalogProbe(ctx, identityId, connection.id, connection, outcome);
  });
  return status;
}

export async function catalogAuthority(
  ctx: RuntimeCatalogContext,
  connection: LocalAgentConnection,
): Promise<CatalogAuthority | undefined> {
  try {
    const identity = await connectionIdentity(connection);
    return { identity, ...executableFacts(ctx, connection) };
  } catch {
    return undefined;
  }
}

export async function matchesCatalogAuthority(
  ctx: RuntimeCatalogContext,
  connection: LocalAgentConnection,
  expected: CatalogAuthority,
) {
  const current = await catalogAuthority(ctx, connection);
  return (
    current !== undefined &&
    current.identity === expected.identity &&
    current.resolvedExecutablePath === expected.resolvedExecutablePath &&
    current.executableSignature === expected.executableSignature
  );
}

export async function isCurrentCatalogAuthority(
  ctx: RuntimeCatalogContext,
  owner: string,
  observed: LocalAgentConnection,
  authority: CatalogAuthority,
): Promise<boolean> {
  // Host process drivers must resolve a specific file. An injected driver in
  // tests is an in-process implementation and need not launch a CLI at all.
  if (
    !ctx.options.createDriver &&
    (!authority.resolvedExecutablePath || !authority.executableSignature)
  )
    return false;
  const current = await loadCatalogConnection(ctx, owner, observed.id);
  ctx.assertActive();
  return Boolean(
    current?.enabled &&
    current.revision === observed.revision &&
    current.driver === observed.driver &&
    current.executablePath === observed.executablePath &&
    current.wslDistribution === observed.wslDistribution &&
    (current.homePath ?? null) === (observed.homePath ?? null) &&
    (await matchesCatalogAuthority(ctx, current, authority)),
  );
}

export async function runCatalogProbe(
  ctx: RuntimeCatalogContext,
  loadConnection: () => Promise<LocalAgentConnection>,
  identityId: string,
): Promise<ProbeOutcome> {
  let observed: LocalAgentConnection | undefined;
  let authority: CatalogAuthority | undefined;
  const outcome = await runProbe(
    ctx,
    async () => {
      observed = await loadConnection();
      authority = await catalogAuthority(ctx, observed);
      return observed;
    },
    identityId,
  );
  const ready = outcome.status.status === 'ready';
  if (
    (outcome.status.status !== 'ready' && outcome.status.discoveryIssue !== 'no_models') ||
    !observed
  )
    return outcome;
  if (authority && (await isCurrentCatalogAuthority(ctx, identityId, observed, authority))) {
    ctx.assertActive();
    const path = authority.resolvedExecutablePath;
    const status =
      path && isAbsolute(path) && authority.executableSignature
        ? { ...outcome.status, resolvedExecutablePath: path }
        : outcome.status;
    return { ...outcome, status, authority };
  }
  return ready ? supersededCatalog(ctx) : outcome;
}

export async function runProbe(
  ctx: RuntimeCatalogContext,
  loadConnection: () => Promise<LocalAgentConnection>,
  identityId: string,
): Promise<ProbeOutcome> {
  ctx.assertActive();
  // A saturated host queues discovery instead of surfacing a user-facing
  // failure. A waiting caller still fails closed when the Profile closes.
  await ctx.probeSlots.reserve();
  let driver: Driver | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const connection = await loadConnection();
    ctx.assertActive();
    await mkdir(ctx.options.cwd, { recursive: true });
    ctx.assertActive();
    driver = ctx.driver(connection, identityId);
    ctx.probes.add(driver);
    const activeDriver = driver;
    let timedOut = false;
    const timedOutPromise = new Promise<never>((_, reject) => {
      timeout = setTimeout(
        () => {
          timedOut = true;
          try {
            activeDriver.cancel();
          } catch {
            /* best effort */
          }
          reject(new LocalAgentError('LOCAL_AGENT_UNAVAILABLE'));
        },
        connection.driver === 'antigravity' ? 90_000 : 30_000,
      );
    });
    try {
      const reported = await Promise.race([activeDriver.probe(), timedOutPromise]);
      const status =
        reported.status === 'ready' && connection.customModels?.length
          ? {
              ...reported,
              models: providerModelsFromSettings(reported.models, connection.customModels),
            }
          : reported;
      ctx.assertActive();
      return { status, reason: statusReason(status) };
    } catch (cause) {
      if (cause instanceof LocalAgentError && cause.code === 'LOCAL_AGENT_UNAVAILABLE')
        return {
          status: { status: 'unavailable', message: cause.message },
          reason: timedOut ? 'timeout' : 'spawn_failed',
        };
      throw cause;
    }
  } finally {
    if (timeout) clearTimeout(timeout);
    try {
      await driver?.close();
    } finally {
      if (driver) ctx.probes.delete(driver);
      ctx.probeSlots.releaseReservation();
    }
  }
}

export async function probeConnection(
  ctx: RuntimeCatalogContext,
  identityId: string,
  id: string,
): Promise<LocalAgentStatus> {
  const { status } = await probeOnce(ctx, JSON.stringify([identityId, id]), () =>
    observeConnection(ctx, identityId, id),
  );
  const previous = ctx.executionFailures.get(JSON.stringify([identityId, id]));
  return status.status === 'ready' && previous && previous.context === status.modelVisibilityContext
    ? { ...status, lastExecutionFailure: previous.failure }
    : status;
}

export async function listNativeSessions(
  ctx: RuntimeCatalogContext,
  owner: string,
  selection: NativeSessionSelection,
  currentOwner: () => Promise<string>,
) {
  ctx.assertActive();
  await ctx.probeSlots.reserve();
  const listing = new DshSessionListing(async () => {
    ctx.assertActive();
    const connection = await ctx.persist(() =>
      ctx.options.store.getConnection(owner, selection.connectionId),
    );
    ctx.assertActive();
    if ((await currentOwner()) !== owner)
      throw new LocalAgentError('LOCAL_AGENT_PERMISSION_DENIED');
    ctx.assertActive();
    return { owner, connection, cwd: ctx.options.cwd };
  });
  ctx.probes.add(listing);
  try {
    const result = await listing.list(selection);
    if ((await currentOwner()) !== owner)
      throw new LocalAgentError('LOCAL_AGENT_PERMISSION_DENIED');
    ctx.assertActive();
    return result;
  } finally {
    ctx.probes.delete(listing);
    ctx.probeSlots.releaseReservation();
  }
}
