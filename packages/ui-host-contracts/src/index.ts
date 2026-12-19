/**
 * @memoflow/ui-host-contracts — platform renderer host protocol.
 *
 * Type-only package: consumers import the platform contract; the renderer
 * composition root supplies the implementations.
 *
 * @module ui-host-contracts
 */
export {
  bindPlatformRendererHost,
  getPlatformRendererHost,
  platformRendererHost,
  type PanelSurfaceStatus,
  type PanelWidthContext,
  type PanelWidthTier,
  type PlatformLabelCatalog,
  type PlatformLabelOption,
  type PlatformRendererHost,
  type PlatformServerStateDispatcher,
  type PlatformServerStateInvalidatedEvent,
  type PlatformServerStateInvalidationIntent,
  type PlatformServerStateRuntime,
} from './platform-renderer-host';
export {
  createSettingsSectionRegistry,
  SETTINGS_SECTION_NAVIGATION_KEY,
  type SettingsSectionAvailability,
  type SettingsSectionDescriptor,
  type SettingsSectionId,
  type SettingsSectionNavigation,
  type SettingsSectionRegistry,
} from './settings-section-registry';
