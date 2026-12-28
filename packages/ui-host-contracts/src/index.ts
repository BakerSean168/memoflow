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
export {
  requestExternalUrlOpen,
  requestWebPanelOpen,
  WEB_PANEL_EXTERNAL_EVENT,
  WEB_PANEL_OPEN_EVENT,
  type WebPanelOpenDetail,
  type WebPanelSource,
} from './web-panel-host';
