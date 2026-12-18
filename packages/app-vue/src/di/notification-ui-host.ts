import { NOTIFICATION_UI_HOST_KEY, type NotificationUiHost } from '@memoflow/notification-ui/host';
import type { App } from 'vue';
import ActionableWrapper from '../components/shared/ActionableWrapper.vue';
import { menuLabel } from '../components/shared/menu-labels';
import ModuleHeader from '../components/shared/ModuleHeader.vue';
import CapsulePreviewFooter from '../shared/components/CapsulePreviewFooter.vue';
import CapsulePreviewHeader from '../shared/components/CapsulePreviewHeader.vue';
import CapsulePreviewShell from '../shared/components/CapsulePreviewShell.vue';
import CapsulePreviewState from '../shared/components/CapsulePreviewState.vue';
import ProductSurfaceState from '../shared/components/ProductSurfaceState.vue';
import ResponsiveSegmentedFilter from '../shared/components/ResponsiveSegmentedFilter.vue';
import SettingsPropertyRow from '../components/shared/settings/SettingsPropertyRow.vue';
import SettingsSection from '../components/shared/settings/SettingsSection.vue';
import SettingsStatusBlock from '../components/shared/settings/SettingsStatusBlock.vue';
import { semanticElevationClass } from '../shared/constants/semantic-elevation';
import {
  semanticToneBorderClass,
  semanticToneSurfaceClass,
} from '../shared/constants/semantic-tone';
import { formatProductRelative } from '../shared/utils/product-time';
import { useServerStateRuntime } from '../platform/server-state';
import {
  canonicalizeNotificationListQuery,
  notificationQueryKeys,
} from '../platform/server-state/query-keys';
import { NOTIFICATION_STALE_TIME_MS } from '../platform/server-state/query-policy';
import { resultQueryFn } from '../platform/server-state/result-query';
import { NOTIFICATION_SERVICE_KEY } from './keys';
import { installPlatformRendererHost } from './platform-ui-host';

/** Build the Notification renderer host from the composition-root capabilities. */
export function createNotificationUiHost(): NotificationUiHost {
  return {
    ...installPlatformRendererHost(),
    NOTIFICATION_SERVICE_KEY,
    components: {
      ActionableWrapper,
      CapsulePreviewFooter,
      CapsulePreviewHeader,
      CapsulePreviewShell,
      CapsulePreviewState,
      ModuleHeader,
      ProductSurfaceState,
      ResponsiveSegmentedFilter,
      SettingsPropertyRow,
      SettingsSection,
      SettingsStatusBlock,
    },
    menuLabel,
    useServerStateRuntime,
    notificationQueryKeys,
    canonicalizeNotificationListQuery,
    NOTIFICATION_STALE_TIME_MS,
    resultQueryFn,
    semanticToneSurfaceClass,
    semanticToneBorderClass,
    semanticElevationClass,
    formatProductRelative,
  };
}

/**
 * Provide the Notification host into the renderer's Vue provide/inject tree (#1677
 * 决策 2). Returns the created host so callers/tests can provide the same
 * instance without re-installing a module-level singleton.
 */
export function installNotificationUiHost(app: App): NotificationUiHost {
  const host = createNotificationUiHost();
  app.provide(NOTIFICATION_UI_HOST_KEY, host);
  return host;
}
