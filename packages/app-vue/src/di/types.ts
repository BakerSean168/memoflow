/**
 * DI Type Definitions
 *
 * 定义 app-vue 注入键所使用的服务接口类型。
 *
 * 策略：
 *
 * 1. Goal / Task / AI 使用各模块显式导出的 `*ClientPort` public interface，
 *    避免引用具体 service class 触发 private nominal typing。
 * 2. client seam 的类型解析走依赖包 `dist/*.d.ts`，避免 app-vue 的 d.ts 生成
 *    追踪到外部源码目录并触发 `rootDir: "./src"` 违规。
 */

import type { AccountClientPort } from '@memoflow/account-client';
import type {
  AIClientPort,
  AssistantRuntimeClient,
  RuntimeUsageClient,
  WorkflowRuntimeClient,
} from '@memoflow/ai-client';
import type { CloudAuthClientPort } from '@memoflow/cloud-auth-contracts';
import type { GoalClientPort } from '@memoflow/goal-client';
import type { LabelClientPort } from '@memoflow/label-contracts';
import type { NotificationClientPort } from '@memoflow/notification-client';
import type { GoalKnowledgeClientPort } from '@memoflow/relation-contracts';
import type { RepositoryClientPort } from '@memoflow/repository-client';
import type { RoutineClientPort } from '@memoflow/routine-client';
import type { ScheduleClientPort } from '@memoflow/schedule-client';
import type { SettingClientPort } from '@memoflow/setting-client';
import type { TaskClientPort } from '@memoflow/task-client';
import type { DataPortabilityClientPort } from '@memoflow/data-portability-contracts';
import type {
  DesktopPerformancePatch,
  DesktopPerformanceSnapshot,
  DesktopPerformanceUpdate,
  DesktopStartupPatch,
  DesktopStartupSnapshot,
  DesktopStartupUpdate,
  DesktopSyncSnapshotDTO,
  DesktopUpdateDiagnosticsDTO,
  DesktopUpdateSnapshotDTO,
  MobilePairingGrantDTO,
  MobilePairingInviteDTO,
  MobilePairingRevokeAllResultDTO,
  MobilePairingRevokeGrantResultDTO,
  MobilePairingStatusDTO,
} from '@memoflow/desktop-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import type { Component } from 'vue';

// ── Service Interfaces (structural, no private members) ──
// Residual 927: I*Service = *ClientPort intentional DI facade keep-boundary
// (InjectionKey naming surface; not a second interface body dual to force-merge).

export type IAccountService = AccountClientPort;
export type IAuthService = CloudAuthClientPort;
export type IGoalService = GoalClientPort;
export type ILabelService = LabelClientPort;
export type ITaskService = TaskClientPort;
export type IScheduleService = ScheduleClientPort;
export type IRepositoryService = RepositoryClientPort;
export type IRoutineService = RoutineClientPort;
export type INotificationService = NotificationClientPort;
export type IGoalKnowledgeService = GoalKnowledgeClientPort;
export type ISettingService = SettingClientPort;
export type IDataPortabilityService = DataPortabilityClientPort;
export type IAIClient = AIClientPort;
/** BYOA-native open-chat execution/history seam; separate from the legacy AI facade. */
export type IAssistantRuntimeService = AssistantRuntimeClient;
/** Durable cross-runtime token/cost projection by conversation or workflow run. */
export type IRuntimeUsageService = RuntimeUsageClient;
/** BYOA-native durable Workflow seam for goal/task/knowledge product workflows. */
export type IWorkflowRuntimeService = WorkflowRuntimeClient;

/**
 * Host-neutral Desktop Update capability exposed to shared Vue UI.
 *
 * The port deliberately contains no Electron bridge, updater provider, feed,
 * file-system, or mutable updater configuration concepts. Web hosts may omit
 * this capability entirely; Desktop provides the IPC-backed adapter.
 */
