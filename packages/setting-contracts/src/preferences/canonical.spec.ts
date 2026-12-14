import { describe, expect, it } from 'vitest';
import {
  ACCENT_VALUES,
  AccentSchema,
  DEFAULT_USER_PREFERENCE_PROFILE,
  PREFERENCE_NAMESPACES,
  PREFERENCE_NAMESPACE_REGISTRY,
  PreferenceMutationReceiptSchema,
  PreferenceNamespaceResponseSchema,
  PreferenceNamespaceSchema,
  PreferenceRevisionConflictSchema,
  PresentationPreferencesPatchSchema,
  PresentationPreferencesSchema,
  RegionalPreferencesPatchSchema,
  RegionalPreferencesSchema,
  UserPreferenceProfileSchema,
  createDefaultUserPreferenceProfile,
  isFollowSystemPreference,
  resolveLocalePreference,
  resolveTimeZonePreference,
} from './canonical';

describe('canonical user preference contracts', () => {
  it('keeps the namespace registry closed', () => {
    expect(PREFERENCE_NAMESPACES).toEqual(['presentation', 'regional']);
    expect(Object.keys(PREFERENCE_NAMESPACE_REGISTRY)).toEqual(PREFERENCE_NAMESPACES);
    expect(PreferenceNamespaceSchema.safeParse('presentation').success).toBe(true);
    expect(PreferenceNamespaceSchema.safeParse('workflow').success).toBe(false);
  });

  it('rejects unknown namespace and preference keys', () => {
    expect(
      PresentationPreferencesSchema.safeParse({
        theme: 'auto',
        language: 'en-US',
        typo: true,
      }).success,
    ).toBe(false);
    expect(
      RegionalPreferencesSchema.safeParse({
        timeZone: 'UTC',
        dateStyle: 'medium',
        timeStyle: '24h',
        weekStartsOn: 1,
        currency: 'USD',
      }).success,
    ).toBe(false);
    expect(
      UserPreferenceProfileSchema.safeParse({
        presentation: { theme: 'auto', language: 'en-US' },
        regional: {
          timeZone: 'UTC',
          dateStyle: 'medium',
          timeStyle: '24h',
          weekStartsOn: 1,
        },
        notification: { useCustomNotification: true },
      }).success,
    ).toBe(false);
  });

  it('accepts the follow-system marker for language and timezone storage', () => {
    expect(
      PresentationPreferencesSchema.parse({ theme: 'auto', language: 'system' }).language,
    ).toBe('system');
    expect(
      RegionalPreferencesSchema.parse({
        timeZone: 'system',
        dateStyle: 'medium',
        timeStyle: '24h',
        weekStartsOn: 1,
      }).timeZone,
    ).toBe('system');
    expect(PresentationPreferencesPatchSchema.parse({ language: 'system' })).toEqual({
      language: 'system',
    });
    expect(RegionalPreferencesPatchSchema.parse({ timeZone: 'system' })).toEqual({
      timeZone: 'system',
    });
    expect(isFollowSystemPreference('system')).toBe(true);
    expect(isFollowSystemPreference('zh-CN')).toBe(false);
    expect(isFollowSystemPreference('Asia/Tokyo')).toBe(false);
  });

  it('resolves stored follow-system markers to device-resolved concrete values', () => {
    expect(resolveLocalePreference('system', () => 'en-US')).toBe('en-US');
    expect(resolveLocalePreference('zh-CN', () => 'en-US')).toBe('zh-CN');
    expect(resolveTimeZonePreference('system', () => 'Asia/Shanghai' as never)).toBe(
      'Asia/Shanghai',
    );
    expect(resolveTimeZonePreference('Asia/Tokyo' as never, () => 'UTC' as never)).toBe(
      'Asia/Tokyo',
    );
  });

  it('accepts supported values and validates the IANA timezone boundary', () => {
    expect(
      RegionalPreferencesSchema.parse({
        timeZone: 'UTC',
        dateStyle: 'short',
        timeStyle: '12h',
        weekStartsOn: 0,
      }).timeZone,
    ).toBe('UTC');
    expect(
      RegionalPreferencesSchema.parse({
        timeZone: 'Asia/Tokyo',
        dateStyle: 'long',
        timeStyle: '24h',
        weekStartsOn: 6,
      }).timeZone,
    ).toBe('Asia/Tokyo');
    expect(
      RegionalPreferencesSchema.safeParse({
        timeZone: 'Mars/Olympus_Mons',
        dateStyle: 'medium',
        timeStyle: '24h',
        weekStartsOn: 1,
      }).success,
    ).toBe(false);
  });

  it('provides pure deterministic follow-system defaults without persistence identity fields', () => {
    const first = createDefaultUserPreferenceProfile();
    const second = createDefaultUserPreferenceProfile();

    expect(first).toEqual({
      presentation: {
        theme: 'auto',
        language: 'system',
        accent: 'brand-gold',
        lightAccent: 'brand-gold',
        darkAccent: 'brand-gold',
      },
      regional: {
        timeZone: 'system',
        dateStyle: 'medium',
        timeStyle: '24h',
        weekStartsOn: 1,
      },
    });
    expect(first).not.toBe(second);
    expect(first.presentation).not.toBe(second.presentation);
    expect(first.regional).not.toBe(second.regional);
    expect(DEFAULT_USER_PREFERENCE_PROFILE).toEqual(first);
    expect(Object.keys(first)).toEqual(['presentation', 'regional']);
    expect(first).not.toHaveProperty('identityId');
    expect(first).not.toHaveProperty('id');
    expect(first).not.toHaveProperty('revision');
  });

  it('accepts supported accents and defaults legacy profiles to brand gold', () => {
    for (const accent of ACCENT_VALUES) {
      expect(AccentSchema.safeParse(accent).success).toBe(true);
    }
    expect(AccentSchema.safeParse('amber').success).toBe(false);
    expect(AccentSchema.safeParse(null).success).toBe(false);

    const legacyProfile = PresentationPreferencesSchema.parse({ theme: 'dark', language: 'en-US' });
    expect(legacyProfile.accent).toBe('brand-gold');
    expect(legacyProfile.lightAccent).toBe('brand-gold');
    expect(legacyProfile.darkAccent).toBe('brand-gold');

    const migratedProfile = PresentationPreferencesSchema.parse({
      theme: 'dark',
      language: 'en-US',
      accent: 'violet',
    });
    expect(migratedProfile.accent).toBe('violet');
    expect(migratedProfile.lightAccent).toBe('violet');
    expect(migratedProfile.darkAccent).toBe('violet');

    const dualAccentProfile = PresentationPreferencesSchema.parse({
      theme: 'auto',
      language: 'zh-CN',
      lightAccent: 'ocean-blue',
      darkAccent: 'emerald-green',
    });
    expect(dualAccentProfile.lightAccent).toBe('ocean-blue');
    expect(dualAccentProfile.darkAccent).toBe('emerald-green');
    expect(dualAccentProfile.accent).toBe('ocean-blue');

    expect(
      PresentationPreferencesSchema.safeParse({
        theme: 'dark',
        language: 'en-US',
        accent: 'amber',
      }).success,
    ).toBe(false);
  });

  it('keeps accent optional in presentation patches and migrates legacy patches', () => {
    expect(PresentationPreferencesPatchSchema.parse({})).toEqual({});
    expect(PresentationPreferencesPatchSchema.parse({ accent: 'ocean-blue' })).toEqual({
      accent: 'ocean-blue',
      lightAccent: 'ocean-blue',
      darkAccent: 'ocean-blue',
    });
    expect(
      PresentationPreferencesPatchSchema.parse({ theme: 'light', accent: 'rose-red' }),
    ).toEqual({
      theme: 'light',
      accent: 'rose-red',
      lightAccent: 'rose-red',
      darkAccent: 'rose-red',
    });
    expect(PresentationPreferencesPatchSchema.parse({ lightAccent: 'violet' })).toEqual({
      lightAccent: 'violet',
    });
    expect(PresentationPreferencesPatchSchema.parse({ darkAccent: 'emerald-green' })).toEqual({
      darkAccent: 'emerald-green',
    });
    expect(PresentationPreferencesPatchSchema.safeParse({ accent: 'amber' }).success).toBe(false);
  });

  it('keeps response, receipt, and conflict shapes strict', () => {
    expect(
      PreferenceNamespaceResponseSchema.safeParse({
        namespace: 'presentation',
        preferences: { theme: 'dark', language: 'en-US' },
        revision: 0,
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      PreferenceMutationReceiptSchema.parse({
        namespace: 'regional',
        revision: 2,
        changedKeys: ['timeZone'],
      }),
    ).toEqual({ namespace: 'regional', revision: 2, changedKeys: ['timeZone'] });
    expect(
      PreferenceRevisionConflictSchema.parse({
        code: 'preference_revision_conflict',
        namespace: 'regional',
        expectedRevision: 1,
        latest: {
          namespace: 'regional',
          preferences: {
            timeZone: 'UTC',
            dateStyle: 'medium',
            timeStyle: '24h',
            weekStartsOn: 1,
          },
          revision: 2,
        },
      }),
    ).toMatchObject({
      code: 'preference_revision_conflict',
      expectedRevision: 1,
      latest: { revision: 2 },
    });
  });
});
