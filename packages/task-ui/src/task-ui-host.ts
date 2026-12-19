import { inject, type Component, type InjectionKey, type Ref, type ShallowRef } from 'vue';
import type { QueryClient } from '@tanstack/vue-query';
import type { Ymd } from '@memoflow/shared-primitives';
import type {
  PanelSurfaceStatus,
  PlatformLabelCatalog,
  PlatformLabelOption,
  PlatformRendererHost,
} from '@memoflow/ui-host-contracts';
import type { TaskClientPort } from '@memoflow/task-client';
import type { LabelClientDTO } from '@memoflow/label-contracts';
import type { Result } from '@memoflow/transport-contracts/result';
import type {
  GetGoalAggregateRes,
  GoalClientDTO,
  GoalSystemView,
  KeyResultClientDTO,
  QueryGoalsRes,
} from '@memoflow/goal-contracts';

/** Minimal desktop auth invoke surface (mirrors app-vue DesktopAuthApi). */
export interface TaskUiDesktopAuthApi {
  invoke?: (channel: string, ...args: unknown[]) => Promise<unknown>;
}

/** Result error shape consumed by the error helpers (may be absent). */
export type TaskUiResultErrorLike =
  | {
      code?: string | null;
      message?: string;
      status?: number;
    }
  | null
  | undefined;

export type TaskUiTranslateFn = (key: string, params?: Record<string, unknown>) => string;

/** Options accepted by the task-plan cache-key canonicalizer. */
export interface TaskUiCanonicalTaskPlanListQuery {
  page: number;
  limit: number;
  status?: string[];
  goalId?: string;
  keyResultId?: string;
  labelIdsAll?: string[];
  outcome?: string[];
  archiveState?: string;
}
export type TaskUiTaskPlanListQueryInput = Partial<TaskUiCanonicalTaskPlanListQuery>;

/** Frozen query-key factories (structural mirror of platform/server-state/query-keys). */
export interface TaskUiTaskPlanQueryKeys {
  all: readonly string[];
  identity(identityScope: string): readonly unknown[];
  lists(identityScope: string): readonly unknown[];
  list(identityScope: string, query: TaskUiCanonicalTaskPlanListQuery): readonly unknown[];
  details(identityScope: string): readonly unknown[];
  detail(identityScope: string, id: string): readonly unknown[];
  workspace(identityScope: string, id: string, recentLimit?: number): readonly unknown[];
}
export interface TaskUiTaskOccurrenceQueryKeys {
  all: readonly string[];
  identity(identityScope: string): readonly unknown[];
  detail(identityScope: string, id: string): readonly unknown[];
  ranges(identityScope: string): readonly unknown[];
  range(
    identityScope: string,
    start: number,
    end: number,
    includeOverdueOpen?: boolean,
  ): readonly unknown[];
}

/** Task-owned invalidation intent accepted by the renderer dispatcher. */
export interface TaskUiTaskPlanInvalidation {
  target: 'task-plan' | 'task-occurrence';
  identityScope: string;
  source: 'mutation' | 'powersync' | 'reconnect';
  projection?: 'all' | 'lists' | 'details';
  entityId?: string;
  dedupeKey?: string;
}

export interface TaskUiInvalidationDispatcher {
  invalidate(intent: TaskUiTaskPlanInvalidation): Promise<void>;
  subscribe(listener: (event: { target: string; identityScope: string }) => void): () => void;
  clearIdentity(identityScope: string): void;
}

/** Renderer-owned server-state runtime. */
export interface TaskUiServerStateRuntime {
  queryClient: QueryClient;
  dispatcher: TaskUiInvalidationDispatcher;
  dispose(): void;
  clearIdentity(identityScope: string): void;
}

/** Label option projection; single declaration lives in the platform contract. */
export type TaskUiLabelOption = PlatformLabelOption;

