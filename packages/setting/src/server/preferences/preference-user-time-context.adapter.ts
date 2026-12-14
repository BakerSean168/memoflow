import { requireTimeZoneId, createTimeContext, type UserTimeContextPort } from '@memoflow/time';
import type { UserPreferenceService } from './user-preference-service';

const FALLBACK_TIME_ZONE = requireTimeZoneId('UTC');

/**
 * Preference-owned implementation of the identity-scoped Product Time seam.
 *
 * Server hosts have no device context: a stored follow-system marker
 * ('system') cannot be resolved to the user's device zone here, so it falls
 * back to UTC. Client surfaces resolve the marker against the device before
 * it reaches any computation.
 */
export class PreferenceUserTimeContextAdapter implements UserTimeContextPort {
  constructor(private readonly preferences: UserPreferenceService) {}

  async getUserTimeContext(identityId: string) {
    const profile = await this.preferences.getPreferenceProfile(identityId);
    const storedZone = profile.regional.timeZone;
    return createTimeContext({
      timeZone: storedZone === 'system' ? FALLBACK_TIME_ZONE : storedZone,
      weekStartsOn: profile.regional.weekStartsOn,
    });
  }
}
