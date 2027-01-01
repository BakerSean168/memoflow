/**
 * Settings Section support for the renderer composition root (Issue #1677, PR-6).
 *
 * Every Settings section is now contributed by the surface that owns it and
 * registered once in the `app-vue` composition root; the hub renders whatever
 * the registry lists, in `order`. This module no longer owns a section of its
 * own — it keeps the pieces the composition root still needs from this
 * package: the lazy section forwarder and the read-only web fallback for the
 * Knowledge section.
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

export { createRegionalFormatPreview } from './composables/regionalFormatPreview';
export { useUserPreferences } from './composables/useUserPreferences';
export { usePreferencePortability } from './composables/usePreferencePortability';
export {
  dispatchPreferenceTablesChanged,
  isPreferenceTablesChanged,
} from './composables/preferenceChangeEvent';
export { applyAccent, applyThemeMode } from './composables/useThemeSync';
export { usePresentationPreferenceStore } from './stores/presentation-preference-store';
export {
  createSettingsSectionResetRegistry,
  SETTINGS_SECTION_RESET_KEY,
  useSettingsSectionReset,
} from './composables/useSettingsSectionReset';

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
// Apps & Permissions pages (#1993) are published on the same subpath so the
// composition root can bind them lazily without pulling the barrel above.
export { default as AccessPermissionsSection } from './components/AccessPermissionsSection.vue';
export { default as AccessConnectedAppsSection } from './components/AccessConnectedAppsSection.vue';
export { default as AccessMcpServiceSection } from './components/AccessMcpServiceSection.vue';
export { default as AccessActivitySection } from './components/AccessActivitySection.vue';

/**
 * Keep a section body lazy while giving it a stable component `name`.
 *
 * `defineAsyncComponent` on its own resolves to an anonymous `AsyncComponentWrapper`,
 * so a dynamic `<component :is>` would lose the SFC name that tests, devtools and
 * the `settings-tab-*` stub contract rely on. The forwarder keeps the async chunk
 * boundary and restores the name; props, emits and slots pass straight through.
 */
export function lazySection(
  name: string,
  loader: () => Promise<{ default: Component }>,
): Component {
  const asyncComponent = defineAsyncComponent(loader);
  return defineComponent({
    name,
    inheritAttrs: false,
    setup(_, { attrs, slots }) {
      return () => h(asyncComponent, attrs, slots);
    },
  });
}
