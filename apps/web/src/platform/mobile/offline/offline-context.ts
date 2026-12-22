import type { ExecutionContext } from '@memoflow/transport-contracts';

export function boundIdentity(identityAtBoot: string, getIdentityId: () => string) {
  return () => (identityAtBoot.trim() && getIdentityId() === identityAtBoot ? identityAtBoot : '');
}

export function offlineContext(identityId: string): ExecutionContext {
  const requestId = crypto.randomUUID();
  return { requestId, traceId: requestId, startedAt: Date.now(), source: 'system', identityId };
}
