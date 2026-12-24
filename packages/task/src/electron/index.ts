/**
 * Task Electron Transport Module Factory
 * 任务 Electron 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `TaskModuleInstance` onto Electron's
 * `ipcMain` and owns that module instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `TaskModuleInstance` 挂到 Electron 的 `ipcMain` 上，
 * 并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/desktop) is responsible for composition: it selects the
 * PowerSync adapters, builds repositories, runtime contributions (including the
 * outbox runtime when a goal-progress handler is supplied) and the schedule
 * projection runtime, calls `createTaskModule(...)`, and passes the resulting
 * module instance in through `TaskElectronModuleOptions`. This factory never reads
 * `context.db`, never constructs repositories/use cases, and never starts a
 * runtime adapter.
 *
 * 宿主（apps/desktop）负责组合：选择 PowerSync 适配器、构建 repository、
 * runtime contribution（提供 goal-progress handler 时含 outbox runtime）
 * 与 schedule projection runtime、调用 `createTaskModule(...)`，再把组装结果
 * 通过 `TaskElectronModuleOptions` 传入。本工厂不读取 `context.db`，
 * 不创建 repository/use case，也不启动任何 runtime adapter。
 *
 * `moduleInstance.api` is the HTTP/IPC-shared application seam
 * (`TaskApplicationPort`). Both the Express API transport and this Electron IPC
 * transport consume the same port, so behaviour parity across hosts is
 * guaranteed by construction.
 *
 * `moduleInstance.api` 是 HTTP/IPC 共用的应用 seam（`TaskApplicationPort`）。
 * Express API 传输层与本 Electron IPC 传输层消费同一个 port，
 * 从而从构造上保证跨宿主行为一致。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` installs every IPC handler
 * BEFORE awaiting `instance.start()` (a handler-build failure leaves no runtime
 * side effects), rolls back exactly the channels installed by THIS call on any
 * failure, disposes the instance (best-effort, logged) and rethrows the
 * ORIGINAL error; `destroy()` removes all task channels, then awaits
 * `instance.dispose()` — idempotent, with the state flipped to `disposed`
 * before dispose runs.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 先注册全部 IPC handler 再 await `instance.start()`（handler
 * 注册失败不会留下 runtime 副作用），任何失败都会逆向移除本次已安装的通道、
 * best-effort dispose 实例（记录日志）并重新抛出原始错误；destroy() 先移除全部
 * 任务通道，再 await `instance.dispose()`——幂等，且在 dispose 之前已把状态置为
 * `disposed`。
 */

