import type { PresentationPreferences, RegionalPreferences } from '@memoflow/setting-contracts';
import {
  parseTimeZoneId,
  requireTimeZoneId,
  resolvePresentationLocale,
} from '@memoflow/shared-primitives';
import { createTimeFacade } from '@memoflow/time';

export function createRegionalFormatPreview(
  preferences: RegionalPreferences & Pick<PresentationPreferences, 'language'>,
  systemTimeZone: string,
) {
  const zone = preferences.timeZone === 'system' ? systemTimeZone : preferences.timeZone;
  const time = createTimeFacade({
    context: {
      timeZone: parseTimeZoneId(zone) ? requireTimeZoneId(zone) : requireTimeZoneId('UTC'),
      weekStartsOn: preferences.weekStartsOn,
    },
    presentation: {
      locale: resolvePresentationLocale(preferences.language),
      dateStyle: preferences.dateStyle,
      timeStyle: preferences.timeStyle,
    },
  });
  // Compare every format against the same instant, even while preferences change.
  const sampleInstant = Date.UTC(2026, 8, 23, 13, 45);
  return {
    date: (dateStyle: RegionalPreferences['dateStyle']) =>
      time.format.date(sampleInstant, { dateStyle }),
    time: (timeStyle: RegionalPreferences['timeStyle']) =>
      time.format.hm(sampleInstant, { timeStyle }),
  };
}
