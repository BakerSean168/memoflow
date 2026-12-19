/**
 * useLocaleSync — Bridges the user setting store to vue-i18n.
 *
 * Call this once from App.vue (or any root-level component).
 * It watches the store's device-resolved locale and syncs it to:
 *   1. vue-i18n's `locale` ref
 *   2. `document.documentElement.lang` attribute
 *
 * The store's `locale` field may hold the follow-system marker; the resolved
 * value (`resolvedLocale`) is what i18n consumes.
 */

import { watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { usePresentationPreferenceStore } from '../stores/presentation-preference-store';
import { useSettingUiHost, type SettingLocale } from '../setting-ui-host';

const SUPPORTED: SettingLocale[] = ['zh-CN', 'en-US'];

function isSupportedLocale(v: unknown): v is SettingLocale {
  return typeof v === 'string' && SUPPORTED.includes(v as SettingLocale);
}

export function useLocaleSync() {
  // The host is resolved inside the composable so it binds to the caller's
  // component scope instead of a module-level singleton (#1677 决策 2).
  const settingHost = useSettingUiHost();
  const { locale } = useI18n({ useScope: 'global' });
  const store = usePresentationPreferenceStore();

  // Immediate sync + reactive watch
  const syncLocale = async () => {
    const lang = store.resolvedLocale;
    if (isSupportedLocale(lang)) {
      if (lang !== locale.value) {
        await settingHost.setI18nLocale(lang);
      }

      document.documentElement.lang = lang;
    }
  };

  const runSyncLocale = () => {
    void syncLocale().catch((error) => {
      console.error('[i18n] Failed to sync locale', error);
    });
  };

  // Run once on mount
  runSyncLocale();

  // Watch for subsequent store changes
  watch(() => store.resolvedLocale, runSyncLocale);

  return { locale };
}
