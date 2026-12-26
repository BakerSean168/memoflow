import type { GoalDraftCheckpointStore } from '@memoflow/goal-ui';
/**
 * DI Injection Keys
 *
 * 所有共享模块的 Vue InjectionKey 定义。
 * 宿主应用 (web / desktop) 负责 provide 具体的 Service 实例。
 * app-vue 中的 composables 通过 inject(KEY) 获取服务。
 */

import type { InjectionKey, Ref } from 'vue';
import type { CloudAuthDesktopClientPort } from '@memoflow/cloud-auth-contracts';
import type { ExternalAgentClientPort } from '@memoflow/cloud-auth-contracts';
import type { DesktopAccessSnapshot } from '@memoflow/desktop-contracts';
import type { ElectronBridge } from '@memoflow/desktop-contracts';
import type { LocalAgentClient, AgentRegistryClient } from '@memoflow/ai-client';
import type { AIRuntimeSurface } from '@memoflow/ai-contracts';
import type {
  AccountAvatarStore,
  CloudAvatarSyncStateStore,
  ProfileEditorIntent,
} from '@memoflow/account-ui';
import type { Result } from '@memoflow/transport-contracts/result';
import type { DesktopAuthApi } from '../shared/utils/desktop-auth-recovery';
import type {
  IAccountService,
  IAuthService,
  IGoalService,
  ILabelService,
  ITaskService,
  IScheduleService,
  IRepositoryService,
  IRoutineService,
  INotificationService,
  IGoalKnowledgeService,
  ISettingService,
  IDataPortabilityService,
  IAIClient,
  IAssistantRuntimeService,
  IRuntimeUsageService,
  IWorkflowRuntimeService,
  DesktopUpdateService,
  DesktopSyncStatusService,
  DesktopStartupService,
  MobilePairingService,
  ModuleCapsule,
  PluginNavEntry,
} from './types';

/**
 * Host plugin navigation entries travel with their injection key; re-export the
 * type here so hosts can import both from the narrow `./di/keys` subpath instead
 * of the `./di` barrel, which pulls component definitions into bootstrap code.
 */
export type { PluginNavEntry } from './types';

// ── Domain Service Keys ──
export const ACCOUNT_SERVICE_KEY: InjectionKey<IAccountService> = Symbol('AccountService');
export const AUTH_SERVICE_KEY: InjectionKey<IAuthService> = Symbol('AuthService');
export const EXTERNAL_AGENT_SERVICE_KEY: InjectionKey<ExternalAgentClientPort> =
  Symbol('ExternalAgentService');
export const DESKTOP_CLOUD_AUTH_SERVICE_KEY: InjectionKey<CloudAuthDesktopClientPort> =
  Symbol('DesktopCloudAuthService');
export const GOAL_SERVICE_KEY: InjectionKey<IGoalService> = Symbol('GoalService');
export const GOAL_DRAFT_CHECKPOINT_KEY: InjectionKey<GoalDraftCheckpointStore> =
  Symbol('GoalDraftCheckpoint');
export const LABEL_SERVICE_KEY: InjectionKey<ILabelService> = Symbol('LabelService');
export const TASK_SERVICE_KEY: InjectionKey<ITaskService> = Symbol('TaskService');
export const SCHEDULE_SERVICE_KEY: InjectionKey<IScheduleService> = Symbol('ScheduleService');
export const REPOSITORY_SERVICE_KEY: InjectionKey<IRepositoryService> = Symbol('RepositoryService');
export const ROUTINE_SERVICE_KEY: InjectionKey<IRoutineService> = Symbol('RoutineService');
export const NOTIFICATION_SERVICE_KEY: InjectionKey<INotificationService> =
  Symbol('NotificationService');
export const GOAL_KNOWLEDGE_SERVICE_KEY: InjectionKey<IGoalKnowledgeService> =
  Symbol('GoalKnowledgeService');
export const SETTING_SERVICE_KEY: InjectionKey<ISettingService> = Symbol('SettingService');
export const DATA_PORTABILITY_SERVICE_KEY: InjectionKey<IDataPortabilityService> =
  Symbol('DataPortabilityService');
