import { ACCOUNT_UI_HOST_KEY, type AccountUiHost } from '@memoflow/account-ui/host';
// Re-export the injection key so downstream test seams (e.g. setting-ui) can
// provide the Account host through this composition-root module instead of
// importing the account-ui package directly across a tier:ui boundary.
export { ACCOUNT_UI_HOST_KEY };
import type { App } from 'vue';
import SettingsDangerZone from '../components/shared/settings/SettingsDangerZone.vue';
import SettingsSection from '../components/shared/settings/SettingsSection.vue';
import ProductDialogShell from '../shared/components/ProductDialogShell.vue';
import ProductAutoTextarea from '../shared/components/ProductAutoTextarea.vue';
import ProductInlineValidation from '../shared/components/ProductInlineValidation.vue';
import { useTransientFeedback } from '../shared/composables/useTransientFeedback';
import {
  ACCOUNT_AVATAR_STORE_KEY,
  ACCOUNT_SERVICE_KEY,
  AUTH_SERVICE_KEY,
  CLOUD_AVATAR_SYNC_STORE_KEY,
  DESKTOP_ACCESS_SNAPSHOT_KEY,
  DESKTOP_BRIDGE_KEY,
  EXTERNAL_AGENT_SERVICE_KEY,
  LOGOUT_HANDLER_KEY,
  PROFILE_EDITOR_INTENT_KEY,
} from './keys';
import { installPlatformRendererHost } from './platform-ui-host';

/** Build the Account renderer host from the composition-root capabilities. */
export function createAccountUiHost(): AccountUiHost {
  return {
    ...installPlatformRendererHost(),
    ACCOUNT_SERVICE_KEY,
    AUTH_SERVICE_KEY,
    EXTERNAL_AGENT_SERVICE_KEY,
    DESKTOP_ACCESS_SNAPSHOT_KEY,
    DESKTOP_BRIDGE_KEY,
    ACCOUNT_AVATAR_STORE_KEY,
    CLOUD_AVATAR_SYNC_STORE_KEY,
    PROFILE_EDITOR_INTENT_KEY,
    LOGOUT_HANDLER_KEY,
    useTransientFeedback,
    components: {
      ProductDialogShell,
      ProductAutoTextarea,
      ProductInlineValidation,
      SettingsDangerZone,
      SettingsSection,
    },
  };
}

/**
 * Provide the Account host into the renderer's Vue provide/inject tree (#1677
 * 决策 2). Returns the created host so callers/tests can provide the same
 * instance without re-installing a module-level singleton.
 */
export function installAccountUiHost(app: App): AccountUiHost {
  const host = createAccountUiHost();
  app.provide(ACCOUNT_UI_HOST_KEY, host);
  return host;
}
