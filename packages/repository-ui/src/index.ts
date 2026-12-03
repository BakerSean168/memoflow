/**
 * Repository UI Module - Public Exports
 *
 * Live surfaces: Local Vault (Desktop) and GitHub knowledge projections (Web).
 * Legacy database Repository/Resource editing is intentionally absent.
 *
 * @module repository-ui
 */

// Composables
export * from './composables';

// Routes
export { repositoryRoutes } from './router';

// Views
export { default as RepositoryEntryView } from './views/RepositoryEntryView.vue';
export { default as LocalVaultWorkspaceView } from './views/LocalVaultWorkspaceView.vue';
export { default as KnowledgeSourceConnections } from './components/KnowledgeSourceConnections.vue';

// Host
export {
  repositoryUiHost,
  bindRepositoryUiHost,
  type RepositoryUiHost,
  type PanelSurfaceStatus,
  type PanelWidthTier,
  type PanelWidthContext,
} from './repository-ui-host';

export { default as KnowledgeSettingsSection } from './components/KnowledgeSettingsSection.vue';
export { default as VaultWorkspaceChanges } from './components/VaultWorkspaceChanges.vue';
