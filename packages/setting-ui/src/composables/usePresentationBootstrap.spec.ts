import { defineComponent, h } from 'vue';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fail, ok } from '@memoflow/transport-contracts/result';
import type {
  PreferenceNamespaceResponse,
  UserPreferenceProfile,
} from '@memoflow/setting-contracts';
import { createTestPinia } from '@memoflow/test-utils';
import { SETTING_SERVICE_KEY } from '@setting-ui-test-host/di/keys';
import { getProductTime } from '@setting-ui-test-host/shared/utils/product-time';
import { usePresentationPreferenceStore } from '../stores/presentation-preference-store';
import { usePresentationBootstrap } from './usePresentationBootstrap';

const profile: UserPreferenceProfile = {
  presentation: { theme: 'dark', language: 'en-US', accent: 'ocean-blue' },
  regional: {
    timeZone: 'Asia/Tokyo',
    dateStyle: 'long',
    timeStyle: '12h',
    weekStartsOn: 0,
  },
};

function regionalResponse(
  revision = 1,
  timeZone: UserPreferenceProfile['regional']['timeZone'] = profile.regional.timeZone,
): PreferenceNamespaceResponse {
  return {
    namespace: 'regional',
    preferences: { ...profile.regional, timeZone },
    revision,
  };
}

function mountComposable(options?: {
  profileResult?: ReturnType<typeof ok<UserPreferenceProfile>>;
  regionalResults?: PreferenceNamespaceResponse[];
}) {
  let composable!: ReturnType<typeof usePresentationBootstrap>;
  const pinia = createTestPinia();
  const regionalResults = options?.regionalResults ?? [regionalResponse()];
  const getPreferenceNamespace = vi.fn();
  for (const response of regionalResults) {
    getPreferenceNamespace.mockResolvedValueOnce(ok(response));
  }
  if (regionalResults.length === 1) {
    getPreferenceNamespace.mockResolvedValue(ok(regionalResults[0]!));
  }

  const service = {
    getPreferenceProfile: vi.fn().mockResolvedValue(options?.profileResult ?? ok(profile)),
    getPreferenceNamespace,
    patchPreferenceNamespace: vi.fn().mockResolvedValue(
      ok({
        namespace: 'regional',
        revision: 1,
        changedKeys: ['timeZone'],
      }),
    ),
  };

  mount(
    defineComponent({
      setup() {
        composable = usePresentationBootstrap();
        return () => h('div');
      },
    }),
    {
      global: {
        plugins: [pinia],
        provide: { [SETTING_SERVICE_KEY as symbol]: service },
      },
    },
  );

  return { composable, service, pinia };
}

