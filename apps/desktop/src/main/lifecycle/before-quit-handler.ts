import type { DesktopShutdownCoordinator } from './desktop-shutdown-coordinator';

export interface BeforeQuitEvent {
  preventDefault(): void;
}

/**
 * User-facing recovery seam for a shutdown that a durability check vetoed.
 *
 * Returning true retries the cleanup; returning false cancels the quit and
 * leaves the application (and the active Profile) running.
 */
export interface BeforeQuitRecoveryPort {
  requestRetry(): Promise<boolean>;
}

/**
 * Sole bridge from Electron's before-quit event into the shared shutdown owner.
 *
 * The bridge blocks process exit until cleanup settles. A failed cleanup is a
 * retryable veto, not a reason to terminate: the Profile runtime and its
 * in-memory due facts must survive so the persistence retry can succeed. The
 * user may cancel or retry through {@link BeforeQuitRecoveryPort}.
 *
 * If update-install owns shutdown, it deliberately does not perform the
 * terminal quit: the updater handoff path must authorize that exit itself.
 */
export function createBeforeQuitHandler(
  shutdownCoordinator: DesktopShutdownCoordinator,
  quit: () => void,
  recovery?: BeforeQuitRecoveryPort,
): (event: BeforeQuitEvent) => Promise<void> {
  return async (event: BeforeQuitEvent): Promise<void> => {
    if (shutdownCoordinator.shouldAllowProcessExit) return;

    event.preventDefault();
    console.log('[Lifecycle] Cleaning up before quit...');

    for (;;) {
      const settlement = await shutdownCoordinator.request('normal-quit');

      if (settlement.reason !== 'normal-quit') {
        console.log('[Lifecycle] Quit deferred to update-install owner');
        return;
      }

      if (settlement.status === 'completed') break;

      if (settlement.status === 'timed-out') {
        // Bounded safety policy for an unresponsive cleanup: the coordinator
        // still authorizes the terminal exit after its timeout elapsed.
        console.log('[Lifecycle] Cleanup timed out; proceeding with bounded exit');
        break;
      }

      // Failed cleanup means destructive teardown never began (the Profile
      // durability hook vetoed it). Keep running and let the user decide.
      const shouldRetry = (await recovery?.requestRetry()) ?? false;
      if (!shouldRetry) {
        console.log('[Lifecycle] Quit cancelled; durable cleanup must succeed before exit');
        return;
      }
    }

    if (shutdownCoordinator.shouldAllowProcessExit) return;

    shutdownCoordinator.beginTerminalExit('normal-quit');
    console.log('[Lifecycle] Cleanup completed, quitting...');
    quit();
  };
}
