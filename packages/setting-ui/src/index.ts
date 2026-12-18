/**
 * Setting Module - Public Exports
 *
 * @module modules/setting
 */

// Store
export { usePresentationPreferenceStore } from './stores/presentation-preference-store';
export type {
  PresentationPreferenceState,
  PresentationThemeMode,
} from './stores/presentation-preference-store';

// Composables
export {
  usePreferencePortability,
  usePresentationBootstrap,
  useLocaleSync,
  useThemeSync,
  applyThemeMode,
  applyAccent,
} from './composables';

// Routes
export { settingRoutes } from './router';
export { default as UserSettingsView } from './views/UserSettingsView.vue';

// Components
export * from './components';
// The Settings Section catalog is also published on its own `./sections`
// subpath so the renderer composition root can bind the registry without
// loading the barrel above (and with it `UserSettingsView`).
export { createSettingHubSections } from './sections';
export { useUserPreferences } from './composables/useUserPreferences';
