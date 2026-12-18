/**
 * Setting UI host facade (Issue #630 §4.9).
 *
 * `@memoflow/setting-ui` owns the Settings surfaces but must not import
 * `@memoflow/app-vue`, the AI/account/repository feature scopes or
 * `@memoflow/notification-ui`. Every capability that belongs to those owners is
 * declared here as a structural port and bound once by the renderer
 * composition root (`packages/app-vue/src/di/setting-ui-host.ts`).
 *
 * The interfaces describe exactly the members the surfaces consume; the host
 * keeps DI, server-state, i18n/theme synchronisation, keyboard runtime,
 * platform bridges and cross-domain facades.
 */
import { defineAsyncComponent, type Component, type InjectionKey, type Ref } from 'vue';
import type {
  PermissionCommand,
  PermissionSnapshot,
  AgentConversationSelection,
  AgentInstance,
  AgentRegistryCommand,
  AgentRegistrySnapshot,
  AIProviderCatalogEntryDTO,
  AIProviderConfigClientDTO,
  AIProviderModelCatalogSnapshot,
  CommitAIProviderOnboardingReq,
  CommitAIProviderReplacementReq,
  TestAIProviderReq,
  TestAIProviderRes,
  UpdateAIProviderConfigReq,
  UpdateAIProviderConfigRes,
  AIChatPermissionMode,
  AcpCatalogSnapshot,
  LocalAgentAuthState,
  LocalAgentConnection,
  LocalAgentDriver,
  LocalAgentStatus,
  LocalMcpClient,
  LocalMcpClientCreate,
  LocalMcpClientCredential,
  LocalMcpEndpoint,
  LocalGatewayAuditRecord,
  WslDiscoveryResult,
  ProbeAIProviderConnectionReq,
  ProbeAIProviderConnectionRes,
  ProbeAIProviderReplacementReq,
  TestAIProviderOnboardingModelReq,
  TestAIProviderOnboardingModelRes,
  AgentToolsSettingsSnapshot,
  AgentToolsSettingsPatch,
  AgentMcpServers,
  AgentToolsList,
  McpGatewayServers,
  McpServerIcons,
  McpGatewaySignInStartResult,
  ThreadToolOverrides,
} from '@memoflow/ai-contracts';
import type {
  DesktopAccessSnapshot,
  DesktopStartupPatch,
  DesktopStartupSnapshot,
  DesktopStartupUpdate,
  DesktopUpdateDiagnosticsDTO,
  DesktopUpdateSnapshotDTO,
} from '@memoflow/desktop-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import type {
  CompleteKnowledgeRepositoryInstallationReq,
  CompleteKnowledgeRepositoryInstallationRes,
  CreateKnowledgeRepositoryConnectionReq,
  DisconnectKnowledgeRepositoryConnectionRes,
  ExecuteKnowledgeRepositoryReconciliationReq,
  ExecuteKnowledgeRepositoryReconciliationRes,
  KnowledgeRemoteBindingClientDTO,
  KnowledgeRepositoryInstallationIntentStatusResponse,
  KnowledgeRepositoryReconciliationPreview,
  ListKnowledgeRepositoryConnectionsRes,
  LocalVaultBindingSnapshotDTO,
  OpenLocalVaultInObsidianReq,
  SelectLocalVaultReq,
  StartKnowledgeRepositoryInstallationReq,
  StartKnowledgeRepositoryInstallationRes,
  SyncKnowledgeRepositoryReq,
  SyncKnowledgeRepositoryRes,
} from '@memoflow/repository-contracts';
import type { DeviceKeymap, KeyboardCommandId } from '@memoflow/desktop-contracts';
import type { SettingClientPort } from '@memoflow/setting-client';
import type { PlatformRendererHost } from '@memoflow/ui-host-contracts';

/** Renderer locales owned by the host i18n platform. */
export type SettingLocale = 'zh-CN' | 'en-US';

/** Stored locale preference: a fixed locale or the follow-system marker. */
export type SettingLocalePreference = SettingLocale | 'system';

/** Shortcut scopes shared with the host keyboard runtime. */
export type SettingShortcutScope = 'app' | 'workspace' | 'preview' | 'list';

/** Host keyboard command projection (see `app-vue/src/shared/keyboard/commands.ts`). */
export interface SettingKeyboardCommand {
  id: KeyboardCommandId;
  title: string;
  scope: SettingShortcutScope;
  keys: readonly string[];
  repeat?: boolean;
  editable?: boolean;
}

