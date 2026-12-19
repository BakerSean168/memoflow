/**
 * Offline Task client adapter for the bundled Capacitor shell (#1688 M1-B).
 *
 * Implements the existing `TaskClientPort` over the shared Task application
 * module (PowerSync repositories + canonical use cases) instead of HTTP, so the
 * existing Vue task UI reads/writes the local SQLite database without a second
 * domain implementation. Response normalization is the standard
 * `TaskClientService`.
 */
import type { Context } from '@memoflow/transport-contracts';
import { error, isOk, ok, type Result } from '@memoflow/transport-contracts/result';
import type {
  CreateTaskPlanRes,
  TaskOccurrenceClientDTO,
  TaskOccurrenceStatus,
  TaskPlanClientDTO,
} from '@memoflow/task-contracts';
import type { GetTaskWorkspaceReq, TaskPlanWorkspace } from '@memoflow/task-workspace-contracts';
import { GetTaskWorkspaceReqSchema, TaskPlanWorkspaceSchema } from '@memoflow/task-workspace-contracts';
import {
  createTaskClientService,
  type ITaskOccurrenceApiClient,
  type ITaskPlanApiClient,
  type TaskClientPort,
} from '@memoflow/task-client';
import {
  TaskOccurrenceController,
  TaskPlanController,
  createTaskTransportHandlers,
  type ITaskOccurrenceRepository,
  type ITaskPlanRepository,
  type TaskModuleInstance,
} from '@memoflow/task/mobile';
import type { UserTimeContextPort } from '@memoflow/time';

export interface OfflineTaskClientDependencies {
  readonly instance: TaskModuleInstance;
  readonly planRepository: ITaskPlanRepository;
  readonly occurrenceRepository: ITaskOccurrenceRepository;
  readonly userTimeContextPort: UserTimeContextPort;
  readonly getIdentityId: () => string;
  readonly onMutation?: () => void;
}

function contextFor(identityId: string): Context {
  return { identityId } as Context;
}

function mapVoid(result: Result<null>): Result<void> {
  return isOk(result) ? ok(undefined) : result;
}

function mapNullableOccurrence(
  result: Result<TaskOccurrenceClientDTO | null>,
): Result<TaskOccurrenceClientDTO> {
  if (!result.ok) return result;
  if (!result.data) return error('NOT_FOUND', 'Task occurrence not found');
  return ok(result.data);
}

function mapNullablePlan(
  result: Result<TaskPlanClientDTO | null>,
): Result<TaskPlanClientDTO | null> {
  return result;
}

