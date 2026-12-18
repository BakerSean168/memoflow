/**
 * Settings Section contributions of the Settings hub (Issue #1677, PR-6).
 *
 * These are the sections the Settings surface owns itself. Each one is described
 * as a {@link SettingsSectionDescriptor} and contributed through the Settings
 * Section registry that the `app-vue` composition root assembles and binds onto
 * `SettingUiHost`. The hub renders whatever the registry lists, in `order`, so a
 * new section is added here or in another `*-ui` owner and registered once — the
 * `UserSettingsView` template no longer names individual sections.
 *
 * This module is the package's dedicated `./sections` entry point on purpose:
 * the composition root imports it instead of the package barrel, so binding the
 * Settings host never pulls `UserSettingsView` (or the whole component barrel)
 * into the host module graph. The barrel stays the public face of the package
 * for consumers that render the Settings view itself.
 *
 * The section bodies stay lazy (`defineAsyncComponent`) so the initial chat /
 * shell bundle does not pull the whole Settings surface; only the appearance
 * section is eager because it is the default landing view.
 */
import { defineAsyncComponent, defineComponent, h, type Component } from 'vue';
import {
  AppWindow,
  Bell,
  Bot,
  Database,
  Download,
  History,
  Keyboard,
  KeyRound,
  Laptop,
  Palette,
  Plug,
  Power,
  Puzzle,
  ShieldCheck,
  User,
  Wrench,
} from '@lucide/vue';
import type { SettingsSectionDescriptor } from '@memoflow/ui-host-contracts';
import UserPreferenceSettingsSection from './components/UserPreferenceSettingsSection.vue';

/**
 * Read-only web fallback for the Knowledge section.
 *
 * The editable Knowledge view is owned by `@memoflow/repository-ui`; on Web the
 * section still exists, but it only points at the Desktop-only surface. The
 * composition root pairs this fallback with the editable view through the
 * descriptor's desktop component, so the section keeps one entry in the
 * navigation on every platform.
 */
export { default as KnowledgeDesktopOnlySection } from './components/KnowledgeDesktopOnlySection.vue';

/**
 * Keep a section body lazy while giving it a stable component `name`.
 *
 * `defineAsyncComponent` on its own resolves to an anonymous `AsyncComponentWrapper`,
 * so a dynamic `<component :is>` would lose the SFC name that tests, devtools and
 * the `settings-tab-*` stub contract rely on. The forwarder keeps the async chunk
 * boundary and restores the name; props, emits and slots pass straight through.
 */
function lazySection(name: string, loader: () => Promise<{ default: Component }>): Component {
  const asyncComponent = defineAsyncComponent(loader);
  return defineComponent({
    name,
    inheritAttrs: false,
    setup(_, { attrs, slots }) {
      return () => h(asyncComponent, attrs, slots);
    },
  });
}

const KeyboardSettings = lazySection(
  'KeyboardSettings',
  () => import('./components/KeyboardSettings.vue'),
);
const AISettings = lazySection('AISettings', () => import('./components/AISettings.vue'));
const ToolsSettingsSection = lazySection(
  'ToolsSettingsSection',
  () => import('./components/tools/ToolsSettingsSection.vue'),
);
const ExternalMcpClients = lazySection(
  'ExternalMcpClients',
  () => import('./components/ExternalMcpClients.vue'),
);
const AIPermissionSettings = lazySection(
  'AIPermissionSettings',
  () => import('./components/AIPermissionSettings.vue'),
);
const AIActivitySettings = lazySection(
  'AIActivitySettings',
  () => import('./components/AIActivitySettings.vue'),
);
const NotificationSettings = lazySection(
  'NotificationSettings',
  () => import('./components/NotificationSettings.vue'),
);
const AccountSettingsSection = lazySection(
  'AccountSettingsSection',
  () => import('./components/AccountSettingsSection.vue'),
);
const DataSettingsSection = lazySection(
  'DataSettingsSection',
  () => import('./components/DataSettingsSection.vue'),
);
const DesktopStartupSettingsSection = lazySection(
  'DesktopStartupSettingsSection',
  () => import('./components/DesktopStartupSettingsSection.vue'),
);
const DesktopUpdateSettingsSection = lazySection(
  'DesktopUpdateSettingsSection',
  () => import('./components/DesktopUpdateSettingsSection.vue'),
);
const PluginSettingsSection = lazySection(
  'PluginSettingsSection',
  () => import('./components/PluginSettingsSection.vue'),
);

/**
 * The sections owned by the Settings hub, in their stable navigation order.
 *
 * `knowledge` is intentionally absent: the editable Knowledge section is owned
 * by `@memoflow/repository-ui` and is registered by the composition root, which
 * also supplies the read-only web fallback.
 */
