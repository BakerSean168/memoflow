/**
 * Offline Task client adapter for the bundled Capacitor shell (#1688 M1-B).
 *
 * Implements the existing TaskClientPort shape over the shared Task application
 * module (PowerSync repositories + canonical use cases) instead of HTTP, so the
 * existing Vue task UI reads/writes the local SQLite database without a second
 * domain implementation.
 */
import type { ExecutionContext } from '@memoflow/transport-contracts';
import { error, isOk, ok, type Result } from '@memoflow/transport-contracts/result';
import {
  TaskGoalProgressConfigurationSchema,
  type CreateTaskPlanReq,
  type TaskOccurrenceClientDTO,
  type TaskOccurrenceStatus,
  type TaskPlanClientDTO,
  type ListTaskPlanFilters,
} from '@memoflow/task-contracts';
import type { GetTaskWorkspaceReq, TaskPlanWorkspace } from '@memoflow/task-workspace-contracts';
import {
  GetTaskWorkspaceReqSchema,
  TaskPlanWorkspaceSchema,
} from '@memoflow/task-workspace-contracts';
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

/**
 * The bundled offline shell is an in-process entry without an HTTP/IPC
 * transport, so it builds the canonical system context instead of casting an
 * identity-only object into the transport contract.
 */
function contextFor(identityId: string): ExecutionContext {
  const requestId = crypto.randomUUID();
  return {
    requestId,
    traceId: requestId,
    startedAt: Date.now(),
    source: 'system',
    identityId,
  };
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

function normalizeTaskPlanDTO(dto: TaskPlanClientDTO): TaskPlanClientDTO {
  if (!dto.goalBinding) return dto;
  return {
    ...dto,
    goalBinding: {
      ...dto.goalBinding,
      ...TaskGoalProgressConfigurationSchema.parse(dto.goalBinding),
    },
  };
}

async function mapPlan(
  work: () => Promise<Result<TaskPlanClientDTO>>,
): Promise<Result<TaskPlanClientDTO>> {
  const result = await work();
  if (!result.ok) return result;
  return ok(normalizeTaskPlanDTO(result.data));
}

export function createOfflineTaskClient(dependencies: OfflineTaskClientDependencies) {
  const handlers = createTaskTransportHandlers(dependencies.instance.api);
  const planController = new TaskPlanController(handlers.plan);
  const occurrenceController = new TaskOccurrenceController(handlers.occurrence);

  const withIdentity = async <T>(
    work: (identityId: string, context: ExecutionContext) => Promise<Result<T>>,
  ): Promise<Result<T>> => {
    const identityId = dependencies.getIdentityId();
    if (!identityId) return error('UNAUTHORIZED', 'No active identity for offline Task access');
    return work(identityId, contextFor(identityId));
  };

  const afterMutation = () => {
    dependencies.onMutation?.();
  };

  return {
    async getWorkspace(planId: string, request?: GetTaskWorkspaceReq) {
      return withIdentity(async (identityId) => {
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
                keyResultId: goalBinding.keyResultId ? String(goalBinding.keyResultId) : null,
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
        return ok(workspace as TaskPlanWorkspace);
      });
    },
    async createPlan(request: CreateTaskPlanReq) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.createPlan(request, context);
        if (!result.ok) return result;
        afterMutation();
        return ok({
          plan: normalizeTaskPlanDTO(result.data.plan),
          occurrenceCount: result.data.occurrenceCount,
          todayOccurrenceCreated: result.data.todayOccurrenceCreated,
        });
      });
    },
    listPlans(params?: ListTaskPlanFilters & { page?: number; limit?: number }) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.listPlans(params as never, context);
        if (!result.ok) return result;
        return ok({
          plans: result.data.plans.map(normalizeTaskPlanDTO),
          total: result.data.total,
        });
      });
    },
    async getPlan(id: string) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.getPlan(id, context);
        if (!result.ok) return result;
        if (!result.data) return error('NOT_FOUND', 'Task plan not found');
        return ok(normalizeTaskPlanDTO(result.data));
      });
    },
    updatePlan(id: string, request: Parameters<TaskPlanController['updatePlan']>[1]) {
      return withIdentity(async (_identityId, context) => {
        const result = await mapPlan(() => planController.updatePlan(id, request, context));
        if (result.ok) afterMutation();
        return result;
      });
    },
    async deletePlan(id: string) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.deletePlan(id, context);
        if (result.ok) afterMutation();
        return mapVoid(result);
      });
    },
    activatePlan(id: string) {
      return withIdentity(async (_identityId, context) => {
        const result = await mapPlan(() => planController.activatePlan(id, context));
        if (result.ok) afterMutation();
        return result;
      });
    },
    pausePlan(id: string) {
      return withIdentity(async (_identityId, context) => {
        const result = await mapPlan(() => planController.pausePlan(id, context));
        if (result.ok) afterMutation();
        return result;
      });
    },
    archivePlan(id: string) {
      return withIdentity(async (_identityId, context) => {
        const result = await mapPlan(() => planController.archivePlan(id, context));
        if (result.ok) afterMutation();
        return result;
      });
    },
    abandonPlan(id: string, request: Parameters<TaskPlanController['abandonPlan']>[1]) {
      return withIdentity(async (_identityId, context) => {
        const result = await mapPlan(() => planController.abandonPlan(id, request ?? {}, context));
        if (result.ok) afterMutation();
        return result;
      });
    },
    generateOccurrences(
      planId: string,
      request: Parameters<TaskPlanController['generateOccurrences']>[1],
    ) {
      return withIdentity(async (_identityId, context) => {
        const result = await planController.generateOccurrences(planId, request, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    getOccurrencesByDateRange(planId: string, from: number, to: number) {
      return withIdentity((_identityId, context) =>
        planController.getOccurrencesByPlan(planId, context, { from, to }),
      );
    },
    bindToGoal(planId: string, request: Parameters<TaskPlanController['bindToGoal']>[1]) {
      return withIdentity(async (_identityId, context) => {
        const result = await mapPlan(() => planController.bindToGoal(planId, request, context));
        if (result.ok) afterMutation();
        return result;
      });
    },
    unbindFromGoal(planId: string) {
      return withIdentity(async (_identityId, context) => {
        const result = await mapPlan(() => planController.unbindFromGoal(planId, context));
        if (result.ok) afterMutation();
        return result;
      });
    },
    listOccurrences(params?: { page?: number; limit?: number; planId?: string; status?: string }) {
      return withIdentity((identityId) =>
        occurrenceController.listOccurrences(identityId, {
          ...(params?.planId ? { planId: params.planId } : {}),
          ...(params?.status ? { status: params.status as TaskOccurrenceStatus } : {}),
        }),
      );
    },
    listOccurrencesByDateRange(
      from: number,
      to: number,
      options: { includeOverdueOpen?: boolean } = {},
    ) {
      return withIdentity((identityId) =>
        occurrenceController.getOccurrencesByDateRange(identityId, {
          startDate: from,
          endDate: to,
          includeOverdueOpen: options.includeOverdueOpen ?? false,
        }),
      );
    },
    getOccurrence(id: string) {
      return withIdentity(async (_identityId, context) =>
        mapNullableOccurrence(await occurrenceController.getOccurrence(id, context)),
      );
    },
    deleteOccurrence(id: string) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.deleteOccurrence(id, context);
        if (result.ok) afterMutation();
        return mapVoid(result);
      });
    },
    startOccurrence(id: string) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.startOccurrence(id, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    completeOccurrence(
      id: string,
      request?: Parameters<TaskOccurrenceController['completeOccurrence']>[1],
    ) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.completeOccurrence(id, request ?? {}, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    uncompleteOccurrence(id: string) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.uncompleteOccurrence(id, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    skipOccurrence(
      id: string,
      request?: Parameters<TaskOccurrenceController['skipOccurrence']>[1],
    ) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.skipOccurrence(id, request ?? {}, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    markOccurrenceMissed(
      id: string,
      request?: Parameters<TaskOccurrenceController['markOccurrenceMissed']>[1],
    ) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.markOccurrenceMissed(id, request ?? {}, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    rescheduleOccurrence(
      id: string,
      request: Parameters<TaskOccurrenceController['rescheduleOccurrence']>[1],
    ) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.rescheduleOccurrence(id, request, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
    setOccurrenceChecklistItem(
      id: string,
      request: Parameters<TaskOccurrenceController['setOccurrenceChecklistItem']>[1],
    ) {
      return withIdentity(async (_identityId, context) => {
        const result = await occurrenceController.setOccurrenceChecklistItem(id, request, context);
        if (result.ok) afterMutation();
        return result;
      });
    },
  };
}
