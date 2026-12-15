import type { LocalAgentDriver } from '@memoflow/ai-contracts';

/**
 * T3 ProviderSessionTransitionPolicy separates a new target from reuse of an
 * existing binding. MemoFlow provides no cross-instance continuation proof:
 * even two instances of the same driver never share a native session.
 */
export function nativeSessionTransition(input: {
  sameInstance: boolean;
  sameLaunch: boolean;
  driver: LocalAgentDriver;
  hasSession: boolean;
  hasAccountBinding: boolean;
}): 'fresh' | 'continue' | 'reject' {
  if (!input.sameInstance || !input.hasSession) return 'fresh';
  if (!input.sameLaunch || !input.hasAccountBinding) return 'reject';
  // These adapters pass the requested model when reopening and verify their
  // native account before passing the old session ID to the provider.
  if (input.driver === 'codex' || input.driver === 'claude') return 'continue';
  // A catalog model alone is not a guarantee that a bound session can change it.
  return 'reject';
}