/** Platform facts the keymap formatter needs. */
export interface SettingKeyboardHost {
  platform: 'mac' | 'windows' | 'linux';
  desktop: boolean;
}

/** Chord collision reported by the host keymap validator. */
export interface SettingKeymapConflict {
  chord: string;
  commands: string[];
}

/** Validation result of the host keymap validator. */
export interface SettingKeymapValidation {
  keymap: DeviceKeymap;
  conflicts: SettingKeymapConflict[];
}

/** Host shortcut engine surface consumed by the settings form. */
export interface SettingKeyboardEngine {
  host: SettingKeyboardHost;
  definitions: readonly SettingKeyboardCommand[];
  bindings(id: KeyboardCommandId): readonly string[];
}

/** Host keyboard runtime singleton. */
export interface SettingKeyboardRuntime {
  commands: Ref<SettingKeyboardCommand[]>;
  keymap: Ref<DeviceKeymap>;
  engine: SettingKeyboardEngine;
  recorder: Ref<((event: KeyboardEvent) => void) | null>;
  storageError: Ref<string | null>;
  applyKeymap(input: unknown): void;
}

/** Native (non-BYOA) agent transport consumed by the AI settings surfaces. */
export interface SettingLocalAgentPort {
  readAcpCatalog?(): Promise<AcpCatalogSnapshot>;
  permissions(command: PermissionCommand): Promise<PermissionSnapshot>;
  listConnections(): Promise<LocalAgentConnection[]>;
  probeConnection(id: string): Promise<LocalAgentStatus>;
  cachedCatalogConnection(id: string): Promise<LocalAgentStatus | null>;
  probeDefaultDriver(driver: LocalAgentDriver): Promise<LocalAgentStatus>;
  discoverWsl?(driver: 'codex' | 'dsh', distribution?: string): Promise<WslDiscoveryResult>;
  startLogin(connectionId: string): Promise<LocalAgentAuthState>;
  loginStatus(connectionId: string): Promise<LocalAgentAuthState>;
  cancelLogin(connectionId: string, flowId: string): Promise<LocalAgentAuthState>;
  completeLogin(
    connectionId: string,
    flowId: string,
    callbackUrl: string,
  ): Promise<LocalAgentAuthState>;
  signOut(connectionId: string): Promise<LocalAgentAuthState>;
  listMcpClients(): Promise<LocalMcpClient[]>;
  createMcpClient(client: LocalMcpClientCreate): Promise<LocalMcpClientCredential>;
  revokeMcpClient(id: string): Promise<LocalMcpClient>;
  getMcpEndpoint(): Promise<LocalMcpEndpoint | null>;
  listGatewayAudit?(limit?: number): Promise<LocalGatewayAuditRecord[]>;
}

/** Agent instance registry transport consumed by the AI settings surfaces. */
export interface SettingAgentRegistryPort {
  list(): Promise<AgentRegistrySnapshot>;
  execute(
    command: Exclude<AgentRegistryCommand, { action: 'list' }>,
  ): Promise<AgentInstance | AgentRegistrySnapshot | AgentConversationSelection | null>;
}

/** Identity-scoped Composer memory shared with the AI feature (issue #925). */
export interface SettingComposerSessionSelection {
  runtimeKind: 'local_agent' | 'builtin';
  connectionId?: string;
  modelId?: string;
  agentInstanceId?: string;
  modelKey?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  permissionMode?: AIChatPermissionMode;
}

export interface SettingComposerDefaultsPort {
  readNewSessionDefault(): {
    enabled: boolean;
    selection: SettingComposerSessionSelection | null;
  };
  writeNewSessionDefault(value: {
    enabled: boolean;
    selection: SettingComposerSessionSelection | null;
  }): void;
  readStickySelection(): SettingComposerSessionSelection | null;
}