export interface TaskUiMenuAction {
  key: string;
  testId?: string;
  label: string;
  icon?: Component;
  shortcut?: string;
  destructive?: boolean;
  disabled?: boolean;
  separator?: boolean;
  handler: () => void;
}

export interface TaskUiDialogDraftStore {
  scope: Ref<string | null> | null;
  load<T>(key: string): T | null;
  save<T>(key: string, value: T): void;
  clear(key: string): void;
}

export type TaskUiPanelSurfaceStatus = PanelSurfaceStatus;

/**
 * Task-native edit session surface. The concrete session shape lives with the
 * Task module; the shell only tracks placement by full route path.
 */
export interface TaskUiNativeSurfaceHost<Session> {
  openCreate(): Promise<Session>;
  locate(): Session | null;
  register(fullPath: string, session: Session): () => void;
}

/**
 * Goal-binding read port (裁决二). The goal-ui public surface exposes no
 * GoalBindingOptionProvider, so the Task renderer owns this DTO-shaped port;
 * app-vue implements it by injecting the real Goal service.
 */
export interface TaskUiGoalBindingPort {
  listGoals(params?: {
    page?: number;
    pageSize?: number;
    query?: string;
    status?: string[];
    systemView?: GoalSystemView;
    labelIdsAll?: string[];
  }): Promise<Result<{ goals: GoalClientDTO[]; pagination: QueryGoalsRes['pagination'] }>>;
  getGoalAggregateView(id: string): Promise<Result<GetGoalAggregateRes>>;
  getGoal(id: string): Promise<Result<GoalClientDTO>>;
  getKeyResults(goalId: string): Promise<Result<{ keyResults: KeyResultClientDTO[] }>>;
}

export interface TaskUiKeyResultCalculationPresentation {
  labelKey: string;
  recordInputKind: 'delta' | 'sample';
  recordPromptLabelKey: string;
}

/**
 * Aliases for the host contract shapes Task surfaces name directly. The host
 * module stays the single import surface for the package.
 */
export type LabelPickerOption = TaskUiLabelOption;
export type MenuAction = TaskUiMenuAction;
export type ServerStateRuntime = TaskUiServerStateRuntime;
export type TaskPlanListQueryInput = TaskUiTaskPlanListQueryInput;

/** Renderer composition dependencies for the Task surfaces. */
export interface TaskUiHost extends PlatformRendererHost {
  // ---- DI keys ----
  TASK_SERVICE_KEY: InjectionKey<TaskClientPort>;
  GOAL_SERVICE_KEY: InjectionKey<TaskUiGoalBindingPort>;
  DESKTOP_AUTH_API_KEY: InjectionKey<TaskUiDesktopAuthApi | undefined>;

  // ---- server-state runtime & keys ----
  SERVER_STATE_RUNTIME_KEY: InjectionKey<TaskUiServerStateRuntime>;
  SERVER_STATE_IDENTITY_SCOPE_KEY: InjectionKey<ShallowRef<string> | Ref<string>>;
  useServerStateRuntime(): TaskUiServerStateRuntime;
  createTestServerStateRuntime(): TaskUiServerStateRuntime;
  taskPlanQueryKeys: TaskUiTaskPlanQueryKeys;
  taskOccurrenceQueryKeys: TaskUiTaskOccurrenceQueryKeys;
  canonicalizeTaskPlanListQuery(
    query?: TaskUiTaskPlanListQueryInput,
  ): TaskUiCanonicalTaskPlanListQuery;
  TASK_TEMPLATE_STALE_TIME_MS: number;
  TASK_OCCURRENCE_STALE_TIME_MS: number;

  // ---- DI & error helpers ----
  executeDesktopAuthenticatedResult<T>(options: {
    operation: () => Promise<Result<T>>;
    logScope: string;
    t?: TaskUiTranslateFn;
    fallbackKey?: string;
    desktopApi?: TaskUiDesktopAuthApi;
    onStart?: () => void | Promise<void>;
    onSuccess?: (data: T) => void | Promise<void>;
    onError?: (error: TaskUiResultErrorLike, translatedMessage: string) => void | Promise<void>;
    onFinally?: () => void | Promise<void>;
  }): Promise<Result<T>>;

