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
 * keeps DI, server-state, i18n/theme synchronisation,
 * platform bridges and cross-domain facades.
 */
import { inject, type Component, type InjectionKey, type Ref } from 'vue';
import type {
  PermissionCommand,
  PermissionSnapshot,
  LocalMcpClient,
  LocalMcpClientCreate,
  LocalMcpClientCredential,
  LocalMcpEndpoint,
  LocalMcpServiceSettings,
  LocalMcpServiceState,
  LocalApplicationAccessOverview,
  PermissionAuditRecord,
  LocalGatewayAuditRecord,
} from '@memoflow/ai-contracts';
import type { DesktopAccessSnapshot } from '@memoflow/desktop-contracts';
import type { SettingClientPort } from '@memoflow/setting-client';
import type { PlatformRendererHost, SettingsSectionRegistry } from '@memoflow/ui-host-contracts';

/** Renderer locales owned by the host i18n platform. */
export type SettingLocale = 'zh-CN' | 'en-US';

/** Stored locale preference: a fixed locale or the follow-system marker. */
export type SettingLocalePreference = SettingLocale | 'system';

/** Native (non-BYOA) agent transport consumed by the AI settings surfaces. */
export interface SettingLocalAgentPort {
  permissions(command: PermissionCommand): Promise<PermissionSnapshot>;
  listMcpClients(): Promise<LocalMcpClient[]>;
  createMcpClient(client: LocalMcpClientCreate): Promise<LocalMcpClientCredential>;
  revokeMcpClient(id: string): Promise<LocalMcpClient>;
  getMcpEndpoint(): Promise<LocalMcpEndpoint | null>;
  getMcpServiceState?(): Promise<LocalMcpServiceState>;
  setMcpServiceSettings?(settings: LocalMcpServiceSettings): Promise<LocalMcpServiceState>;
  getAccessOverview?(): Promise<LocalApplicationAccessOverview>;
  listPermissionAudit?(limit?: number): Promise<PermissionAuditRecord[]>;
  listGatewayAudit?(limit?: number): Promise<LocalGatewayAuditRecord[]>;
}

/** Desktop bridge surface used by the ACP / import-export flows. */
export interface SettingDesktopBridge {
  invoke(channel: string, payload?: unknown): Promise<unknown>;
}

/** Desktop auth API surface used for window chrome. */
export interface SettingDesktopAuthApi {
  invoke?: (channel: string, ...args: unknown[]) => Promise<unknown>;
}

/** Shell scene controls the settings view drives. */
export interface SettingShellStore {
  settingsNavigationOpen: boolean;
  setSettingsNavigationOpen(open: boolean): void;
}

/**
 * Settings renderer host contract.
 *
 * Declared locally so `setting-ui` keeps zero production dependency on
 * `@memoflow/ai-client` (#1677 Phase 0 dependency hygiene); the renderer
 * composition root binds the real implementation.
 */
export interface SettingUiHost extends PlatformRendererHost {
  SETTING_SERVICE_KEY: InjectionKey<SettingClientPort>;
  DESKTOP_BRIDGE_KEY: InjectionKey<SettingDesktopBridge>;
  DESKTOP_ACCESS_SNAPSHOT_KEY: InjectionKey<Ref<DesktopAccessSnapshot | null>>;
  DESKTOP_STARTUP_SERVICE_KEY: InjectionKey<unknown>;
  DESKTOP_PERFORMANCE_SERVICE_KEY: InjectionKey<unknown>;
  DESKTOP_UPDATE_SERVICE_KEY: InjectionKey<unknown>;
  /**
   * Android in-app self-update port (#2004). Present only in the bundled
   * Android shell; the hub uses its presence to offer the mobile update section.
   */
  MOBILE_UPDATE_PORT_KEY: InjectionKey<unknown>;
  AI_LOCAL_AGENT_KEY: InjectionKey<SettingLocalAgentPort>;
  /**
   * Capability probe for the Account applications/tokens sections (#1677).
   * The account views own their real service injection; the hub only checks
   * whether the optional external-agent transport is present when it filters
   * the Settings Section registry.
   */
  EXTERNAL_AGENT_SERVICE_KEY: InjectionKey<SettingExternalAgentService>;