/** AI provider facade owned by the AI feature (`useAI`). */
export interface SettingAiFacade {
  providers: Ref<AIProviderConfigClientDTO[]>;
  /** New-conversation Composer default and last-used memory (identity-scoped). */
  composerDefaults: SettingComposerDefaultsPort;
  invalidateConfiguration(): void;
  loadProviders(): Promise<AIProviderConfigClientDTO[]>;
  /** Built-in + custom Provider catalogue used by the add/edit dialog. */
  loadProviderCatalog(): Promise<AIProviderCatalogEntryDTO[]>;
  probeProviderConnection(
    request: ProbeAIProviderConnectionReq,
  ): Promise<ProbeAIProviderConnectionRes>;
  probeProviderReplacement(
    providerId: string,
    request: ProbeAIProviderReplacementReq,
  ): Promise<ProbeAIProviderConnectionRes>;
  testProviderOnboardingModel(
    request: TestAIProviderOnboardingModelReq,
  ): Promise<TestAIProviderOnboardingModelRes>;
  commitProviderOnboarding(
    request: CommitAIProviderOnboardingReq,
  ): Promise<AIProviderConfigClientDTO>;
  commitProviderReplacement(
    providerId: string,
    request: CommitAIProviderReplacementReq,
  ): Promise<AIProviderConfigClientDTO>;
  refreshProviderModels(
    providerId: string,
    force?: boolean,
  ): Promise<AIProviderModelCatalogSnapshot>;
  /** Rename / toggle active / mark default. Secrets and endpoints only move
   * through the replacement onboarding flow above. */
  updateProvider(
    id: string,
    request: UpdateAIProviderConfigReq,
  ): Promise<UpdateAIProviderConfigRes>;
  deleteProvider(id: string): Promise<void>;
  setDefaultProvider(providerId: string): Promise<void>;
  /** Cheap authenticity probe against an already-saved Provider connection. */
  testProvider(request: TestAIProviderReq): Promise<TestAIProviderRes>;
}

/** Desktop bridge surface used by the ACP / import-export flows. */
export interface SettingDesktopBridge {
  invoke(channel: string, payload?: unknown): Promise<unknown>;
}

/** Desktop auth API surface used for file dialogs and window chrome. */
export interface SettingDesktopAuthApi {
  invoke?: (channel: string, ...args: unknown[]) => Promise<unknown>;
}

/** Desktop update capability exposed to the settings surfaces. */
export interface SettingDesktopUpdateService {
  getDiagnostics(): Promise<Result<DesktopUpdateDiagnosticsDTO>>;
  getSnapshot(): Promise<Result<DesktopUpdateSnapshotDTO>>;
  check(): Promise<Result<DesktopUpdateSnapshotDTO>>;
  restartAndInstall(): Promise<Result<DesktopUpdateSnapshotDTO>>;
  subscribe(listener: (snapshot: DesktopUpdateSnapshotDTO) => void): () => void;
}

/** Data portability service surface used by the backup/restore section. */
export interface SettingDataPortabilityPort {
  exportPortableDataV3(payload: Record<string, never>): Promise<
    Result<{
      fileName: string;
      content: string;
      summary: { capabilityKeys: string[]; warnings: string[] };
    }>
  >;
  exportServerHeldDataDisclosure(payload: Record<string, never>): Promise<
    Result<{
      fileName: string;
      content: string;
      summary: {
        entityCounts: Record<string, number>;
        cachedAttachmentBytes: number;
      };
    }>
  >;
  dryRunPortableDataV3(payload: { content: string }): Promise<Result<unknown>>;
  applyPortableDataV3(payload: { content: string }): Promise<
    Result<{
      created: Record<string, number>;
      updated: Record<string, number>;
      warnings: string[];
    }>
  >;
}