export const AI_LOCAL_AGENT_KEY: InjectionKey<LocalAgentClient> = Symbol('AILocalAgent');
export const AI_AGENT_REGISTRY_KEY: InjectionKey<AgentRegistryClient> = Symbol('AIAgentRegistry');
/** Per-app invalidation epoch. Contains no account data, credentials or global singleton. */
export const AI_CONFIGURATION_REVISION_KEY: InjectionKey<Ref<number>> =
  Symbol('AIConfigurationRevision');
export const AI_CLIENT_KEY: InjectionKey<IAIClient> = Symbol('AIClient');
export const AI_ASSISTANT_RUNTIME_KEY: InjectionKey<IAssistantRuntimeService> =
  Symbol('AIAssistantRuntime');
export const AI_RUNTIME_USAGE_KEY: InjectionKey<IRuntimeUsageService> = Symbol('AIRuntimeUsage');
export const AI_WORKFLOW_RUNTIME_KEY: InjectionKey<IWorkflowRuntimeService> =
  Symbol('AIWorkflowRuntime');
// ── UI / Navigation Keys ──
/**
 * V2 shell: ordered list of module capsules rendered in WindowHeader.
 * Hosts may override to add/remove/reorder capsules (Brief §12-4).
 * (Replaced MAIN_NAVIGATION_KEY / BOTTOM_NAVIGATION_KEY of the V1 sidebar.)
 */
export const MODULE_CAPSULES_KEY: InjectionKey<ModuleCapsule[]> = Symbol('ModuleCapsules');
/**
 * Host-owned extra navigation entries for the business column (desktop plugin
 * pages). Web hosts omit it; the shell then renders only the built-in capsules.
 */
export const PLUGIN_NAV_ENTRIES_KEY: InjectionKey<Ref<PluginNavEntry[]>> =
  Symbol('PluginNavEntries');
export const USER_NAME_KEY: InjectionKey<string> = Symbol('UserName');
export const LOGOUT_HANDLER_KEY: InjectionKey<() => Promise<void>> = Symbol('LogoutHandler');
export const DESKTOP_ACCESS_SNAPSHOT_KEY: InjectionKey<Ref<DesktopAccessSnapshot | null>> =
  Symbol('DesktopAccessSnapshot');

// ── Desktop Platform Keys ──
// Residual 915: DESKTOP_AUTH_API_KEY dual retired — InjectionKey<DesktopAuthApi>
// (no ElectronBridge Pick dual of the sole invoke-api body).
export const DESKTOP_AUTH_API_KEY: InjectionKey<DesktopAuthApi> = Symbol('DesktopAuthApi');

/** Desktop preload bridge — canonical type from @memoflow/desktop-contracts. */
// Residual 929: ElectronBridge keep-boundary for window controls (invoke+on+off).
export type { ElectronBridge };

export const DESKTOP_BRIDGE_KEY: InjectionKey<ElectronBridge> = Symbol('DesktopBridge');

/**
 * Platform avatar persistence (Issue #858). Desktop writes to the active
 * Profile data directory; the web shell uses account-scoped browser storage.
 */
export const ACCOUNT_AVATAR_STORE_KEY: InjectionKey<AccountAvatarStore> =
  Symbol('AccountAvatarStore');

/**
 * Cloud-avatar delivery state (Issue #1368 finding 06). Desktop persists it in
 * the active Profile database; the web shell uses account-scoped browser
 * storage. Both replace the old renderer-only localStorage lookup so the
 * offline-change guard can count an unsynced avatar after a restart.
 */
export const CLOUD_AVATAR_SYNC_STORE_KEY: InjectionKey<CloudAvatarSyncStateStore> =
  Symbol('CloudAvatarSyncStore');

/**
 * Profile editor intent (Issue #856). The sidebar account card requests it;
 * Issue #857 binds the dialog against the same flag.
 */
export const PROFILE_EDITOR_INTENT_KEY: InjectionKey<ProfileEditorIntent> =
  Symbol('ProfileEditorIntent');

/** Optional host-neutral Desktop Update capability. Web hosts intentionally omit it. */
export const DESKTOP_UPDATE_SERVICE_KEY: InjectionKey<DesktopUpdateService> =
  Symbol('DesktopUpdateService');