  /**
   * Settings Section registry assembled by the renderer composition root (#1677).
   * The hub renders whatever it lists, so new sections never add a host member.
   */
  settingsSections: SettingsSectionRegistry;

  readDesktopAccessSnapshot(
    api?: SettingDesktopAuthApi,
    options?: { refreshCloud?: boolean },
  ): Promise<DesktopAccessSnapshot | null>;
  getDesktopAuthApi(target?: unknown): SettingDesktopAuthApi | undefined;
  setProductTimePreferences(preferences: Record<string, unknown>): void;
  setI18nLocale(locale: SettingLocale): Promise<void>;

  useAppShellStore(): SettingShellStore;
  returnFromSettingsScene(
    router: unknown,
    store: SettingShellStore,
    fullPath: string,
  ): Promise<unknown>;

  components: Record<
    | 'SettingsPropertyRow'
    | 'SettingsSection'
    | 'SettingsStatusBlock'
    | 'SettingsDangerZone'
    | 'SettingsDialogShell'
    | 'SettingsObjectCard'
    | 'ProductSurfaceHeader',
    Component
  >;
}

/** Structural subset of the hosted external-agent connection surface (#1993). */
export interface SettingExternalAgentConnection {
  readonly id: string;
  readonly clientId: string;
  readonly name: string;
  readonly scopes: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly lastUsedAt: string | null;
}

export interface SettingExternalAgentPat {
  readonly id: string;
  readonly name: string;
  readonly prefix: string;
  readonly scopes: readonly string[];
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
  readonly lastUsedAt: string | null;
}

export interface SettingExternalAgentCapabilities {
  readonly oauth: boolean;
  readonly patWriteScopes: readonly string[];
  readonly oauthWriteScopes: readonly string[];
}

/**
 * External agent transport port (#1677/#1993). The Account surfaces own the
 * real injection; the Apps & Permissions pages only read the hosted
 * connections/PATs and capabilities through this structural port so the
 * package keeps no dependency on `@memoflow/cloud-auth-contracts`.
 */
export interface SettingExternalAgentService {
  capabilities?(): Promise<
    | { readonly ok: true; readonly data: SettingExternalAgentCapabilities }
    | { readonly ok: false; readonly error: { readonly code: string } }
  >;
  listConnections?(): Promise<
    | { readonly ok: true; readonly data: readonly SettingExternalAgentConnection[] }
    | { readonly ok: false; readonly error: { readonly code: string } }
  >;
  listPats?(): Promise<
    | { readonly ok: true; readonly data: readonly SettingExternalAgentPat[] }
    | { readonly ok: false; readonly error: { readonly code: string } }
  >;
  [key: string]: unknown;
}

/**
 * Narrow host port consumed by the standalone theme helpers. They receive the
 * resolved host explicitly instead of reading a module-level mutable singleton
 * (#1677 决策 2).
 */
export type SettingThemePort = Pick<SettingUiHost, 'getDesktopAuthApi'>;

/**
 * Scoped injection key for the Settings renderer host (#1677 决策 2).
 *
 * The host is provided once by the renderer composition root (`app-vue`) and
 * resolved through Vue's provide/inject tree. No module-level mutable singleton
 * is bound any more, so multiple renderer instances and unit tests each own an
 * isolated host.
 */
export const SETTING_UI_HOST_KEY: InjectionKey<SettingUiHost> = Symbol('SettingUiHost');

/** Resolve the provided Settings host; throws when mounted outside the composition root. */
export function useSettingUiHost(): SettingUiHost {
  const host = inject(SETTING_UI_HOST_KEY, null);
  if (!host) {
    throw new Error(
      'SettingUiHost is not provided. Provide it via SETTING_UI_HOST_KEY in the renderer composition root.',
    );
  }
  return host;
}