export interface DesktopUpdateService {
  getDiagnostics(): Promise<Result<DesktopUpdateDiagnosticsDTO>>;
  getSnapshot(): Promise<Result<DesktopUpdateSnapshotDTO>>;
  check(): Promise<Result<DesktopUpdateSnapshotDTO>>;
  restartAndInstall(): Promise<Result<DesktopUpdateSnapshotDTO>>;
  subscribe(listener: (snapshot: DesktopUpdateSnapshotDTO) => void): () => void;
}

/**
 * Host-neutral sync status capability exposed to the shell (Issue #874).
 * Web hosts omit it; Desktop provides the IPC-backed adapter.
 */
export interface DesktopSyncStatusService {
  getSnapshot(): Promise<Result<DesktopSyncSnapshotDTO>>;
  syncNow(): Promise<Result<DesktopSyncSnapshotDTO>>;
  subscribe(listener: (snapshot: DesktopSyncSnapshotDTO) => void): () => void;
}

// ── Module Capsules (UI Redesign V2 shell) ──
/**
 * A top-level business module surfaced as a capsule in the V2 shell's
 * WindowHeader. Clicking a capsule opens (or activates) that module's
 * business panel tab.
 *
 * Replaced the grouped `NavigationItem` sidebar model of the V1 shell
 * (removed with `MainLayout.vue` in the S1 switch commit). Hosts override
 * via `MODULE_CAPSULES_KEY` to add/remove/reorder capsules.
 *
 * @see docs/UI_REDESIGN_V2_PLAN.md §2.1, §5
 */
export interface ModuleCapsule {
  /** Stable module id, e.g. 'goal' | 'task' | 'note' | 'schedule' | 'notification'. */
  id: string;
  /** i18n key for the capsule label (e.g. 'nav.capsule.goal'). */
  title: string;
  /** Icon component (@lucide/vue). */
  icon: Component;
  /** Landing route opened in the business panel when the capsule is entered. */
  route: string;
  /** Preferred quick-workspace width for the capsule popover. */
  previewSize?: 'compact' | 'default' | 'wide';
  /**
   * Semantic token naming the source of a numeric badge (e.g.
   * 'notification.attention'). Resolved by the shell; unresolved tokens render
   * no badge. S1 wires only the notification attention source.
   */
  badgeSource?: string;
}

/**
 * A host-supplied business navigation entry (desktop plugin pages).
 *
 * The shell renders these next to the built-in module capsules; their source
 * owns loading and lifecycle, so an empty list simply means "no entries".
 */
export interface PluginNavEntry {
  /** Stable entry id (plugin id + page id). */
  id: string;
  /** Entry text, already resolved from the plugin's page contribution. */
  label: string;
  /** In-app route opened when the entry is clicked. */
  route: string;
}

/** Device-local startup and window settings capability. */
export interface DesktopStartupService {
  get(): Promise<Result<DesktopStartupSnapshot>>;
  update(patch: DesktopStartupPatch): Promise<Result<DesktopStartupUpdate>>;
  subscribe(listener: (snapshot: DesktopStartupSnapshot) => void): () => void;
}

/** Device-local memory policy capability. */
export interface DesktopPerformanceService {
  get(): Promise<Result<DesktopPerformanceSnapshot>>;
  update(patch: DesktopPerformancePatch): Promise<Result<DesktopPerformanceUpdate>>;
  subscribe(listener: (snapshot: DesktopPerformanceSnapshot) => void): () => void;
}

/** Desktop LAN mobile-pairing control capability (#1690 B2-a2). */
export interface MobilePairingService {
  getStatus(profileId: string): Promise<Result<MobilePairingStatusDTO>>;
  setRemoteAccess(profileId: string, enabled: boolean): Promise<Result<MobilePairingStatusDTO>>;
  createInvite(profileId: string): Promise<Result<MobilePairingInviteDTO>>;
  listGrants(profileId: string): Promise<Result<MobilePairingGrantDTO[]>>;
  revokeGrant(
    profileId: string,
    grantId: string,
  ): Promise<Result<MobilePairingRevokeGrantResultDTO>>;
  revokeAll(profileId: string): Promise<Result<MobilePairingRevokeAllResultDTO>>;
  subscribe(listener: (status: MobilePairingStatusDTO) => void): () => void;
}