/** Optional host-neutral sync status capability (Issue #874). Web hosts omit it. */
export const DESKTOP_SYNC_STATUS_SERVICE_KEY: InjectionKey<DesktopSyncStatusService> = Symbol(
  'DesktopSyncStatusService',
);

/**
 * 当前服务器地址来源（Issue #1685 切片 4）。
 *
 * 「我」页账号区只展示真实登录身份与当前服务器地址：宿主把打包壳里选中的
 * 服务器地址 / 发现到的 `/server-info` 地址通过这个端口交出来；浏览器页不
 * provide，页面按自身 origin 展示（打包壳的 `https://localhost` 不算真实服务器）。
 * 读不到真实来源时不显示服务器行，不虚构地址。
 */
export interface RuntimeServerAddressSource {
  /** 当前服务器地址（origin 或可规范化的 URL）；未知时为 null。 */
  readonly baseUrl: string | null;
}

export const RUNTIME_SERVER_ADDRESS_KEY: InjectionKey<RuntimeServerAddressSource> =
  Symbol('RuntimeServerAddress');

/**
 * 手机 AI 桌面配对会话存储端口（#1690 B2-b2-1）。
 *
 * 存储定位统一为 `PairingScope { serverOrigin, identityId }`：当前 MemoFlow
 * 服务器 + 当前身份下只保存一个活动桌面配对；桌面地址/环境/profile 等只放在
 * 记录内部。宿主把 Capacitor SafeStorage / 内存实现通过这个端口交出来；
 * 引导页只持有脱敏投影，不接触 credential/accessToken，也不把它们写进普通状态。
 */
export interface PairingScope {
  readonly serverOrigin: string;
  readonly identityId: string;
}

export interface PairingBinding {
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly label?: string;
}

export type PairingSecretRecord =
  | (PairingBinding & {
      readonly version: 2;
      readonly kind: 'invite';
      readonly credential: string;
      readonly expiresAt: string;
    })
  | (PairingBinding & {
      readonly version: 2;
      readonly kind: 'exchange-pending';
      readonly startedAt: string;
    })
  | (PairingBinding & {
      readonly version: 2;
      readonly kind: 'session';
      readonly accessToken: string;
      readonly tokenType: 'Bearer';
      readonly scopes: readonly string[];
      readonly sessionExpiresAt: string;
      readonly sessionId?: string;
    })
  | (PairingBinding & {
      readonly version: 2;
      readonly kind: 'invalid';
      readonly reason: 'expired' | 'rejected' | 'exchange-unknown';
    });

export interface MobilePairingSessionStore {
  load(scope: PairingScope): Promise<PairingSecretRecord | null>;
  replace(scope: PairingScope, record: PairingSecretRecord): Promise<void>;
  clear(scope: PairingScope): Promise<void>;
}

export const MOBILE_PAIRING_STORE_KEY: InjectionKey<MobilePairingSessionStore> = Symbol(
  'MobilePairingSessionStore',
);

/**
 * Narrow page-facing pairing handshake port (#1690 B2-b2-3).
 *
 * The host provides the real `MobilePairingHandshake` service (B2-b2-2); the
 * guide page only calls these four existing actions, never raw transport or
 * storage. Outcomes are secret-free projections.
 */
export type MobilePairingHandshakeFailureReason = 'expired' | 'rejected' | 'exchange-unknown';

export type MobilePairingHandshakeCode =
  | 'native-unavailable'
  | 'permission-denied'
  | 'environment-unreachable'
  | 'environment-mismatch'
  | 'protocol-mismatch'
  | 'invalid-target'
  | 'redirect-rejected'
  | 'environment-rejected'
  | 'environment-invalid'
  | 'expired-invite'
  | 'expired-session'
  | 'invalid-record'
  | 'pending-restart'
  | 'pending-storage-failed'
  | 'exchange-uncertain'
  | 'exchange-rejected'
  | 'session-save-failed'
  | 'session-verify-retryable'
  | 'session-verify-rejected'
  | 'storage-error'
  | 'transport-error';

export interface MobilePairingSessionSummary {
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly label?: string;
  readonly scopes: readonly string[];
  readonly sessionExpiresAt: string;
}

