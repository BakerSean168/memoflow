import { useAuthenticationStore } from '@memoflow/app-vue/web-core';
import { ResultHttpClient, resetEmailVerificationCircuit } from '@memoflow/http-client';
import {
  createSessionCleanupCoordinator,
  type SessionCleanupContext,
  type SessionCleanupCoordinator,
  type SessionCleanupIdentity,
  type SessionCleanupReason,
  type SessionCleanupResult,
  type SessionCleanupStepName,
} from './mobile/session-cleanup';
import { getWebRuntime } from './mobile/runtime';

/** The identity the current page believes it is acting as. */
export function webExpectedIdentity(): string | null {
  try {
    return useAuthenticationStore().getIdentityId ?? null;
  } catch {
    return null;
  }
}

const AUTH_LOCATION = '/auth';

/** Step labels a wiring callback may attach to (the coordinator owns the rest). */
export type WebSessionCleanupStep = Extract<
  SessionCleanupStepName,
  'dispose-offline-runtime' | 'dispose-realtime' | 'clear-pairing' | 'clear-credentials'
>;

/**
 * Capture the identity the page currently believes it is acting as. The server
 * origin is attached when the runtime can resolve it; the plain browser lane
 * keeps the same-origin cookie session and has no persisted token.
 */
export function captureWebSessionIdentity(): SessionCleanupIdentity {
  let serverOrigin: string | null = null;
  try {
    const runtime = getWebRuntime();
    if (runtime.mode === 'bundled') {
      serverOrigin = runtime.authBaseUrl;
    } else if (typeof window !== 'undefined' && typeof window.location?.origin === 'string') {
      serverOrigin = window.location.origin;
    }
  } catch {
    serverOrigin = null;
  }
  return {
    ...(serverOrigin ? { serverOrigin } : {}),
    identityId: webExpectedIdentity(),
  };
}

function sameSessionIdentity(
  left: SessionCleanupIdentity | null | undefined,
  right: SessionCleanupIdentity | null | undefined,
): boolean {
  if ((left?.identityId ?? null) !== (right?.identityId ?? null)) return false;
  // A captured identity that knows its server origin must also match; an
  // observer that only knows the identity (e.g. the offline connector) is
  // compared by identity alone.
  if (left?.serverOrigin != null && (left.serverOrigin ?? null) !== (right?.serverOrigin ?? null)) {
    return false;
  }
  return true;
}

/**
 * A resource cleanup callback owned by the application wiring. Each callback
 * runs inside its F2-a coordinator stage (`dispose-offline-runtime` for the
 * offline runtime, `dispose-realtime` for legacy listeners/timers, etc.) before
 * credentials are dropped and before navigation. A thrown error is isolated by
 * the coordinator's step runner so one failing disposer never blocks the
 * remaining steps.
 */
export interface WebSessionCleanupCallback {
  readonly step: WebSessionCleanupStep;
  readonly run: (context: SessionCleanupContext) => void | Promise<void>;
  readonly resource?: string;
}

let exitCallbacks: WebSessionCleanupCallback[] = [];
let coordinator: SessionCleanupCoordinator | null = null;
let testNavigate: ((context: SessionCleanupContext) => void | Promise<void>) | null = null;
let perRunNavigate: ((context: SessionCleanupContext) => void | Promise<void>) | null = null;
// `window.location.replace` returns synchronously while Chromium finishes
// unloading asynchronously; suppress a second replace triggered by a late 401
// so it does not abort the first `/auth` navigation with net::ERR_ABORTED.
let webRedirectInFlight = false;

/**
 * Register a legacy-identity resource cleanup callback for the current web
 * session. Returns an unsubscribe function.
 */
export function registerWebSessionCleanupCallback(callback: WebSessionCleanupCallback): () => void {
  exitCallbacks = [...exitCallbacks, callback];
  return () => {
    exitCallbacks = exitCallbacks.filter((item) => item !== callback);
  };
}

/** @internal Test seam: observe the navigate stage without a real page. */
export function setWebSessionNavigateForTests(
  navigate: ((context: SessionCleanupContext) => void | Promise<void>) | null,
): void {
  testNavigate = navigate;
}

/** @internal Test seam: drop registered callbacks and the cached coordinator. */
export function resetWebSessionCleanupForTests(): void {
  exitCallbacks = [];
  coordinator = null;
  testNavigate = null;
  perRunNavigate = null;
  webRedirectInFlight = false;
}