import { ipcMain } from 'electron';
import { ok } from '@memoflow/transport-contracts/result';
import { TaskChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import { withAuthenticatedValidation, withAuthenticatedValue } from './authenticated-ipc';
import {
  createDomainApiModule,
  createIpcChannelRegistry,
  registerValidatedIpcChannel,
  type IpcChannelRegistry,
  type IpcListener,
} from '@memoflow/host-runtime/electron-ipc';
import {
  AbandonTaskPlanInvocationSchema,
  BindTaskToGoalInvocationSchema,
  CompleteTaskOccurrenceInvocationSchema,
  CreateTaskPlanSchema,
  GenerateOccurrencesInvocationSchema,
  ListTaskPlanFiltersSchema,
  GetTaskOccurrencesByRangeSchema,
  MarkTaskOccurrenceMissedInvocationSchema,
  RescheduleTaskOccurrenceInvocationSchema,
  SetTaskOccurrenceChecklistItemInvocationSchema,
  SkipTaskOccurrenceInvocationSchema,
  TaskOccurrenceIdCommandInvocationSchema,
  TaskPlanIdCommandInvocationSchema,
  UpdateTaskPlanInvocationSchema,
} from '@memoflow/task-contracts';
import { createLogger } from '@memoflow/utils/logger';
import type { TaskModuleInstance } from '../server/infrastructure';
import { createTaskTransportHandlers } from '../server/transport';
import { TaskOccurrenceController } from '../server/transport/task-occurrence.controller';
import { TaskPlanController } from '../server/transport/task-plan.controller';

const logger = createLogger('TaskElectron');
const allChannels = Object.values(TaskChannels);

function normalizeTemplateListParams(params: Record<string, unknown> | undefined) {
  const status = params?.status;

  return {
    ...(params ?? {}),
    status: Array.isArray(status) ? status : typeof status === 'string' ? [status] : undefined,
    outcome: typeof params?.outcome === 'string' ? [params.outcome] : params?.outcome,
  };
}

/**
 * Task Electron module handle.
 * 任务 Electron 模块 handle。
 *
 * Structurally compatible with `IElectronModule` from
 * `@memoflow/desktop-contracts`, but defined locally so this seam stays
 * host-shaped: the factory returns it already bound to one occurrence.
 *
 * 与 `@memoflow/desktop-contracts` 的 `IElectronModule` 结构兼容，
 * 但在本地定义，使该 seam 保持宿主形状：工厂返回时已绑定到单个实例。
 */
export interface TaskElectronModuleDef {
  readonly name: string;
  register(context: IElectronModuleContext): Promise<void>;
  destroy(): Promise<void>;
}

/**
 * Options carrying the already-assembled task occurrence.
 * 携带已装配任务模块实例的选项。
 */
export interface TaskElectronModuleOptions {
  readonly instance: TaskModuleInstance;
}

/**
 * Creates the task Electron transport module handle.
 * 创建任务 Electron 传输模块 handle。
 *
 * Turns an already-assembled `TaskModuleInstance` into an
 * `IElectronModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers IPC channels and owns start/dispose
 * lifecycle. IPC channel names, payload schemas, controller methods and
 * response envelopes are unchanged — see the handler registrations below.
 *
 * 把已装配的 `TaskModuleInstance` 变成兼容 `IElectronModule` 的 handle。
 * 该 handle 是传输适配器而非组合根：只注册 IPC 通道并托管 start/dispose
 * 生命周期。IPC 通道名、payload schema、controller 方法与响应信封均保持不变——
 * 见下方各 handler 注册。
 *
 * @param options - Options carrying the assembled task module instance.
 * @returns An IElectronModule-compatible handle bound to the module instance.
 */
export function createTaskElectronModule(
  options: TaskElectronModuleOptions,
): TaskElectronModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createTaskElectronModule requires options.instance');
  }
  // Created lazily per register() call so each handle owns exactly the
  // channels it installed.
  let registry: IpcChannelRegistry | null = null;

  return createDomainApiModule<IElectronModuleContext>({
    name: 'Task',
    errorLabel: 'TaskElectronModule',
    instance: options.instance,
    async register(ctx) {
      const channels = createIpcChannelRegistry(ipcMain);
      registry = channels;
      /**
       * Registers an object-payload IPC channel with adapter-owned validation
       * through the shared `registerValidatedIpcChannel` helper.
       * 通过共享 `registerValidatedIpcChannel` 助手注册带 adapter 校验的
       * object-payload IPC 通道。
       */
      const registerValidatedChannel = <TInput>(
        channel: string,
        schema: Parameters<typeof registerValidatedIpcChannel<TInput>>[0]['schema'],
        controllerFn: Parameters<typeof registerValidatedIpcChannel<TInput>>[0]['controllerFn'],
        project?: (args: unknown) => unknown,
      ): void => {
        channels.install(channel, () => {
          registerValidatedIpcChannel({
            ipcMain,
            channel,
            schema,
            // `withAuthenticatedValidation` resolves the auth context from the
            // module context (ctx), so the per-package wrapper supplies it here.
            adapter: (schemaArg, controllerFnArg, projectArgs) =>
              withAuthenticatedValidation(ctx, schemaArg, controllerFnArg, projectArgs),
            controllerFn,
            project,
          });
        });
      };
      const registerChannel = (channel: string, handler: IpcListener): void => {
        channels.install(channel, () => {
          ipcMain.handle(channel, handler);
        });
      };

      try {
        const handlers = createTaskTransportHandlers(options.instance.api);
        const templateController = new TaskPlanController(handlers.plan);
        const instanceController = new TaskOccurrenceController(handlers.occurrence);

        // --- Plan channels ---
        registerValidatedChannel(
          TaskChannels.PLAN_LIST,
          ListTaskPlanFiltersSchema,
          (data, requestContext) => templateController.listPlans(data, requestContext),
          (params) =>
            normalizeTemplateListParams(
              params && typeof params === 'object'
                ? (params as Record<string, unknown>)
                : undefined,
            ),
        );
        registerChannel(TaskChannels.PLAN_GET, (_, payload) =>
          withAuthenticatedValue(ctx, async (requestContext) =>
            templateController.getPlan(payload?.id ?? payload, requestContext),
          ),
        );
        registerValidatedChannel(
          TaskChannels.PLAN_CREATE,
          CreateTaskPlanSchema,
          (data, requestContext) => templateController.createPlan(data, requestContext),
          (args) => args,
        );
        registerValidatedChannel(
          TaskChannels.PLAN_UPDATE,
          UpdateTaskPlanInvocationSchema,
          (data, requestContext) =>
            templateController.updatePlan(data.params.id, data.body, requestContext),
          (args) => ({
            params: { id: (args as { id?: string }).id },
            body: (args as { request?: unknown }).request,
          }),
        );
        registerValidatedChannel(
          TaskChannels.PLAN_DELETE,
          TaskPlanIdCommandInvocationSchema,
          async (data, requestContext) => {
            const result = await templateController.deletePlan(data.params.id, requestContext);
            if (!result.ok) return result;
            return ok(null);
          },
          (args) => ({ params: { id: (args as { id?: string }).id ?? (args as string) } }),
        );
        registerValidatedChannel(
          TaskChannels.PLAN_ARCHIVE,
          TaskPlanIdCommandInvocationSchema,
          (data, requestContext) => templateController.archivePlan(data.params.id, requestContext),
          (args) => ({ params: { id: (args as { id?: string }).id ?? (args as string) } }),
        );
        registerValidatedChannel(
          TaskChannels.PLAN_ACTIVATE,
          TaskPlanIdCommandInvocationSchema,
          (data, requestContext) => templateController.activatePlan(data.params.id, requestContext),
          (args) => ({ params: { id: (args as { id?: string }).id ?? (args as string) } }),
        );
        registerValidatedChannel(
          TaskChannels.PLAN_ABANDON,
          AbandonTaskPlanInvocationSchema,
          (data, requestContext) =>
            templateController.abandonPlan(data.params.id, data.body, requestContext),
          (args) => ({
            params: { id: (args as { id?: string }).id },
            body: (args as { request?: unknown }).request,
          }),
        );
        registerValidatedChannel(
          TaskChannels.PLAN_PAUSE,
          TaskPlanIdCommandInvocationSchema,
          (data, requestContext) => templateController.pausePlan(data.params.id, requestContext),
          (args) => ({ params: { id: (args as { id?: string }).id ?? (args as string) } }),
        );
        registerValidatedChannel(
          TaskChannels.PLAN_GENERATE_OCCURRENCES,
          GenerateOccurrencesInvocationSchema,
          (data, requestContext) =>
            templateController.generateOccurrences(data.params.id, data.body, requestContext),
          (args) => ({
            params: { id: (args as { planId?: string }).planId },
            body: (args as { request?: unknown }).request,
          }),
        );
        registerChannel(TaskChannels.PLAN_GET_OCCURRENCES, (_, payload) =>
          withAuthenticatedValue(ctx, async (requestContext) => {
            return templateController.getOccurrencesByPlan(payload?.planId, requestContext, {
              from: payload?.from,
              to: payload?.to,
            });
          }),
        );
        registerValidatedChannel(
          TaskChannels.PLAN_BIND_GOAL,
          BindTaskToGoalInvocationSchema,
          (data, requestContext) =>
            templateController.bindToGoal(data.params.id, data.body, requestContext),
          (args) => ({
            params: { id: (args as { planId?: string }).planId },
            body: (args as { request?: unknown }).request,
          }),
        );
        registerValidatedChannel(
          TaskChannels.PLAN_UNBIND_GOAL,
          TaskPlanIdCommandInvocationSchema,
          (data, requestContext) =>
            templateController.unbindFromGoal(data.params.id, requestContext),
          (args) => ({ params: { id: (args as { planId?: string }).planId } }),
        );

        // --- Occurrence channels ---
        registerChannel(TaskChannels.OCCURRENCE_LIST, (_, params) =>
          withAuthenticatedValue(ctx, async (requestContext) => {
            if (params?.planId) {
              return handlers.occurrence.listByTemplate(params.planId, requestContext.identityId);
            }

            if (params?.status) {
              return handlers.occurrence.listByStatus(requestContext.identityId, params.status);
            }

            return handlers.occurrence.listByAccount(requestContext.identityId);
          }),
        );
        registerValidatedChannel(
          TaskChannels.OCCURRENCE_LIST_BY_DATE_RANGE,
          GetTaskOccurrencesByRangeSchema,
          (data, requestContext) =>
            instanceController.getOccurrencesByDateRange(requestContext.identityId, data),
          (args) => {
            const params =
              args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
            return {
              startDate: params.startDate ?? Date.now(),
              endDate: params.endDate ?? Date.now() + 86400000 * 7,
              includeOverdueOpen: params.includeOverdueOpen ?? false,
            };
          },
        );
        registerChannel(TaskChannels.OCCURRENCE_GET, (_, payload) =>
          withAuthenticatedValue(ctx, async (requestContext) =>
            instanceController.getOccurrence(payload?.id ?? payload, requestContext),
          ),
        );
        registerValidatedChannel(
          TaskChannels.OCCURRENCE_CREATE,
          TaskOccurrenceIdCommandInvocationSchema,
          (data, requestContext) =>
            instanceController.startOccurrence(data.params.id, requestContext),
          (args) => ({ params: { id: (args as { id?: string }).id ?? (args as string) } }),
        );
        registerValidatedChannel(
          TaskChannels.OCCURRENCE_DELETE,
          TaskOccurrenceIdCommandInvocationSchema,
          async (data, requestContext) => {
            const result = await instanceController.deleteOccurrence(
              data.params.id,
              requestContext,
            );
            if (!result.ok) return result;
            return ok(null);
          },
          (args) => ({ params: { id: (args as { id?: string }).id ?? (args as string) } }),
        );
        registerValidatedChannel(
          TaskChannels.OCCURRENCE_COMPLETE,
          CompleteTaskOccurrenceInvocationSchema,
          (data, requestContext) =>
            instanceController.completeOccurrence(data.params.id, data.body, requestContext),
          (args) => ({
            params: { id: (args as { id?: string }).id ?? (args as string) },
            body: (args as { request?: unknown }).request,
          }),
        );
        registerValidatedChannel(
          TaskChannels.OCCURRENCE_UNCOMPLETE,
          TaskOccurrenceIdCommandInvocationSchema,
          (data, requestContext) =>
            instanceController.uncompleteOccurrence(data.params.id, requestContext),
          (args) => ({ params: { id: (args as { id?: string }).id ?? (args as string) } }),
        );
        registerValidatedChannel(
          TaskChannels.OCCURRENCE_SKIP,
          SkipTaskOccurrenceInvocationSchema,
          (data, requestContext) =>
            instanceController.skipOccurrence(data.params.id, data.body, requestContext),
          (args) => ({
            params: { id: (args as { id?: string }).id ?? (args as string) },
            body: (args as { request?: unknown }).request,
          }),
        );
        registerValidatedChannel(
          TaskChannels.OCCURRENCE_MARK_MISSED,
          MarkTaskOccurrenceMissedInvocationSchema,
          (data, requestContext) =>
            instanceController.markOccurrenceMissed(data.params.id, data.body, requestContext),
          (args) => ({
            params: { id: (args as { id?: string }).id ?? (args as string) },
            body: (args as { request?: unknown }).request,
          }),
        );
        registerValidatedChannel(
          TaskChannels.OCCURRENCE_CHECKLIST_SET,
          SetTaskOccurrenceChecklistItemInvocationSchema,
          (data, requestContext) =>
            instanceController.setOccurrenceChecklistItem(
              data.params.id,
              data.body,
              requestContext,
            ),
          (args) => ({
            params: { id: (args as { id?: string }).id ?? (args as string) },
            body: (args as { request?: unknown }).request,
          }),
        );
        registerValidatedChannel(
          TaskChannels.OCCURRENCE_RESCHEDULE,
          RescheduleTaskOccurrenceInvocationSchema,
          (data, requestContext) =>
            instanceController.rescheduleOccurrence(data.params.id, data.body, requestContext),
          (args) => {
            const wire = args as Record<string, unknown> & { occurrenceId?: unknown };
            const { occurrenceId, ...body } = wire;
            return {
              params: { id: occurrenceId },
              // Preserve the raw IPC body so the shared strict schema reports the
              // same unknown/malformed fields as HTTP instead of silently dropping them.
              body,
            };
          },
        );

        await options.instance.start();

        logger.info('Task module registered');
      } catch (error) {
        channels.rollback();
        throw error;
      }
    },
    onDestroy() {
      registry?.removeAll(allChannels);
    },
  });
}

export { createTaskPowerSyncScheduleProjectionSource } from '../server/infrastructure';