import type {
  MobileT3NavigateThreadFailureReason,
  MobileT3NavigateThreadResult,
  MobileT3ThreadNavigationTarget,
  MobileT3WebViewBounds,
  MobileT3WebViewConnectionState,
  MobileT3WebViewLifecycleError,
  MobileT3WebViewLifecycleErrorReason,
  MobileT3WebViewLifecycleSnapshot,
  MobileT3WebViewPort,
  MobileT3WebViewSessionBindingSummary,
} from '../layouts/shell/mobile-t3-webview-port';

/**
 * Browser-session completion outcome returned when a one-time pairing invite
 * is diverted away from the legacy OAuth exchange (#1690 C-a-3c-4). Never
 * fabricates OAuth `scopes` or `sessionExpiresAt`.
 */
export interface MobilePairingBrowserSessionOutcome {
  readonly status: 'browser-session';
  readonly state: MobileT3WebViewConnectionState;
  readonly session: MobileT3WebViewSessionBindingSummary | null;
  readonly requiresRescan: boolean;
  readonly error: MobileT3WebViewLifecycleError | null;
}

export type MobilePairingHandshakeOutcome =
  | { readonly status: 'ready'; readonly session: MobilePairingSessionSummary }
  | MobilePairingBrowserSessionOutcome
  | { readonly status: 'cancelled' }
  | { readonly status: 'unpaired' }
  | { readonly status: 'identity-unresolved' }
  | { readonly status: 'unavailable'; readonly code: 'native-unavailable' }
  | { readonly status: 'permission-required'; readonly code: 'permission-denied' }
  | { readonly status: 'retryable'; readonly code: MobilePairingHandshakeCode }
  | {
      readonly status: 'invalid';
      readonly reason: MobilePairingHandshakeFailureReason;
      readonly code: MobilePairingHandshakeCode;
    }
  | {
      readonly status: 'new-invite-required';
      readonly reason: MobilePairingHandshakeFailureReason;
      readonly code: MobilePairingHandshakeCode;
    };

export interface MobilePairingForgetOutcome {
  readonly remote: 'revoked' | 'pending' | 'not-needed';
  readonly pendingMessage: string | null;
}

export interface MobilePairingHandshakePort {
  connect(scope: PairingScope): Promise<MobilePairingHandshakeOutcome>;
  retry(scope: PairingScope): Promise<MobilePairingHandshakeOutcome>;
  disconnect(): void;
  forget(scope: PairingScope): Promise<MobilePairingForgetOutcome | void>;
}

export const MOBILE_PAIRING_HANDSHAKE_KEY: InjectionKey<MobilePairingHandshakePort> =
  Symbol('MobilePairingHandshake');

/**
 * Shell-facing port for the independent Android T3 Code WebView container
 * (#1690 C-a-3c-4). Provided only by hosts that assemble the browser runtime;
 * plain web and desktop hosts omit it so the mobile AI page falls back cleanly.
 */
export const MOBILE_T3_WEBVIEW_PORT_KEY: InjectionKey<MobileT3WebViewPort> =
  Symbol('MobileT3WebViewPort');

export type {
  MobileT3NavigateThreadFailureReason,
  MobileT3NavigateThreadResult,
  MobileT3ThreadNavigationTarget,
  MobileT3WebViewBounds,
  MobileT3WebViewConnectionState,
  MobileT3WebViewLifecycleError,
  MobileT3WebViewLifecycleErrorReason,
  MobileT3WebViewLifecycleSnapshot,
  MobileT3WebViewPort,
  MobileT3WebViewSessionBindingSummary,
};

/**
 * 手机 AI 配对码解析端口（#1690 B2-b）。宿主（web / Capacitor 壳）注入严格
 * 校验实现；返回的失败分为格式错误 / 已过期 / 字段缺失，页面据此给出明确原因。
 */
export type MobilePairingInviteFailureView =
  | { readonly kind: 'format'; readonly field?: string }
  | { readonly kind: 'expired' }
  | { readonly kind: 'missing-fields'; readonly field?: string };

export interface MobilePairingParsedInvite {
  readonly version: 1;
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly credential: string;
  readonly label?: string;
  readonly expiresAt: string;
}