/** Knowledge repository / Local Vault surface owned by the repository scope. */
export interface SettingRepositoryServicePort {
  startKnowledgeRepositoryInstallation(
    request?: StartKnowledgeRepositoryInstallationReq,
  ): Promise<Result<StartKnowledgeRepositoryInstallationRes>>;
  completeKnowledgeRepositoryInstallation(
    request: CompleteKnowledgeRepositoryInstallationReq,
  ): Promise<Result<CompleteKnowledgeRepositoryInstallationRes>>;
  getKnowledgeRepositoryInstallationIntentStatus(
    intentId: string,
  ): Promise<Result<KnowledgeRepositoryInstallationIntentStatusResponse>>;
  finalizeKnowledgeRepositoryInstallationIntent(
    intentId: string,
  ): Promise<Result<CompleteKnowledgeRepositoryInstallationRes>>;
  listKnowledgeRepositoryConnections(): Promise<Result<ListKnowledgeRepositoryConnectionsRes>>;
  refreshKnowledgeRepositoryObservation(
    connectionId: string,
  ): Promise<Result<KnowledgeRemoteBindingClientDTO>>;
  connectKnowledgeRepository(
    request: CreateKnowledgeRepositoryConnectionReq,
  ): Promise<Result<KnowledgeRemoteBindingClientDTO>>;
  disconnectKnowledgeRepository(
    connectionId: string,
    purgeCloudData?: boolean,
  ): Promise<Result<DisconnectKnowledgeRepositoryConnectionRes>>;
  previewKnowledgeRepositoryReconciliation(
    connectionId: string,
  ): Promise<Result<KnowledgeRepositoryReconciliationPreview>>;
  executeKnowledgeRepositoryReconciliation(
    request: ExecuteKnowledgeRepositoryReconciliationReq,
  ): Promise<Result<ExecuteKnowledgeRepositoryReconciliationRes>>;
  syncKnowledgeRepository(
    request: SyncKnowledgeRepositoryReq,
  ): Promise<Result<SyncKnowledgeRepositoryRes>>;
  getLocalVaultBinding(): Promise<Result<LocalVaultBindingSnapshotDTO | null>>;
  selectLocalVault(
    request?: SelectLocalVaultReq,
  ): Promise<Result<LocalVaultBindingSnapshotDTO | null>>;
  detachLocalVault(): Promise<Result<void>>;
  openLocalVaultInObsidian(request: OpenLocalVaultInObsidianReq): Promise<Result<void>>;
}

/** Notification preference surface owned by `@memoflow/notification-ui`. */
export interface SettingNotificationPreferenceFacade {
  modules: readonly SettingNotificationPreferenceModule[];
  isLoaded: Readonly<Ref<boolean>>;
  isLoading: Readonly<Ref<boolean>>;
  isSaving: Readonly<Ref<boolean>>;
  error: Readonly<Ref<string | null>>;
  hasChannel(moduleName: string, flag: SettingPreferenceChannelFlag): boolean;
  hasGlobalChannel(flag: SettingPreferenceChannelFlag): boolean;
  loadPreferences(): Promise<void>;
  setModuleChannel(
    moduleName: SettingNotificationPreferenceModule,
    flag: SettingPreferenceChannelFlag,
    enabled: boolean,
  ): Promise<boolean>;
  setGlobalChannel(flag: SettingPreferenceChannelFlag, enabled: boolean): Promise<boolean>;
}

export type SettingNotificationPreferenceModule =
  | 'task'
  | 'goal'
  | 'routine'
  | 'account'
  | 'system';

export type SettingPreferenceChannelFlag = 'desktop';

/** Shell scene controls the settings view drives. */
export interface SettingShellStore {
  settingsNavigationOpen: boolean;
  setSettingsNavigationOpen(open: boolean): void;
}

/**
 * External MCP memory service settings port (#1673, M19).
 *
 * Structural mirror of the AI client seam's `MemoryServiceSettingsClient`, built
 * from the public `@memoflow/ai-contracts` DTOs. Declared locally so
 * `setting-ui` keeps zero production dependency on `@memoflow/ai-client`
 * (#1677 Phase 0 dependency hygiene); the renderer composition root binds the
 * real implementation.
 */
export interface SettingUiHost extends PlatformRendererHost {
  SETTING_SERVICE_KEY: InjectionKey<SettingClientPort>;
  DATA_PORTABILITY_SERVICE_KEY: InjectionKey<SettingDataPortabilityPort>;
  DESKTOP_AUTH_API_KEY: InjectionKey<SettingDesktopAuthApi>;
  DESKTOP_BRIDGE_KEY: InjectionKey<SettingDesktopBridge>;
  DESKTOP_ACCESS_SNAPSHOT_KEY: InjectionKey<Ref<DesktopAccessSnapshot | null>>;
  DESKTOP_STARTUP_SERVICE_KEY: InjectionKey<SettingDesktopStartupService>;
  DESKTOP_UPDATE_SERVICE_KEY: InjectionKey<SettingDesktopUpdateService>;
  AI_AGENT_REGISTRY_KEY: InjectionKey<SettingAgentRegistryPort>;
  AI_AGENT_TOOLS_KEY?: InjectionKey<SettingAgentToolsPort>;
  AI_LOCAL_AGENT_KEY: InjectionKey<SettingLocalAgentPort>;
  AUTH_SERVICE_KEY: InjectionKey<SettingCloudAuthService>;
  EXTERNAL_AGENT_SERVICE_KEY: InjectionKey<SettingExternalAgentService>;

