import type { Prisma, ScheduledInvocation } from '@memoflow/database';
import {
  deriveInvocationAttemptId,
  resolveSchedulerExecutionDomain,
  ScheduledInvocationPrismaRepository,
} from '@memoflow/scheduler';
import type { CrudOperation } from './crud-executor.js';
import { normalizeCrudData } from './crud-normalization.js';
import type { CrudDelegateContainer } from './table-mapping.js';

const intentFields = new Set([
  'handlerKey',
  'payloadVersion',
  'payload',
  'runAt',
  'sourceRevision',
  'retryEnabled',
  'maxRetries',
  'initialDelayMs',
  'maxDelayMs',
  'backoffMultiplier',
  'priority',
  'timeoutMs',
  'name',
  'tags',
]);

function instant(value: unknown): number | null {
  if (value == null) return null;
  return value instanceof Date ? value.getTime() : Date.parse(String(value));
}

function isLocal(tags: unknown): boolean {
  return Array.isArray(tags) && resolveSchedulerExecutionDomain(tags) === 'local';
}

// Client time is not a conflict clock. Compare the observed business revision,
// delivery time and exact execution state; a new claim or retry wins over a
// delayed reconcile, without rejecting unrelated edits in the transaction.
function observed(row: ScheduledInvocation, old: Record<string, unknown>): boolean {
  return (
    old.status === row.status &&
    old.attempt_count === row.attemptCount &&
    old.fencing_token === row.fencingToken &&
    (old.claim_token ?? null) === row.claimToken &&
    instant(old.claim_expires_at) === instant(row.claimExpiresAt) &&
    instant(old.next_attempt_at) === instant(row.nextAttemptAt) &&
    instant(old.run_at) === instant(row.runAt) &&
    String(old.source_revision ?? '') === String(row.sourceRevision ?? '')
  );
}

export async function applyScheduledInvocationPatch(
  tx: CrudDelegateContainer,
  identityId: string,
  operation: CrudOperation,
  next?: CrudOperation,
): Promise<void> {
  if (!operation.old) return;
  const db = tx as unknown as Prisma.TransactionClient;
  const row = await db.scheduledInvocation.findFirst({ where: { id: operation.id, identityId } });
  if (
    !row ||
    !['pending', 'retry_wait', 'running', 'superseded'].includes(row.status) ||
    !observed(row, operation.old)
  )
    return;

  const data = normalizeCrudData(operation.type, operation.data);
  const { id, status, attemptCount, fencingToken, claimToken, claimExpiresAt, updatedAt } = row;
  // Re-check in the write itself, including the server-side update stamp to
  // catch a concurrent replacement that left the same state and fence.
  const expected = { status, attemptCount, fencingToken, updatedAt };
  const where = { id, identityId, ...expected, claimToken, claimExpiresAt };
  const target = data.status ?? status;
  if (target === 'pending' || target === 'superseded') {
    const retiring = target === 'superseded';
    const intent = Object.fromEntries(
      Object.entries(data).filter(([key]) => intentFields.has(key)),
    );
    if (retiring && status === 'superseded') return;
    if (!retiring && status !== 'superseded' && !Object.keys(intent).length) return;
    if ('tags' in intent && isLocal(intent.tags) !== isLocal(row.tags)) return;
    const fence = fencingToken + (retiring || status === 'running' ? 1 : 0);
    if ((data.fencingToken ?? fencingToken) !== fence) return;
    await db.scheduledInvocation.updateMany({
      where,
      data: {
        ...(retiring ? {} : intent),
        status: target,
        fencingToken: fence,
        claimToken: null,
        claimExpiresAt: null,
        nextAttemptAt: null,
      },
    });
    return;
  }

  // Only an explicitly local execution domain can supply execution facts.
  // The desktop repository emits each claim/finish immediately followed by
  // its deterministic attempt in the same transaction. Never upsert attempts
  // separately or trust a client-supplied state without its matching lease.
  if (!isLocal(row.tags)) return;
  const repo = new ScheduledInvocationPrismaRepository(db);
  const attempt = next?.type === 'invocation_attempts' ? next : undefined;
  const detail = normalizeCrudData('invocation_attempts', attempt?.data);
  if (target === 'running' && (status === 'pending' || status === 'retry_wait')) {
    const now = instant(detail.startedAt);
    const expires = instant(data.claimExpiresAt);
    if (
      attempt?.op !== 'PUT' ||
      attempt.id !== deriveInvocationAttemptId(id, attemptCount + 1) ||
      detail.invocationId !== id ||
      data.attemptCount !== attemptCount + 1 ||
      detail.attemptNumber !== data.attemptCount ||
      data.fencingToken !== fencingToken + 1 ||
      detail.fencingToken !== data.fencingToken ||
      typeof data.claimToken !== 'string' ||
      !data.claimToken ||
      detail.claimToken !== data.claimToken ||
      now === null ||
      expires === null ||
      !(expires > now)
    )
      return;
    await repo.claimAndStart({
      invocationId: id,
      identityId,
      expected,
      now,
      claimToken: data.claimToken,
      claimExpiresAt: expires,
      workerId: typeof detail.workerId === 'string' ? detail.workerId : null,
    });
    return;
  }
  if (
    status !== 'running' ||
    !claimToken ||
    !claimExpiresAt ||
    (data.fencingToken ?? fencingToken) !== fencingToken
  )
    return;
  const mayRetry = row.retryEnabled && attemptCount <= row.maxRetries;
  const nextAttemptAt = instant(data.nextAttemptAt);
  if (!attempt) {
    // Local expired-lease recovery does not finish an attempt.
    if (
      claimExpiresAt.getTime() >= Date.now() ||
      target !== (mayRetry ? 'retry_wait' : 'dead_letter') ||
      mayRetry !== (nextAttemptAt !== null)
    )
      return;
    await db.scheduledInvocation.updateMany({
      where,
      data: {
        status: mayRetry ? 'retry_wait' : 'dead_letter',
        claimToken: null,
        claimExpiresAt: null,
        nextAttemptAt: nextAttemptAt === null ? null : new Date(nextAttemptAt),
      },
    });
    return;
  }
  const finishedAt = instant(detail.finishedAt);
  if (
    attempt.op !== 'PATCH' ||
    attempt.id !== deriveInvocationAttemptId(id, attemptCount) ||
    finishedAt === null
  )
    return;
  const outcome = detail.outcome ?? 'timeout';
  if (
    outcome !== 'succeeded' &&
    outcome !== 'skipped' &&
    outcome !== 'permanent_failure' &&
    outcome !== 'retryable_failure' &&
    outcome !== 'timeout'
  )
    return;
  const completion =
    outcome === 'succeeded' || outcome === 'skipped'
      ? outcome
      : outcome === 'permanent_failure'
        ? target === 'failed'
          ? 'failed'
          : 'dead_letter'
        : mayRetry
          ? 'retry_wait'
          : 'dead_letter';
  if (completion !== target || (completion === 'retry_wait') !== (nextAttemptAt !== null)) return;
  await repo.completeAttempt({
    identityId,
    invocationId: id,
    claimToken,
    fencingToken,
    attemptNumber: attemptCount,
    status: completion,
    outcome,
    nextAttemptAt,
    finishedAt,
    result: detail.result as Record<string, unknown> | undefined,
    failureCode: typeof detail.failureCode === 'string' ? detail.failureCode : null,
    failureMessage: typeof detail.failureMessage === 'string' ? detail.failureMessage : null,
    failureRetryable: typeof detail.failureRetryable === 'boolean' ? detail.failureRetryable : null,
  });
}
