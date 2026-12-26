/**
 * Unified mobile session cleanup coordinator (#1689, F2-a).
 *
 * Centralizes session teardown behind injected callbacks so concurrent 401
 * responses, duplicate logouts, and session expirations coalesce into one
 * ordered cleanup run:
 *   1. Capture the previous identity before resetting auth state.
 *   2. Dispose the offline runtime (releasing handles without wiping unsynced
 *      local business data).
 *   3. Dispose active realtime sources (SSE / EventSource / subscriptions).
 *   4. Clear pairing state scoped to the captured previous identity.
 *   5. Clear persisted credentials (e.g. secure token / session snapshot).
 *   6. Reset in-memory auth state.
 *   7. Navigate once after cleanup finishes.
 *
 * Individual step failures are isolated and reported in the result so a single
 * failing disposer or slow secure storage error never blocks later steps or
 * traps the user in a half-cleaned session.
 */

export type SessionCleanupReason =
  | 'logout'
  | 'unauthorized'
  | 'session-expired'
  | 'account-switched'
  | 'manual';

export interface SessionCleanupIdentity {
  readonly serverOrigin?: string | null;
  readonly identityId?: string | null;
  readonly profile?: string | null;
}

export interface SessionCleanupContext {
  readonly reason: SessionCleanupReason;
  /** Identity captured synchronously before auth state is reset. */
  readonly previousIdentity: SessionCleanupIdentity;
}

export type SessionCleanupStepName =
  | 'capture-identity'
  | 'dispose-offline-runtime'
  | 'dispose-realtime'
  | 'clear-pairing'
  | 'clear-credentials'
  | 'reset-auth-state'
  | 'navigate';

export interface SessionCleanupFailure {
  readonly step: SessionCleanupStepName;
  readonly error: unknown;
}

export interface SessionCleanupResult {
  readonly reason: SessionCleanupReason;
  readonly previousIdentity: SessionCleanupIdentity;
  /** True when this call joined an already in-flight cleanup run. */
  readonly deduplicated: boolean;
  /** Isolated errors thrown by individual cleanup steps. */
  readonly failures: readonly SessionCleanupFailure[];
  /** True when `navigate` completed without throwing. */
  readonly navigated: boolean;
}

export interface SessionCleanupCallbacks {
  /** Capture the active identity synchronously before any state is cleared. */
  readonly captureIdentity?: () => SessionCleanupIdentity | null | undefined;
  /**
   * Release offline runtime handles, timers, and listeners.
   * Implementations MUST preserve unsynced local business data.
   */
  readonly disposeOfflineRuntime?: (context: SessionCleanupContext) => void | Promise<void>;
  /** Stop active realtime streams and subscriptions. */
  readonly disposeRealtime?: (context: SessionCleanupContext) => void | Promise<void>;
  /** Clear pairing state for the captured previous identity. */
  readonly clearPairing?: (context: SessionCleanupContext) => void | Promise<void>;
  /** Clear persisted credentials and snapshots from secure storage. */
  readonly clearCredentials?: (context: SessionCleanupContext) => void | Promise<void>;
  /** Reset in-memory authentication state after capturing the old identity. */
  readonly resetAuthState?: (context: SessionCleanupContext) => void | Promise<void>;
  /** Navigate once after all cleanup steps have settled. */
  readonly navigate?: (context: SessionCleanupContext) => void | Promise<void>;
  /** Optional observer invoked whenever a cleanup step throws. */
  readonly onError?: (failure: SessionCleanupFailure, context: SessionCleanupContext) => void;
}

export interface SessionCleanupCoordinator {
  /** Run or join the single ordered session cleanup flow. */
  cleanup(reason: SessionCleanupReason): Promise<SessionCleanupResult>;
  /** Whether a cleanup run is currently in flight. */
  isCleaningUp(): boolean;
}

function normalizeIdentity(
  identity: SessionCleanupIdentity | null | undefined,
): SessionCleanupIdentity {
  if (!identity) return {};
  return {
    ...(identity.serverOrigin !== undefined ? { serverOrigin: identity.serverOrigin } : {}),
    ...(identity.identityId !== undefined ? { identityId: identity.identityId } : {}),
    ...(identity.profile !== undefined ? { profile: identity.profile } : {}),
  };
}

/**
 * Create a callback-injected session cleanup coordinator.
 *
 * The coordinator itself holds no references to DI, bootstrap, stores, or
 * routers so F2-b can wire concrete mobile implementations cleanly.
 */
export function createSessionCleanupCoordinator(
  callbacks: SessionCleanupCallbacks,
): SessionCleanupCoordinator {
  let inFlight: Promise<SessionCleanupResult> | null = null;

  const notifyError = (failure: SessionCleanupFailure, context: SessionCleanupContext): void => {
    try {
      callbacks.onError?.(failure, context);
    } catch {
      // Diagnostic observers must never interrupt cleanup or navigation.
    }
  };

  const run = async (reason: SessionCleanupReason): Promise<SessionCleanupResult> => {
    const failures: SessionCleanupFailure[] = [];

    let previousIdentity: SessionCleanupIdentity = {};
    if (callbacks.captureIdentity) {
      try {
        previousIdentity = normalizeIdentity(callbacks.captureIdentity());
      } catch (error) {
        const failure: SessionCleanupFailure = { step: 'capture-identity', error };
        failures.push(failure);
        notifyError(failure, { reason, previousIdentity });
      }
    }

    const context: SessionCleanupContext = {
      reason,
      previousIdentity,
    };

    const runStep = async (
      step: Exclude<SessionCleanupStepName, 'capture-identity'>,
      fn: ((ctx: SessionCleanupContext) => void | Promise<void>) | undefined,
    ): Promise<boolean> => {
      if (!fn) return false;
      try {
        await fn(context);
        return true;
      } catch (error) {
        const failure: SessionCleanupFailure = { step, error };
        failures.push(failure);
        notifyError(failure, context);
        return false;
      }
    };

    await runStep('dispose-offline-runtime', callbacks.disposeOfflineRuntime);
    await runStep('dispose-realtime', callbacks.disposeRealtime);
    await runStep('clear-pairing', callbacks.clearPairing);
    await runStep('clear-credentials', callbacks.clearCredentials);
    await runStep('reset-auth-state', callbacks.resetAuthState);
    const navigated = await runStep('navigate', callbacks.navigate);

    return {
      reason,
      previousIdentity,
      deduplicated: false,
      failures,
      navigated,
    };
  };

  return {
    cleanup(reason: SessionCleanupReason): Promise<SessionCleanupResult> {
      if (inFlight) {
        return inFlight.then((result) => ({ ...result, deduplicated: true }));
      }
      const pending = run(reason).finally(() => {
        if (inFlight === pending) {
          inFlight = null;
        }
      });
      inFlight = pending;
      return pending;
    },
    isCleaningUp(): boolean {
      return inFlight !== null;
    },
  };
}
