import type { DesktopStorageRoots } from './desktop-storage-roots';
/**
 * Path resolver types for the multi-account desktop architecture.
 *
 * SharedPathResolver — device-level shared state paths
 * ProfilePathResolver — per-account profile paths
 */

export interface SharedPathResolver {
  readonly roots: DesktopStorageRoots;
  readonly sharedDir: string;
  readonly authDir: string;
  readonly configDir: string;
  readonly uiDir: string;
  readonly profilesRegistryDir: string;
  readonly deviceIdPath: string;
  readonly runtimeConfigPath: string;
  readonly profileAccessWindowStatePath: string;
  readonly registryPath: string;
  readonly cacheDir: string;
  readonly snapshotStagingDir: string;
  readonly tempDir: string;
  readonly logsDir: string;
}

export interface ProfilePathResolver {
  readonly profileId: string;
  readonly profileDir: string;
  readonly authDir: string;
  readonly tokensPath: string;
  readonly dbDir: string;
  readonly dbPath: string;
  readonly snapshotMetaPath: string;
  readonly storageDir: string;
  readonly repositoryStorageDir: string;
  readonly knowledgeNotesDir: string;
  readonly attachmentsDir: string;
  /** Fixed local avatar slot inside the Profile's storage directory. */
  readonly avatarPath: string;
  readonly localVaultBindingPath: string;
  readonly localVaultWriteLedgerPath: string;
  readonly localVaultNoteCollectionSettingsPath: string;
  readonly knowledgeRepositoryAutoSyncStatePath: string;
  /** Profile-private plugin data root; one directory per installed plugin. */
  readonly pluginDataRoot: string;
  /** Device-level cache of verified plugin code, shared across Profiles. */
  readonly pluginCodeRoot: string;
  readonly uiDir: string;
  readonly mainWindowStatePath: string;
}
