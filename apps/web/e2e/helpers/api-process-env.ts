export type ApiRuntimeLane = 'e2e' | 'host-dev';

export function createApiProcessEnv(
  baseEnv: NodeJS.ProcessEnv,
  runtimeLane: ApiRuntimeLane,
  logDir: string,
): NodeJS.ProcessEnv {
  const immediateAuthSession = runtimeLane === 'e2e' && baseEnv.E2E_IMMEDIATE_AUTH_SESSION === '1';
  return {
    ...baseEnv,
    RUNTIME_LANE: runtimeLane,
    NODE_ENV: baseEnv.NODE_ENV ?? 'test',
    LOCAL_VALIDATION: runtimeLane === 'e2e' ? '1' : '0',
    // E2E accounts are created through the real sign-up flow and then verified
    // through the captured mailbox. Keep that contract explicit: the production
    // default is optional verification, but the Playwright lane still needs the
    // verification email to be issued. Isolated throwaway self-test backends
    // (Android emulator login evidence) opt into immediate sessions explicitly.
    AUTH_REQUIRE_EMAIL_VERIFICATION: immediateAuthSession ? '0' : runtimeLane === 'e2e' ? '1' : '0',
    LOG_DIR: baseEnv.LOG_DIR || logDir,
  };
}