export function createSettingHubSections(): readonly SettingsSectionDescriptor[] {
  return [
    {
      id: 'appearance',
      labelKey: 'setting.groups.appearance',
      order: 10,
      group: 'general',
      groupLabelKey: 'setting.categories.general',
      icon: Palette,
      component: UserPreferenceSettingsSection,
    },
    {
      id: 'shortcuts',
      labelKey: 'setting.groups.shortcuts',
      order: 20,
      group: 'general',
      groupLabelKey: 'setting.categories.general',
      icon: Keyboard,
      component: KeyboardSettings,
    },
    {
      id: 'notifications',
      labelKey: 'setting.groups.notifications',
      order: 30,
      group: 'general',
      groupLabelKey: 'setting.categories.general',
      icon: Bell,
      component: NotificationSettings,
    },
    {
      id: 'ai',
      labelKey: 'setting.groups.aiProviders',
      order: 40,
      group: 'agents',
      groupLabelKey: 'setting.categories.agents',
      icon: Bot,
      wide: true,
      component: AISettings,
    },
    {
      id: 'ai-tools',
      labelKey: 'setting.groups.aiTools',
      order: 50,
      group: 'agents',
      groupLabelKey: 'setting.categories.agents',
      icon: Wrench,
      wide: true,
      component: ToolsSettingsSection,
    },
    {
      id: 'ai-mcp',
      labelKey: 'setting.groups.aiMcp',
      order: 60,
      group: 'agents',
      groupLabelKey: 'setting.categories.agents',
      icon: Plug,
      wide: true,
      component: ExternalMcpClients,
      isAvailable: (availability) => Boolean(availability.aiLocalAgent),
    },
    {
      id: 'ai-permissions',
      labelKey: 'setting.groups.aiPermissions',
      order: 70,
      group: 'agents',
      groupLabelKey: 'setting.categories.agents',
      icon: ShieldCheck,
      wide: true,
      component: AIPermissionSettings,
      isAvailable: (availability) => Boolean(availability.aiLocalAgent),
    },
    {
      id: 'ai-activity',
      labelKey: 'setting.groups.aiActivity',
      order: 80,
      group: 'agents',
      groupLabelKey: 'setting.categories.agents',
      icon: History,
      wide: true,
      component: AIActivitySettings,
      isAvailable: (availability) => Boolean(availability.aiLocalAgent),
    },
    {
      id: 'account',
      labelKey: 'setting.groups.accountProfile',
      order: 90,
      group: 'account',
      groupLabelKey: 'setting.categories.account',
      icon: User,
      component: AccountSettingsSection,
    },
    {
      id: 'account-devices',
      labelKey: 'setting.groups.accountDevices',
      order: 100,
      group: 'account',
      groupLabelKey: 'setting.categories.account',
      icon: Laptop,
      component: AccountSettingsSection,
    },
    {
      id: 'account-applications',
      labelKey: 'setting.groups.accountApplications',
      order: 110,
      group: 'account',
      groupLabelKey: 'setting.categories.account',
      icon: AppWindow,
      component: AccountSettingsSection,
      isAvailable: (availability) => Boolean(availability.externalAgents),
    },
    {
      id: 'account-tokens',
      labelKey: 'setting.groups.accountTokens',
      order: 120,
      group: 'account',
      groupLabelKey: 'setting.categories.account',
      icon: KeyRound,
      component: AccountSettingsSection,
      isAvailable: (availability) => Boolean(availability.externalAgents),
    },
    {
      id: 'data',
      labelKey: 'setting.groups.data',
      order: 140,
      group: 'workspace',
      groupLabelKey: 'setting.categories.workspace',
      icon: Database,
      component: DataSettingsSection,
    },
    {
      id: 'plugins',
      labelKey: 'setting.groups.plugins',
      order: 150,
      group: 'desktop',
      groupLabelKey: 'setting.categories.desktop',
      icon: Puzzle,
      component: PluginSettingsSection,
      isAvailable: (availability) => availability.desktopStartup,
    },
    {
      id: 'startup',
      labelKey: 'setting.groups.startup',
      order: 160,
      group: 'desktop',
      groupLabelKey: 'setting.categories.desktop',
      icon: Power,
      component: DesktopStartupSettingsSection,
      isAvailable: (availability) => availability.desktopStartup,
    },
    {
      id: 'updates',
      labelKey: 'setting.groups.updates',
      order: 170,
      group: 'desktop',
      groupLabelKey: 'setting.categories.desktop',
      icon: Download,
      component: DesktopUpdateSettingsSection,
      isAvailable: (availability) => availability.desktopUpdate,
    },
  ];
}