describe('usePresentationBootstrap canonical preferences', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      'setTimeout',
      vi.fn(() => 1),
    );
  });

  afterEach(() => vi.unstubAllGlobals());

  it('drives shared theme/locale and Product Time from the canonical profile', async () => {
    const { composable, service, pinia } = mountComposable();
    await composable.loadUserPreferences();

    expect(service.patchPreferenceNamespace).not.toHaveBeenCalled();
    expect(service.getPreferenceProfile).toHaveBeenCalledTimes(1);
    expect(usePresentationPreferenceStore(pinia).theme).toBe('dark');
    expect(usePresentationPreferenceStore(pinia).locale).toBe('en-US');
    expect(usePresentationPreferenceStore(pinia).accent).toBe('ocean-blue');
    expect(getProductTime().context).toMatchObject({ timeZone: 'Asia/Tokyo', weekStartsOn: 0 });
    expect(getProductTime().presentation).toMatchObject({
      locale: 'en-US',
      dateStyle: 'long',
      timeStyle: '12h',
    });
  });

  it('resolves the follow-system marker against the device without any write', async () => {
    const deviceTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const systemProfile: UserPreferenceProfile = {
      presentation: { ...profile.presentation, language: 'system' },
      regional: { ...profile.regional, timeZone: 'system' },
    };
    const { composable, service, pinia } = mountComposable({
      regionalResults: [regionalResponse(0, 'system')],
      profileResult: ok(systemProfile),
    });

    await composable.loadUserPreferences();

    expect(service.patchPreferenceNamespace).not.toHaveBeenCalled();
    // 'system' must never leak into a context that needs an IANA zone.
    expect(getProductTime().context.timeZone).not.toBe('system');
    expect(getProductTime().context.timeZone).toBe(deviceTimeZone);
    expect(getProductTime().presentation.locale).toBe('en-US');
    const store = usePresentationPreferenceStore(pinia);
    expect(store.locale).toBe('system');
    expect(store.resolvedLocale).toBe('en-US');
  });

  it('keeps fixed values intact when a later load repeats the same profile', async () => {
    const { composable, service, pinia } = mountComposable();
    await composable.loadUserPreferences();
    await composable.loadUserPreferences();

    // Re-reading canonical state never rewrites a pinned preference.
    expect(service.patchPreferenceNamespace).not.toHaveBeenCalled();
    expect(getProductTime().context.timeZone).toBe('Asia/Tokyo');
    expect(usePresentationPreferenceStore(pinia).locale).toBe('en-US');
  });

  it('falls back to UTC when the device time zone cannot be resolved', async () => {
    const systemProfile: UserPreferenceProfile = {
      presentation: { ...profile.presentation, language: 'system' },
      regional: { ...profile.regional, timeZone: 'system' },
    };
    const resolvedOptions = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ timeZone: '' } as Intl.ResolvedDateTimeFormatOptions);
    try {
      const { composable } = mountComposable({ profileResult: ok(systemProfile) });
      await composable.loadUserPreferences();
      expect(getProductTime().context.timeZone).toBe('UTC');
    } finally {
      resolvedOptions.mockRestore();
    }
  });

  it('pins a fixed stored timezone and language instead of resolving them', async () => {
    const { composable, service } = mountComposable();
    await composable.loadUserPreferences();

    expect(service.patchPreferenceNamespace).not.toHaveBeenCalled();
    expect(getProductTime().context.timeZone).toBe('Asia/Tokyo');
    expect(getProductTime().presentation.locale).toBe('en-US');
  });

  it('rehydrates when user_preference_records changes via sync or import', async () => {
    const { composable, service } = mountComposable();
    await composable.loadUserPreferences();
    expect(service.getPreferenceProfile).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new CustomEvent('db:tables-changed', { detail: { tables: ['goals'] } }));
    await Promise.resolve();
    expect(service.getPreferenceProfile).toHaveBeenCalledTimes(1);

    window.dispatchEvent(
      new CustomEvent('db:tables-changed', {
        detail: { tables: ['user_preference_records'] },
      }),
    );
    await vi.waitFor(() => expect(service.getPreferenceProfile).toHaveBeenCalledTimes(2));
  });

  it('re-reads canonical preferences when a tables-changed event lands mid-load', async () => {
    const { composable, service } = mountComposable();
    let releaseProfile!: (value: unknown) => void;
    service.getPreferenceProfile.mockImplementationOnce(
      () => new Promise((resolve) => (releaseProfile = resolve)),
    );

    const firstLoad = composable.loadUserPreferences();
    // A sync/import write arrives while the first canonical read is in flight;
    // its rehydration must not be dropped by the single-flight guard.
    window.dispatchEvent(
      new CustomEvent('db:tables-changed', {
        detail: { tables: ['user_preference_records'] },
      }),
    );
    await Promise.resolve();

    releaseProfile(ok(profile));
    await firstLoad;
    await vi.waitFor(() => expect(service.getPreferenceProfile).toHaveBeenCalledTimes(2));
  });

  it('keeps device-local Product Time when canonical bootstrap fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { composable, service } = mountComposable({
      profileResult: fail({ code: 'SERVICE_UNAVAILABLE', message: 'down' }) as never,
    });

    await composable.loadUserPreferences();

    expect(service.getPreferenceProfile).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