export type MobilePairingInviteParseOutcome =
  | { readonly ok: true; readonly invite: MobilePairingParsedInvite }
  | { readonly ok: false; readonly failure: MobilePairingInviteFailureView };

export interface MobilePairingInviteParserPort {
  parse(raw: string, options?: { readonly now?: number }): MobilePairingInviteParseOutcome;
}

export const MOBILE_PAIRING_PARSER_KEY: InjectionKey<MobilePairingInviteParserPort> = Symbol(
  'MobilePairingInviteParser',
);

/**
 * 手机配对深链处理结果端口（#1690 B2-b3）。宿主监听 Capacitor `appUrlOpen` /
 * `getLaunchUrl` 后把合法邀请写入安全存储或把失败分类交给引导页展示；
 * app-vue 不依赖 Capacitor，也不重复实现深链解析。
 */
export type MobilePairingDeepLinkEvent =
  | { readonly kind: 'stored' }
  | { readonly kind: 'failed'; readonly failure: MobilePairingInviteFailureView };

export interface MobilePairingDeepLinkPort {
  subscribe(listener: (event: MobilePairingDeepLinkEvent) => void): () => void;
  /** Consume the latest event emitted while no listener was attached. */
  take(): MobilePairingDeepLinkEvent | null;
}

export const MOBILE_PAIRING_DEEPLINK_KEY: InjectionKey<MobilePairingDeepLinkPort> =
  Symbol('MobilePairingDeepLink');

/**
 * 手机只读 T3 会话可用性端口（#1690 C-a-4a / C-a-4b）。
 *
 * 宿主只在移动端平台装配真实配对会话来源 → session-adapter；Web/桌面不提供，
 * 页面据此明确显示「不可用」。类型与 apps/web 的 session-port 对齐，适配器
 * 通过结构类型满足；不含发送、审批或命令分发任何写入口。
 */
export type MobileT3SessionUnavailableReason =
  | 'unpaired'
  | 'pending'
  | 'expired'
  | 'invalid'
  | 'scope-missing'
  | 'account-mismatch';

export interface MobileT3SessionBinding {
  readonly binding: PairingBinding;
  readonly generation: number;
}

export type MobileT3SessionAvailability =
  | { readonly binding: MobileT3SessionBinding; readonly unavailable: null }
  | { readonly binding: null; readonly unavailable: MobileT3SessionUnavailableReason };

export interface MobileT3SessionValidationResult {
  readonly valid: boolean;
  readonly hasReadScope: boolean;
  /** True only when token, live session and binding all carry `orchestration:operate`. */
  readonly hasOperateScope?: boolean;
  readonly reason?: 'missing-session' | 'expired' | 'revoked' | 'scope-missing';
}

export interface MobileT3RpcTicket {
  readonly ticket: string;
  readonly expiresAt: string;
}

export interface MobileT3RpcTicketRequest {
  readonly binding: PairingBinding;
  readonly generation: number;
  /** Always `rpc`; media tickets never authorize orchestration subscriptions. */
  readonly use: 'rpc';
}

export interface MobileT3SessionPort {
  getBinding(): Promise<MobileT3SessionBinding | null>;
  getScopes(input: {
    readonly binding: PairingBinding;
    readonly generation: number;
  }): Promise<readonly string[]>;
  validateSession(input: {
    readonly binding: PairingBinding;
    readonly generation: number;
    readonly scopes: readonly string[];
  }): Promise<MobileT3SessionValidationResult>;
  requestRpcTicket(input: MobileT3RpcTicketRequest): Promise<MobileT3RpcTicket>;
  getRpcSocketUrl(input: { readonly binding: PairingBinding }): Promise<string>;
  /**
   * Re-check the live binding right before a write (requires
   * `orchestration:operate`). Optional on the shared type so older host
   * doubles stay valid; the mobile adapter always provides it.
   */
  requireOperateSession?(input: {
    readonly binding: PairingBinding;
    readonly generation: number;
  }): Promise<MobileT3SessionValidationResult>;
  /** Unified invalidation entry: bump generation and reject old tickets/sockets/in-flight writes. */
  invalidate?(reason?: string): void;
}

