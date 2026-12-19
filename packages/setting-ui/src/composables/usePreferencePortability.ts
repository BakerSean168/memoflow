/** V3-only preference import/export composable. */
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { unwrapOrThrowError } from '@memoflow/transport-contracts/result';
import type { ExportSettingsRes, ImportSettingsRes } from '@memoflow/setting-contracts';
import { useSettingUiHost } from '../setting-ui-host';
import { dispatchPreferenceTablesChanged } from './preferenceChangeEvent';

export function usePreferencePortability() {
  // The host is resolved inside the composable so it binds to the caller's
  // component scope instead of a module-level singleton (#1677 决策 2).
  const settingHost = useSettingUiHost();
  const { t } = useI18n();
  const service = settingHost.useStrictInject(settingHost.SETTING_SERVICE_KEY, 'SettingService');
  const error = ref<string | null>(null);
  const handleError = settingHost.createComposableHandleError({
    t,
    setError: (message) => {
      error.value = message;
    },
  });

  async function exportSettings(): Promise<ExportSettingsRes | null> {
    error.value = null;
    try {
      return unwrapOrThrowError<ExportSettingsRes>(await service.exportSettings());
    } catch (cause) {
      handleError(cause, 'setting.errors.exportFailed');
      return null;
    }
  }

  async function importSettings(data: unknown): Promise<ImportSettingsRes | null> {
    error.value = null;
    try {
      const content = JSON.stringify(settingHost.sanitizeForIpc(data));
      if (typeof content !== 'string') {
        throw new TypeError('Preference import payload is not serializable JSON');
      }
      const receipt = unwrapOrThrowError<ImportSettingsRes>(await service.importSettings(content));
      dispatchPreferenceTablesChanged();
      return receipt;
    } catch (cause) {
      handleError(cause, 'setting.errors.importFailed');
      return null;
    }
  }

  return { error, exportSettings, importSettings };
}
