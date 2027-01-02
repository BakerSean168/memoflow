import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import { createSettingPowerSyncTimeQuery } from '@memoflow/setting/mobile';
import {
  createSystemTimeZoneSource,
  requireTimeZoneId,
  type TimeContext,
  type UserTimeContextPort,
} from '@memoflow/time';

/** Resolve system preferences on every read, with UTC only when the device cannot report a zone. */
export function createMobileUserTimeContextPort(
  db: IElectronDatabaseTransaction,
  getIdentityId: () => string,
): UserTimeContextPort {
  const system = createSystemTimeZoneSource();
  const query = createSettingPowerSyncTimeQuery(db, {
    currentTimeZoneId() {
      try {
        return system.currentTimeZoneId();
      } catch {
        return requireTimeZoneId('UTC');
      }
    },
  });
  return {
    async getUserTimeContext(identityId, budget) {
      const assertIdentity = () => {
        if (!identityId.trim() || identityId !== getIdentityId())
          throw new Error('No matching identity for offline time context');
      };
      assertIdentity();
      const context = await query.getUserTimeContext(identityId, budget);
      assertIdentity();
      return context;
    },
  };
}

/** Serial, drainable refresh for preference watches and live device-zone changes. */
export function createMobileTimeContextMonitor(options: {
  initialContext: TimeContext;
  port: UserTimeContextPort;
  getIdentityId: () => string;
  isActive: () => boolean;
  onChanged: () => Promise<void>;
  onError: (cause: unknown) => void;
}) {
  let previous = options.initialContext;
  let stopped = false;
  let queued = false;
  let inFlight: Promise<void> | null = null;
  function refresh(): Promise<void> {
    if (stopped || !options.isActive()) return Promise.resolve();
    queued = true;
    if (inFlight) return inFlight;
    const run = Promise.resolve()
      .then(async () => {
        do {
          queued = false;
          const identity = options.getIdentityId();
          if (!identity || stopped || !options.isActive()) break;
          try {
            const context = await options.port.getUserTimeContext(identity);
            if (stopped || identity !== options.getIdentityId() || !options.isActive()) break;
            if (
              context.timeZone !== previous.timeZone ||
              context.weekStartsOn !== previous.weekStartsOn
            ) {
              await options.onChanged();
              previous = context;
            }
          } catch (cause) {
            if (!stopped) options.onError(cause);
          }
        } while (queued && !stopped);
      })
      .finally(() => {
        if (inFlight === run) inFlight = null;
      });
    inFlight = run;
    return run;
  }
  // WebViews have no portable timezone-change event. Foreground polling and resume/focus checks
  // cover device changes without a background worker. Preference writes also call refresh.
  const timer = setInterval(() => {
    void refresh();
  }, 30_000);
  return {
    refresh,
    async dispose() {
      stopped = true;
      queued = false;
      clearInterval(timer);
      await inFlight;
    },
  };
}
