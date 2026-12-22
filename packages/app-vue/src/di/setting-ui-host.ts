import { defineComponent, h } from 'vue';
import T3Surface from '../layouts/shell/T3Surface.vue';
import {
  AppWindow,
  Bell,
  Bot,
  BookOpen,
  Database,
  Download,
  Keyboard,
  KeyRound,
  Laptop,
  Palette,
  Power,
  Puzzle,
  Smartphone,
  User,
  Wrench,
} from '@lucide/vue';
import { KnowledgeSettingsSection } from '@memoflow/repository-ui';
/**
 * Setting UI host binding (renderer composition root, Issue #630 §4.9).
 *
 * `@memoflow/setting-ui` owns the Settings surfaces but must not import
 * `@memoflow/app-vue`, the AI / account / repository scopes or
 * `@memoflow/notification-ui`. DI keys, server-state, product time, i18n/theme
 * sync, platform bridges and the cross-domain facades stay
 * owned here; this module is the single place where they are handed over.
 */
import type { App } from 'vue';
import { SETTING_UI_HOST_KEY, type SettingUiHost } from '@memoflow/setting-ui/host';

// Re-export the injection key so downstream test seams (e.g. setting-ui,
// ai-ui) can provide the Settings host through this composition-root module
// instead of importing the setting-ui package directly across a tier:ui
// boundary.
export { SETTING_UI_HOST_KEY };
// The Settings Section catalog is imported through its own subpath on purpose:
// the package barrel re-exports `UserSettingsView`, and pulling it into the host
// module graph would bind the Settings view (and its confirmation dialog) before
// a host consumer can install its own seams.
import { lazySection, KnowledgeDesktopOnlySection } from '@memoflow/setting-ui/sections';
import {
  createSettingsSectionRegistry,
  type SettingsSectionDescriptor,
} from '@memoflow/ui-host-contracts';
import { NotificationSettings } from '@memoflow/notification-ui';
import {
  AccountApplicationsSettingsSection,
  AccountDevicesSettingsSection,
  AccountProfileSettingsSection,
  AccountTokensSettingsSection,
} from '@memoflow/account-ui';
import {
  SettingsDangerZone,
  SettingsDialogShell,
  SettingsObjectCard,
  SettingsPropertyRow,
  SettingsSection,
  SettingsStatusBlock,
} from '../components/shared/settings';
import AgentDriverIcon from '@memoflow/ai-ui/components/AgentDriverIcon.vue';
import {
  getAIErrorMessage,
  getNativeAgentExecutionFailureMessage,
} from '@memoflow/ai-ui/composables/error';
import { useAI } from '@memoflow/ai-ui/composables/useAI';
import ProviderInstanceIcon from '@memoflow/ai-ui/components/ProviderInstanceIcon.vue';
import ProviderModelsSection from '@memoflow/ai-ui/components/ProviderModelsSection.vue';
import { sortAgentInstances } from '@memoflow/ai-ui/agent-instance-order';
import ProductSurfaceHeader from '../shared/components/ProductSurfaceHeader.vue';
import { useAppShellStore } from '../layouts/shell/useAppShellStore';
import { returnFromSettingsScene } from '../layouts/shell/useShellRouterSync';
import { readDesktopAccessSnapshot } from '../shared/utils/desktop-profile-access';
import { getDesktopAuthApi } from '../shared/utils/desktop-auth-recovery';
import UserPreferenceSettingsSection from '../shared/components/UserPreferenceSettingsSection.vue';
import { setProductTimePreferences } from '../shared/utils/product-time';
import { setI18nLocale } from '../plugins/i18n';
import {
  AI_AGENT_REGISTRY_KEY,
  AI_LOCAL_AGENT_KEY,
  DESKTOP_ACCESS_SNAPSHOT_KEY,
  DESKTOP_BRIDGE_KEY,
  DESKTOP_UPDATE_SERVICE_KEY,
  DESKTOP_STARTUP_SERVICE_KEY,
  EXTERNAL_AGENT_SERVICE_KEY,
  SETTING_SERVICE_KEY,
} from './keys';
import { installPlatformRendererHost } from './platform-ui-host';