  // ---- shell / dialog / i18n ----
  useDialogDraftStore(): TaskUiDialogDraftStore;
  clearDialogDrafts(): void;
  useLabelCatalog(): PlatformLabelCatalog & { labels: Ref<LabelClientDTO[]> };

  // ---- surface status & native registration ----
  useTaskNativeSurfaceRegistration(): TaskUiNativeSurfaceHost<unknown> | null;

  // ---- select / calendar / keyboard ----
  normalizeSelectString(value: unknown): string | null;
  handleCalendarSelect(date: unknown, setter: (value: string) => void): void;

  // ---- product time ----
  getProductTodayYmd(): Ymd;
  formatProductDate(value: number | string | Date | null | undefined, empty?: string): string;
  formatProductYmd(value: Ymd | null | undefined, empty?: string): string;
  startOfDayMs(ms: number): number;
  endOfDayMs(ms: number): number;
  isSameDayMs(a: number, b: number): boolean;
  isTodayMs(ms: number): boolean;

  // ---- goal binding port (裁决二) ----
  getKeyResultCalculationLabel(method: string, t?: TaskUiTranslateFn): string;
  getKeyResultRecordPromptLabel(method: string, t?: TaskUiTranslateFn): string;
  KEY_RESULT_CALCULATION_PRESENTATION: Record<string, TaskUiKeyResultCalculationPresentation>;

  // ---- shared components ----
  components: Record<
    | 'ActionableWrapper'
    | 'AppEmptyState'
    | 'CapsulePreviewFooter'
    | 'CapsulePreviewHeader'
    | 'CapsulePreviewShell'
    | 'CapsulePreviewState'
    | 'GoalRecordComposerSurface'
    | 'LabelCommandPanel'
    | 'LabelFilterPopover'
    | 'LabelPicker'
    | 'ModuleHeader'
    | 'ProductAutoTextarea'
    | 'ProductDatePicker'
    | 'ProductDateTimePicker'
    | 'ProductDialogShell'
    | 'ProductEditorFrame'
    | 'ProductEntityIdentity'
    | 'ProductInlineValidation'
    | 'ProductMetadataRow'
    | 'ProductMoreProperties'
    | 'ProductPropertyChip'
    | 'ProductSingleSelectFilter'
    | 'ProductSurfaceHeader'
    | 'ResponsivePrimaryAction',
    Component
  >;
}

/**
 * Narrow host port consumed by the pure presentation helpers.
 *
 * These helpers run outside any component setup scope (plain module functions),
 * so the resolved host is handed to them explicitly instead of read from a
 * module-level mutable singleton (#1677 决策 2).
 */
export type TaskUiProductTimePort = Pick<
  TaskUiHost,
  | 'getProductTodayYmd'
  | 'formatProductDate'
  | 'formatProductDateTime'
  | 'formatProductYmd'
  | 'isSameDayMs'
>;

/**
 * Scoped injection key for the Task renderer host (#1677 决策 2).
 *
 * The host is provided once by the renderer composition root (`app-vue`) and
 * resolved through Vue's provide/inject tree. No module-level mutable singleton
 * is bound any more, so multiple renderer instances and unit tests each own an
 * isolated host.
 */
export const TASK_UI_HOST_KEY: InjectionKey<TaskUiHost> = Symbol('TaskUiHost');

/** Resolve the provided Task host; throws when mounted outside the composition root. */
export function useTaskUiHost(): TaskUiHost {
  const host = inject(TASK_UI_HOST_KEY, null);
  if (!host) {
    throw new Error(
      'TaskUiHost is not provided. Provide it via TASK_UI_HOST_KEY in the renderer composition root.',
    );
  }
  return host;
}
