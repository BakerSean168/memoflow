import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import type { UserPreferenceProfile } from '@memoflow/setting-contracts';
import { usePresentationPreferenceStore } from '../stores/presentation-preference-store';
import { useSettingUiHost } from '../setting-ui-host';
import { isPreferenceTablesChanged } from './preferenceChangeEvent';

/**
 * Root presentation bootstrap from the canonical UserPreferenceProfile.
 * No legacy UserSetting/defaults/Account preference fallback is allowed here.
 *
 * The stored profile may carry the follow-system marker ('system') for the
 * time zone and language; the Product Time session and the presentation
 * store each resolve it against the device, so no session-only substitution
 * is performed here.
 */
export function usePresentationBootstrap() {
  // The host is resolved inside the composable so it binds to the caller's
  // component scope instead of a module-level singleton (#1677 决策 2).
  const settingHost = useSettingUiHost();
  const presentationStore = usePresentationPreferenceStore();
  const settingService = settingHost.useStrictInject(
    settingHost.SETTING_SERVICE_KEY,
    'SettingService',
  );

  let loadingPromise: Promise<void> | null = null;
  let pendingReload = false;
  let scheduledLoad: ReturnType<typeof globalThis.setTimeout> | null = null;
  const browserWindow = globalThis as unknown as {
    requestIdleCallback?: (callback: IdleRequestCallback, options?: IdleRequestOptions) => number;
  };

  function scheduleLoadUserPreferences() {
    if (loadingPromise || scheduledLoad !== null) return;

    const run = () => {
      scheduledLoad = null;
      void loadUserPreferences();
    };

    if (browserWindow.requestIdleCallback) {
      browserWindow.requestIdleCallback(run, { timeout: 3000 });
      return;
    }
    scheduledLoad = globalThis.setTimeout(run, 0);
  }

  async function loadUserPreferences(): Promise<void> {
    // A load already in flight returns stale-by-definition data. Record the
    // request and re-read once it settles, so a db:tables-changed rehydration
    // raised during the load is applied instead of dropped.
    if (loadingPromise) {
      pendingReload = true;
      return loadingPromise;
    }

    loadingPromise = (async () => {
      try {
        const profile = unwrapOrThrowError<UserPreferenceProfile>(
          await settingService.getPreferenceProfile(),
        );
        presentationStore.syncFromUserPreferenceProfile(profile);
        settingHost.setProductTimePreferences(profile);
      } catch (error) {
        // Presentation bootstrap is best-effort. The local browser/device
        // defaults remain active until a canonical profile can be loaded.
        console.error('[settings] Failed to bootstrap canonical presentation preferences', error);
      } finally {
        loadingPromise = null;
        if (pendingReload) {
          pendingReload = false;
          void loadUserPreferences();
        }
      }
    })();

    return loadingPromise;
  }

  // Sync/import writes to user_preference_records rehydrate the canonical
  // profile in place; without this the running app keeps stale preferences
  // until restart.
  const onTablesChanged = (event: Event) => {
    if (isPreferenceTablesChanged(event)) void loadUserPreferences();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('db:tables-changed', onTablesChanged);
  }

  scheduleLoadUserPreferences();

  return {
    loadUserPreferences,
  };
}