export function createOfflineTaskClient(dependencies: OfflineTaskClientDependencies): TaskClientPort {
  const handlers = createTaskTransportHandlers(dependencies.instance.api);
  const planController = new TaskPlanController(handlers.plan);
  const occurrenceController = new TaskOccurrenceController(handlers.occurrence);

  const requireIdentity = (): string | null => {
    const identityId = dependencies.getIdentityId();
    return identityId ? identityId : null;
  };

  const withIdentity = async <T>(
    work: (identityId: string, context: Context) => Promise<Result<T>>,
  ): Promise<Result<T>> => {
    const identityId = requireIdentity();
    if (!identityId) return error('UNAUTHORIZED', 'No active identity for offline Task access');
    return work(identityId, contextFor(identityId));
  };

  const afterMutation = () => {
    dependencies.onMutation?.();
  };

  const planAdapter: ITaskPlanApiClient = {
    async getWorkspace(planId: string, request?: GetTaskWorkspaceReq) {
      return withIdentity(async (identityId, context) => {
        const parsed = GetTaskWorkspaceReqSchema.parse(request ?? {});
        const plan = await dependencies.planRepository.findByIdForIdentity(identityId, planId);
        if (!plan) return error('NOT_FOUND', `Task plan not found: ${planId}`);
        const timeContext = await dependencies.userTimeContextPort.getUserTimeContext(identityId);
        const [counts, recent] = await Promise.all([
          dependencies.occurrenceRepository.getStatusCountsForPlan(planId, identityId),
          dependencies.occurrenceRepository.findRecentByPlan(
            planId,
            identityId,
            parsed.recentLimit,
          ),
        ]);
        const planDto = plan.toClientDTOAt(timeContext, false, Date.now());
        const goalBinding = plan.goalBinding?.toDTO() ?? null;
        const actionableTotal = counts.total - counts.missed - counts.skipped;
        const workspace = TaskPlanWorkspaceSchema.parse({
          plan: planDto,
          labels: planDto.labels,
          goalContext: goalBinding
            ? {
                availability: 'Unavailable' as const,
                goalId: String(goalBinding.goalId),
                keyResultId: goalBinding.keyResultId
                  ? String(goalBinding.keyResultId)
                  : null,
                goal: null,
                keyResult: null,
              }
            : null,
          occurrenceSummary: {
            ...counts,
            completionRate: actionableTotal
              ? Math.round((counts.completed / actionableTotal) * 100)
              : 0,
          },
          recentOccurrences: recent.map((occurrence) =>
            occurrence.toClientDTOAt(timeContext, Date.now()),
          ),
          linkedNotes: [],
        });
        void context;
        return ok(workspace as TaskPlanWorkspace);
      });
    },
    createTaskPlan(request) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.createPlan(request, context);
        if (result.ok) afterMutation();
        return result as Result<CreateTaskPlanRes>;
      });
    },
    getTaskPlans(params) {
      return withIdentity((identityId, context) =>
        planController.listPlans(params as never, { ...context, identityId }),
      );
    },
    async getTaskPlanById(id: string) {
      return withIdentity((_identityId, context) => planController.getPlan(id, context));
    },
    async updateTaskPlan(id, request) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.updatePlan(id, request, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    async deleteTaskPlan(id) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.deletePlan(id, context);
        if (result.ok) afterMutation();
        return mapVoid(result);
      });
    },
    async activateTaskPlan(id) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.activatePlan(id, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    async pauseTaskPlan(id) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.pausePlan(id, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    async archiveTaskPlan(id) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.archivePlan(id, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    async abandonTaskPlan(id, request) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.abandonPlan(id, request ?? {}, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    generateOccurrences(planId, request) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.generateOccurrences(planId, request, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    getOccurrencesByDateRange(planId, query) {
      return withIdentity((_identityId, context) =>
        planController.getOccurrencesByPlan(planId, context, query),
      );
    },
    bindToGoal(planId, request) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.bindToGoal(planId, request, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    async unbindFromGoal(planId) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.unbindFromGoal(planId, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
  };

  const occurrenceAdapter: ITaskOccurrenceApiClient = {
    getTaskOccurrences(params) {
      return withIdentity((identityId) =>
        occurrenceController.listOccurrences(identityId, {
          ...(params?.planId ? { planId: params.planId } : {}),
          ...(params?.status ? { status: params.status as TaskOccurrenceStatus } : {}),
        }),
      );
    },
    getTaskOccurrencesByDateRange(request) {
      return withIdentity((identityId) =>
        occurrenceController.getOccurrencesByDateRange(identityId, request),
      );
    },
    async getTaskOccurrenceById(id) {
      return withIdentity(async (_identityId, context) =>
        mapNullableOccurrence(await occurrenceController.getOccurrence(id, context)),
      );
    },
    async deleteTaskOccurrence(id) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.deleteOccurrence(id, context);
        if (result.ok) afterMutation();
        return mapVoid(result);
      });
    },
    async startTaskOccurrence(id) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.startOccurrence(id, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    async completeTaskOccurrence(id, request) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.completeOccurrence(id, request ?? {}, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    async uncompleteTaskOccurrence(id) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.uncompleteOccurrence(id, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    async skipTaskOccurrence(id, request) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.skipOccurrence(id, request ?? {}, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    async markTaskOccurrenceMissed(id, request) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.markOccurrenceMissed(id, request ?? {}, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    async rescheduleTaskOccurrence(id, request) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.rescheduleOccurrence(id, request, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    async setTaskOccurrenceChecklistItem(id, request) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.setOccurrenceChecklistItem(id, request, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
  };

  void mapNullablePlan;
  void requireIdentity;
  return createTaskClientService(planAdapter, occurrenceAdapter);
}
