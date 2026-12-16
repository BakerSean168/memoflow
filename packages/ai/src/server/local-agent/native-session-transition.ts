import type { LocalAgentDriver } from '@memoflow/ai-contracts';

/**
 * T3 ProviderSessionTransitionPolicy separates a new target from reuse of an
 * existing binding. Map T3 restart_and_resume to a new driver with the
 * persisted session ID on compatible direct switches. Reviewed transfers start fresh.
 */
export function nativeSessionTransition(input: {
  sameInstance: boolean;
  automatic: boolean;
  sameLaunch: boolean;
  driver: LocalAgentDriver;
  hasSession: boolean;
  hasAccountBinding: boolean;
}): 'fresh' | 'continue' | 'reject' {
  if (!input.hasSession || (!input.sameInstance && !input.automatic)) return 'fresh';
  const incompatible = input.sameInstance ? 'reject' : 'fresh';
  if (!input.sameLaunch || !input.hasAccountBinding) return incompatible;
  // These adapters pass the requested model when reopening and verify their
  // native account before passing the old session ID to the provider.
  if (input.driver === 'codex' || input.driver === 'claude') return 'continue';
  // A catalog model alone is not a guarantee that a bound session can change it.
  return incompatible;
}