/** Legacy alias for the single formal mobile session contract (`MobileT3SessionPort`). */
export interface MobileT3ReadOnlySessionPort extends MobileT3SessionPort {
  /** Read-only availability used by the mobile AI guide page. */
  resolveSession(): Promise<MobileT3SessionAvailability>;
}

export const MOBILE_T3_SESSION_PORT_KEY: InjectionKey<MobileT3ReadOnlySessionPort> =
  Symbol('MobileT3SessionPort');

/**
 * Phone-facing T3 write surface (#1690 C-a-3b). The host provides the real
 * mobile T3 channel on the native Capacitor platform only; the shape is
 * declared structurally here (no apps/web import) so app-vue pages can inject
 * the two public methods without reaching channel internals or a generic RPC
 * client. `sendMessage` and `respondToApproval` are the only write entry
 * points; no runtimeMode/modelSelection/permission override or thread creation.
 */
export type MobileT3ApprovalDecision = 'accept' | 'decline';

export type MobileT3ActionErrorCode =
  | 'desktop-offline'
  | 'authorization-invalid'
  | 'permission-insufficient'
  | 'send-failed'
  | 'result-unknown'
  | 'approval-already-handled'
  | 'approval-expired';

export interface MobileT3ActionError {
  readonly code: MobileT3ActionErrorCode;
  /** Fixed Chinese copy; UI may translate through `i18nKey` instead. */
  readonly message: string;
  readonly i18nKey: string;
}

export type MobileT3ActionOutcome =
  | {
      readonly ok: true;
      readonly messageId: string;
      readonly commandId: string;
      readonly sequence: number;
    }
  | { readonly ok: false; readonly error: MobileT3ActionError; readonly retryable: boolean };

export interface MobileT3SendMessageOptions {
  readonly retry?: boolean;
  readonly previous?: { readonly commandId: string; readonly messageId: string };
}

/** The only two public write methods a page may call (channel-shaped). */
export interface MobileT3WriteChannelPort {
  sendMessage(
    threadId: string,
    text: string,
    options?: MobileT3SendMessageOptions,
  ): Promise<MobileT3ActionOutcome>;
  respondToApproval(
    threadId: string,
    requestId: string,
    decision: MobileT3ApprovalDecision,
  ): Promise<MobileT3ActionOutcome>;
}

export const MOBILE_T3_WRITE_CHANNEL_KEY: InjectionKey<MobileT3WriteChannelPort> =
  Symbol('MobileT3WriteChannel');

/**
 * Read-only mobile T3 channel snapshot projection (#1690 C-a-3b). Pages read
 * the channel projection only; there is no second approval state source.
 */
export interface MobileT3ChannelView {
  getSnapshot(): unknown;
  subscribe(
    listener: (event: { readonly generation: number; readonly snapshot: unknown }) => void,
  ): () => void;
}

export const MOBILE_T3_CHANNEL_KEY: InjectionKey<MobileT3ChannelView> = Symbol('MobileT3Channel');

/**
 * Host-provided Assistant surface tag (ADR-035 / plan §4.2).
 * Web provides `'web'`, Desktop renderer provides `'desktop'`; shared
 * composables read this instead of sniffing `window`. The value travels
 * unchanged on every assistant `message` command so the Host Turn Engine
 * observes the real calling surface.
 *
 * Host 提供的 Assistant surface 标签（ADR-035 / 计划 §4.2）。Web 提供
 * `'web'`，Desktop renderer 提供 `'desktop'`；共享 composable 通过该 key
 * 读取，而不是嗅探 `window`。该值原样出现在每条 assistant `message`
 * command 上，使 Host Turn Engine 观察到真实调用 surface。
 */
export const ASSISTANT_SURFACE_KEY: InjectionKey<AIRuntimeSurface> = Symbol('AIRuntimeSurface');

export const DESKTOP_STARTUP_SERVICE_KEY: InjectionKey<DesktopStartupService> =
  Symbol('DesktopStartupService');

/** Optional host-neutral LAN mobile-pairing capability. Web hosts omit it; Desktop provides it. */
export const MOBILE_PAIRING_SERVICE_KEY: InjectionKey<MobilePairingService> =
  Symbol('MobilePairingService');
