import { useAuthenticationStore } from '@memoflow/app-vue/web-core';
import { ResultHttpClient, resetEmailVerificationCircuit } from '@memoflow/http-client';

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
  window.location.href = '/auth';
}

export const resultHttpClient = new ResultHttpClient({
  baseURL: '/api/v1',
  timeout: 15000,
  axiosConfig: { withCredentials: true },
  onUnauthorized: handleWebSessionInvalid,
  expectedIdentityProvider: webExpectedIdentity,
  enableLogging: import.meta.env.DEV,
});