async function runStepCallbacks(
  step: WebSessionCleanupStep,
  context: SessionCleanupContext,
): Promise<void> {
  let firstFailure: unknown;
  let failed = false;
  for (const callback of [...exitCallbacks]) {
    if (callback.step !== step) continue;
    try {
      await callback.run(context);
    } catch (error) {
      if (!failed) {
        failed = true;
        firstFailure = error;
      }
    }
  }
  // Surface the first failure so the coordinator records it in the result; the
  // remaining callbacks of the stage have still run.
  if (failed) throw firstFailure;
}

function getCoordinator(): SessionCleanupCoordinator {
  if (coordinator) return coordinator;
  coordinator = createSessionCleanupCoordinator({
    captureIdentity: captureWebSessionIdentity,
    // Legacy identity resources are released in F2-a order before credentials
    // are dropped, so each disposer can still be scoped by the captured
    // previous identity.
    disposeOfflineRuntime: (context) => runStepCallbacks('dispose-offline-runtime', context),
    disposeRealtime: (context) => runStepCallbacks('dispose-realtime', context),
    clearPairing: (context) => runStepCallbacks('clear-pairing', context),
    clearCredentials: async (context) => {
      await runStepCallbacks('clear-credentials', context);
      resetEmailVerificationCircuit();
      // A rejected Bearer token must not be reused: clear it so the bundled
      // client returns to the login surface instead of looping on a dead session.
      try {
        await getWebRuntime().persistToken(null);
      } catch {
        // A storage failure must not trap the user on a dead session.
      }
    },
    resetAuthState: () => {
      try {
        useAuthenticationStore().reset();
      } catch {
        // The auth store may not be installed during early bootstrap failures.
      }
    },
    navigate: async (context) => {
      if (perRunNavigate) {
        await perRunNavigate(context);
        return;
      }
      if (testNavigate) {
        await testNavigate(context);
        return;
      }
      // The rejected session must not be revived by the back button.
      if (webRedirectInFlight) return;
      webRedirectInFlight = true;
      window.location.replace(AUTH_LOCATION);
    },
  });
  return coordinator;
}

export interface WebSessionCleanupOptions {
  /**
   * Identity captured when the event was raised. When the page has already
   * moved on to a different identity, the late event is rejected so it cannot
   * clear the new identity's session.
   */
  readonly observedIdentity?: SessionCleanupIdentity | null;
  /** Overrides the cleanup reason (active logout vs passive unauthorized). */
  readonly reason?: SessionCleanupReason;
  /** Optional navigate stage for this run (defaults to `/auth`). */
  readonly navigate?: (context: SessionCleanupContext) => void | Promise<void>;
}

/**
 * Run the unified session cleanup (F2-a coordinator) for the web host. Cleanup
 * completes locally before navigation; a late event from an earlier identity
 * is rejected without touching the current identity's state.
 */
export function cleanupWebSession(
  options: WebSessionCleanupOptions = {},
): Promise<SessionCleanupResult | null> {
  if (
    options.observedIdentity &&
    !sameSessionIdentity(options.observedIdentity, captureWebSessionIdentity())
  ) {
    return Promise.resolve(null);
  }
  const activeCoordinator = getCoordinator();
  const navigate = options.navigate;
  if (navigate && !activeCoordinator.isCleaningUp()) {
    // A cleanup that joins an in-flight run keeps the in-flight run's target.
    perRunNavigate = navigate;
  }
  return activeCoordinator.cleanup(options.reason ?? 'unauthorized').finally(() => {
    if (perRunNavigate === navigate) perRunNavigate = null;
  });
}

/**
 * A 401 notification from any HTTP client. Runs the unified F2-a cleanup of
 * the identity the page is currently acting as. The HTTP clients only fire
 * this for the identity the request was issued for (`expectedIdentityProvider`),
 * and `cleanupWebSession` rejects a request that raced an identity change.
 */
export function handleWebSessionInvalid(): void {
  void cleanupWebSession().catch(() => undefined);
}

/**
 * Active logout driven by the app's logout handler. The caller has already
 * revoked the server session (or confirmed the session is gone); this runs the
 * same F2-a cleanup order that a passive 401 uses.
 */
export function completeWebLogout(
  options: Omit<WebSessionCleanupOptions, 'reason'> = {},
): Promise<SessionCleanupResult | null> {
  return cleanupWebSession({ ...options, reason: 'logout' });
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