  REPOSITORY_SERVICE_KEY: InjectionKey<SettingRepositoryServicePort>;

  getGlobalResultErrorT(): (key: string, params?: Record<string, unknown>) => string;
  normalizeSelectString(value: unknown): string | null;
  readDesktopAccessSnapshot(
    api?: SettingDesktopAuthApi,
    options?: { refreshCloud?: boolean },
  ): Promise<DesktopAccessSnapshot | null>;
  getDesktopAuthApi(target?: unknown): SettingDesktopAuthApi | undefined;
  setProductTimePreferences(preferences: Record<string, unknown>): void;
  setI18nLocale(locale: SettingLocale): Promise<void>;

  keyboard: SettingKeyboardRuntime;
  eventChord(event: KeyboardEvent, host: SettingKeyboardHost): string | null;
  normalizeChord(chord: string, host: SettingKeyboardHost): string | null;
  displayChord(chord: string, host: SettingKeyboardHost): string;
  validateKeymap(input: unknown, host: SettingKeyboardHost): SettingKeymapValidation;
  saveDeviceKeymap(input: unknown): Promise<void>;

  useAiFacade(): SettingAiFacade;
  getAIErrorMessage(
    error: unknown,
    t: (key: string, params?: Record<string, unknown>) => string,
    fallbackKey: string,
  ): string;
  getNativeAgentExecutionFailureMessage(
    failure: unknown,
    t: (key: string, params?: Record<string, unknown>) => string,
  ): string;
  sortAgentInstances(instances: readonly AgentInstance[]): AgentInstance[];
  useNotificationPreferences(): SettingNotificationPreferenceFacade;

  useAppShellStore(): SettingShellStore;
  returnFromSettingsScene(
    router: unknown,
    store: SettingShellStore,
    fullPath: string,
  ): Promise<unknown>;

  components: Record<
    | 'KnowledgeSettingsSection'
    | 'SettingsPropertyRow'
    | 'SettingsSection'
    | 'SettingsStatusBlock'
    | 'SettingsDangerZone'
    | 'SettingsDialogShell'
    | 'SettingsObjectCard'
    | 'ReleaseNotes'
    | 'ProductSurfaceHeader'
    | 'AgentDriverIcon'
    | 'ProviderInstanceIcon'
    | 'ProviderModelsSection'
    | 'AccountSettingsComposition'
    | 'CloudPasswordSection'
    | 'ExternalAgentConnectionsSection',
    Component
  >;
}

/** Structural port for Agent Tools & MCP Gateway settings. */
export interface SettingAgentToolsPort {
  getSettings(): Promise<AgentToolsSettingsSnapshot>;
  updateSettings(patch: AgentToolsSettingsPatch): Promise<AgentToolsSettingsSnapshot>;
  listAgentMcpServers(): Promise<AgentMcpServers>;
  listTools(conversationId?: string): Promise<AgentToolsList>;
  gatewayServers(): Promise<McpGatewayServers>;
  gatewaySignInStart(server: string): Promise<McpGatewaySignInStartResult>;
  gatewaySignInComplete(server: string, callbackUrl: string): Promise<void>;
  gatewaySignOut(server: string, removingFrom?: string | null): Promise<void>;
  serverIcons(): Promise<McpServerIcons>;
}

/** Cloud auth service projection used by the account section. */
export interface SettingCloudAuthService {
  [key: string]: unknown;
}

/** External agent service projection used by the account section. */
export interface SettingExternalAgentService {
  [key: string]: unknown;
}

// The chat host needs only this dialog. Keep the Settings pages out of the initial chat bundle.
export const AddProviderInstanceDialog = defineAsyncComponent(
  () => import('./components/AddProviderInstanceDialog.vue'),
);

// Bound once in the renderer composition root. Holds no user state: every member
// still consults the host's existing DI, i18n, keyboard and cache owners.
export let settingUiHost: SettingUiHost;
export function bindSettingUiHost(host: SettingUiHost): void {
  settingUiHost = host;
}

/** Device-local startup and window settings capability. */
export interface SettingDesktopStartupService {
  get(): Promise<Result<DesktopStartupSnapshot>>;
  update(patch: DesktopStartupPatch): Promise<Result<DesktopStartupUpdate>>;
  subscribe(listener: (snapshot: DesktopStartupSnapshot) => void): () => void;
}