function nativeSettings(surface: 'providers' | 'tools') {
  return defineComponent({ inheritAttrs: false, setup: () => () => h(T3Surface, { surface }) });
}
const DataSettingsSection = lazySection(
  'DataSettingsSection',
  () => import('../shared/components/DataSettingsSection.vue'),
);
const DesktopStartupSettingsSection = lazySection(
  'DesktopStartupSettingsSection',
  () => import('../shared/components/DesktopStartupSettingsSection.vue'),
);
const DesktopUpdateSettingsSection = lazySection(
  'DesktopUpdateSettingsSection',
  () => import('../shared/components/DesktopUpdateSettingsSection.vue'),
);
const KeyboardSettings = lazySection(
  'KeyboardSettings',
  () => import('../shared/components/KeyboardSettings.vue'),
);
const PluginSettingsSection = lazySection(
  'PluginSettingsSection',
  () => import('../shared/components/PluginSettingsSection.vue'),
);
const MobilePairingSettingsSection = lazySection(
  'MobilePairingSettingsSection',
  () => import('../shared/components/MobilePairingSettingsSection.vue'),
);

/** Build the Settings renderer host from the composition-root capabilities. */
export function createSettingUiHost(useT3 = false): SettingUiHost {
  // Assemble the Settings Section registry once per install: the renderer owns
  // the host-native sections, and each business domain contributes its own
  // (Knowledge here). The view renders whatever this registry lists, so no
  // section is mirrored through SettingUiHost (#1677 PR-6).
  const settingsSections = createSettingsSectionRegistry();
  settingsSections.registerAll([
    {
      id: 'appearance',
      labelKey: 'setting.groups.appearance',
      order: 10,
      group: 'general',
      groupLabelKey: 'setting.categories.general',
      icon: Palette,
      component: UserPreferenceSettingsSection,
    } satisfies SettingsSectionDescriptor,
    {
      id: 'shortcuts',
      labelKey: 'setting.groups.shortcuts',
      order: 20,
      group: 'general',
      groupLabelKey: 'setting.categories.general',
      icon: Keyboard,
      component: KeyboardSettings,
    } satisfies SettingsSectionDescriptor,
    {
      id: 'notifications',
      labelKey: 'setting.groups.notifications',
      order: 30,
      group: 'general',
      groupLabelKey: 'setting.categories.general',
      icon: Bell,
      // The Notifications section is owned by `@memoflow/notification-ui`.
      component: NotificationSettings,
    } satisfies SettingsSectionDescriptor,
    ...(useT3
      ? ([
          {
            id: 'ai',
            labelKey: 'setting.groups.aiProviders',
            order: 40,
            group: 'agents',
            groupLabelKey: 'setting.categories.agents',
            icon: Bot,
            wide: true,
            component: nativeSettings('providers'),
          },
          {
            id: 'ai-tools',
            labelKey: 'setting.groups.aiTools',
            order: 50,
            group: 'agents',
            groupLabelKey: 'setting.categories.agents',
            icon: Wrench,
            wide: true,
            component: nativeSettings('tools'),
          },
        ] satisfies SettingsSectionDescriptor[])
      : []),
    {
      id: 'knowledge',
      labelKey: 'repository.hub.title',
      order: 130,
      group: 'workspace',
      groupLabelKey: 'setting.categories.workspace',
      icon: BookOpen,
      // The Knowledge section is owned by `@memoflow/repository-ui`: the editable
      // view needs the desktop capabilities, Web only gets the read-only page.
      component: KnowledgeDesktopOnlySection,
      desktopComponent: KnowledgeSettingsSection,
      desktopCapability: 'desktopStartup',
    } satisfies SettingsSectionDescriptor,
    {
      id: 'account',
      labelKey: 'setting.groups.accountProfile',
      order: 90,
      group: 'account',
      groupLabelKey: 'setting.categories.account',
      icon: User,
      // The Account group is owned by `@memoflow/account-ui`.
      component: AccountProfileSettingsSection,
    } satisfies SettingsSectionDescriptor,
    {
      id: 'account-devices',
      labelKey: 'setting.groups.accountDevices',
      order: 100,
      group: 'account',
      groupLabelKey: 'setting.categories.account',
      icon: Laptop,
      component: AccountDevicesSettingsSection,
    } satisfies SettingsSectionDescriptor,
    {
      id: 'account-applications',
      labelKey: 'setting.groups.accountApplications',
      order: 110,
      group: 'account',
      groupLabelKey: 'setting.categories.account',
      icon: AppWindow,
      component: AccountApplicationsSettingsSection,
      isAvailable: (availability) => Boolean(availability.externalAgents),
    } satisfies SettingsSectionDescriptor,
    {
      id: 'account-tokens',
      labelKey: 'setting.groups.accountTokens',
      order: 120,
      group: 'account',
      groupLabelKey: 'setting.categories.account',
      icon: KeyRound,
      component: AccountTokensSettingsSection,
      isAvailable: (availability) => Boolean(availability.externalAgents),
    } satisfies SettingsSectionDescriptor,
    {
      id: 'data',
      labelKey: 'setting.groups.data',
      order: 140,
      group: 'workspace',
      groupLabelKey: 'setting.categories.workspace',
      icon: Database,
      component: DataSettingsSection,
    } satisfies SettingsSectionDescriptor,
    {
      id: 'plugins',
      labelKey: 'setting.groups.plugins',
      order: 150,
      group: 'desktop',
      groupLabelKey: 'setting.categories.desktop',
      icon: Puzzle,
      component: PluginSettingsSection,
      isAvailable: (availability) => availability.desktopStartup,
    } satisfies SettingsSectionDescriptor,
    {
      id: 'startup',
      labelKey: 'setting.groups.startup',
      order: 160,
      group: 'desktop',
      groupLabelKey: 'setting.categories.desktop',
      icon: Power,
      component: DesktopStartupSettingsSection,
      isAvailable: (availability) => availability.desktopStartup,
    } satisfies SettingsSectionDescriptor,
    {
      id: 'mobile-pairing',
      labelKey: 'setting.groups.mobilePairing',
      order: 165,
      group: 'desktop',
      groupLabelKey: 'setting.categories.desktop',
      icon: Smartphone,
      component: MobilePairingSettingsSection,
      isAvailable: (availability) => availability.desktopStartup,
    } satisfies SettingsSectionDescriptor,
    {
      id: 'updates',
      labelKey: 'setting.groups.updates',
      order: 170,
      group: 'desktop',
      groupLabelKey: 'setting.categories.desktop',
      icon: Download,
      component: DesktopUpdateSettingsSection,
      isAvailable: (availability) => availability.desktopUpdate,
    } satisfies SettingsSectionDescriptor,
  ]);

  return {
    ...installPlatformRendererHost(),
    settingsSections,
    SETTING_SERVICE_KEY,
    DESKTOP_BRIDGE_KEY,
    DESKTOP_ACCESS_SNAPSHOT_KEY,

    DESKTOP_UPDATE_SERVICE_KEY,
    DESKTOP_STARTUP_SERVICE_KEY,
    AI_AGENT_REGISTRY_KEY,
    AI_LOCAL_AGENT_KEY,
    EXTERNAL_AGENT_SERVICE_KEY,
    readDesktopAccessSnapshot,
    getDesktopAuthApi,
    setProductTimePreferences,
    setI18nLocale,
    useAiFacade: useAI,
    getAIErrorMessage,
    getNativeAgentExecutionFailureMessage,
    sortAgentInstances,
    useAppShellStore,
    returnFromSettingsScene,
    components: {
      SettingsPropertyRow,
      SettingsSection,
      SettingsStatusBlock,
      SettingsDangerZone,
      SettingsDialogShell,
      SettingsObjectCard,
      ProductSurfaceHeader,
      AgentDriverIcon,
      ProviderInstanceIcon,
      ProviderModelsSection,
    },
  } satisfies SettingUiHost;
}

/**
 * Provide the Settings host into the renderer's Vue provide/inject tree (#1677
 * 决策 2). Returns the created host so callers/tests can provide the same
 * instance without re-installing a module-level singleton.
 */
export function installSettingUiHost(app: App, useT3 = false): SettingUiHost {
  const host = createSettingUiHost(useT3);
  app.provide(SETTING_UI_HOST_KEY, host);
  return host;
}
