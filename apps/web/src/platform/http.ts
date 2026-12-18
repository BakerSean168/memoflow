import { useAuthenticationStore } from '@memoflow/app-vue/web-core';
import { ResultHttpClient, resetEmailVerificationCircuit } from '@memoflow/http-client';
import { getWebRuntime } from './mobile/runtime';

/** The identity the current page believes it is acting as. */
export function webExpectedIdentity(): string | null {
  try {
    return useAuthenticationStore().getIdentityId ?? null;
  } catch {
    return null;
  }
}

/** Drops the stale page identity and returns to the sign-in surface. */
export function handleWebSessionInvalid(): void {
  resetEmailVerificationCircuit();
  try {
    useAuthenticationStore().reset();
  } catch {
    // The auth store may not be installed during early bootstrap failures.
  }
  // A rejected Bearer token must not be reused: clear it so the bundled client
  // returns to the login surface instead of looping on a dead session.
  void getWebRuntime().persistToken(null);
  window.location.href = '/auth';
}

let cachedResultHttpClient: ResultHttpClient | null = null;

/**
 * ResultHttpClient bound to the current runtime. Built lazily after
 * `initWebRuntime()` so a bundled shell points at its discovered server with a
 * Bearer token, while a browser tab keeps same-origin cookies.
 */
export function getResultHttpClient(): ResultHttpClient {
  if (cachedResultHttpClient) return cachedResultHttpClient;
  const runtime = getWebRuntime();
  cachedResultHttpClient = new ResultHttpClient({
    baseURL: runtime.apiBaseUrl,
    timeout: 15000,
    axiosConfig: { withCredentials: runtime.withCredentials },
    onUnauthorized: handleWebSessionInvalid,
    expectedIdentityProvider: webExpectedIdentity,
    tokenProvider: runtime.tokenProvider,
    enableLogging: import.meta.env.DEV,
  });
  return cachedResultHttpClient;
}

/** Test seam: drop the cached client so a new runtime takes effect. */
export function resetResultHttpClientForTests(): void {
  cachedResultHttpClient = null;
}
