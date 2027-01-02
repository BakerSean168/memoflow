import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import {
  createDefaultPreferenceNamespace,
  RegionalPreferencesSchema,
} from '@memoflow/setting-contracts';
import {
  createSystemTimeZoneSource,
  type TimeZoneSource,
  type UserTimeContextPort,
} from '@memoflow/time';
import { PreferenceUserTimeContextAdapter } from '../preferences/preference-user-time-context.adapter';
import { UserPreferencePowerSyncRepository } from './adapters/powersync/user-preference-powersync.repository';

/** Read-only local preference seam: missing rows use canonical defaults; no writes or cache. */
export function createSettingPowerSyncTimeQuery(
  db: IElectronDatabaseTransaction,
  systemTimeZone: TimeZoneSource = createSystemTimeZoneSource(),
): UserTimeContextPort {
  const repository = new UserPreferencePowerSyncRepository(db);
  return new PreferenceUserTimeContextAdapter(
    {
      async getPreferenceProfile(identityId) {
        const regional = await repository.find(identityId, 'regional');
        return {
          regional: regional
            ? RegionalPreferencesSchema.parse(regional.payload)
            : createDefaultPreferenceNamespace('regional'),
        };
      },
    },
    systemTimeZone,
  );
}
