import { resolveTimeZonePreference, type UserPreferenceProfile } from '@memoflow/setting-contracts';
import {
  requireTimeZoneId,
  createTimeContext,
  type TimeZoneSource,
  type UserTimeContextPort,
} from '@memoflow/time';

const UTC = requireTimeZoneId('UTC');

/** Device hosts supply a live source. Remote hosts explicitly select UTC. */
export class PreferenceUserTimeContextAdapter implements UserTimeContextPort {
  constructor(
    private readonly preferences: {
      getPreferenceProfile(identityId: string): Promise<Pick<UserPreferenceProfile, 'regional'>>;
    },
    private readonly systemTimeZone: TimeZoneSource | 'UTC',
  ) {}

  async getUserTimeContext(identityId: string) {
    const { regional } = await this.preferences.getPreferenceProfile(identityId);
    return createTimeContext({
      timeZone: resolveTimeZonePreference(regional.timeZone, () =>
        this.systemTimeZone === 'UTC' ? UTC : this.systemTimeZone.currentTimeZoneId(),
      ),
      weekStartsOn: regional.weekStartsOn,
    });
  }
}
