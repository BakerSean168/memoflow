/**
 * Goal Electron Transport Module Factory
 * 目标 Electron 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `GoalModuleInstance` onto Electron's
 * `ipcMain` and owns that instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `GoalModuleInstance` 挂到 Electron 的 `ipcMain` 上，
 * 并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/desktop) is responsible for composition: it selects the
 * PowerSync adapters, builds repositories, runtime contributions and the
 * Task-binding read port, calls `createGoalModule(...)`, and passes the
 * resulting instance in through `GoalElectronModuleOptions`. This factory never
 * reads `context.db`, never constructs repositories/use cases, and never starts
 * a runtime adapter.
 *
 * 宿主（apps/desktop）负责组合：选择 PowerSync 适配器、构建 repository、
 * runtime contribution 与 Task-binding read port、调用 `createGoalModule(...)`，
 * 再把组装结果通过 `GoalElectronModuleOptions` 传入。本工厂不读取
 * `context.db`，不创建 repository/use case，也不启动任何 runtime adapter。
 *
 * `instance.api` is the HTTP/IPC-shared application seam
 * (`GoalApplicationPort`). Both the Express API transport and this Electron IPC
 * transport consume the same port, so behaviour parity across hosts is
 * guaranteed by construction.
 *
 * `instance.api` 是 HTTP/IPC 共用的应用 seam（`GoalApplicationPort`）。
 * Express API 传输层与本 Electron IPC 传输层消费同一个 port，
 * 从而从构造上保证跨宿主行为一致。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` installs every IPC handler
 * BEFORE awaiting `instance.start()` (a handler-build failure leaves no runtime
 * side effects), rolls back exactly the channels installed by THIS call on any
 * failure, disposes the instance (best-effort, logged) and rethrows the
 * ORIGINAL error; `destroy()` removes all goal channels, then awaits
 * `instance.dispose()` — idempotent, with the state flipped to `disposed`
 * before dispose runs.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 先注册全部 IPC handler 再 await `instance.start()`（handler
 * 注册失败不会留下 runtime 副作用），任何失败都会逆向移除本次已安装的通道、
 * best-effort dispose 实例（记录日志）并重新抛出原始错误；destroy() 先移除全部
 * 目标通道，再 await `instance.dispose()`——幂等，且在 dispose 之前已把状态置为
 * `disposed`。
 */

import { ipcMain } from 'electron';
import { GoalChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import { createLogger } from '@memoflow/utils/logger';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { GoalModuleInstance } from '../server/infrastructure';
import { GoalController } from '../server/transport/goal.controller';
import { createGoalTransportHandlers } from '../server/transport';
import {
  withAuthenticatedValidation,
  withAuthenticatedValue,
  type ZodLikeSchema,
} from './authenticated-ipc';
import {
  createDomainApiModule,
  createIpcChannelRegistry,
  registerValidatedIpcChannel,
  type IpcChannelRegistry,
  type IpcListener,
} from '@memoflow/host-runtime/electron-ipc';
import {
  AddKeyResultInvocationSchema,
  BatchKeyResultWeightsInvocationSchema,
  CloneGoalInvocationSchema,
  CreateGoalSchema,
  CreateRecordInvocationSchema,
  CreateReviewInvocationSchema,
  ReviewContextInvocationSchema,
  DeleteGoalInvocationSchema,
  DeleteKeyResultInvocationSchema,
  DeleteRecordInvocationSchema,
  DeleteReviewInvocationSchema,
  GoalStatusCommandInvocationSchema,
  UpdateGoalInvocationSchema,
  UpdateKeyResultInvocationSchema,
  UpdateReviewInvocationSchema,
  UpdateRecordInvocationSchema,
} from '@memoflow/goal-contracts';

const logger = createLogger('GoalElectron');
const allChannels = Object.values(GoalChannels);

/**
 * Goal Electron module handle.
 * 目标 Electron 模块 handle。
 *
 * Structurally compatible with `IElectronModule` from
 * `@memoflow/desktop-contracts`, but defined locally so this seam stays
 * host-shaped: the factory returns it already bound to one instance.
 *
 * 与 `@memoflow/desktop-contracts` 的 `IElectronModule` 结构兼容，
 * 但在本地定义，使该 seam 保持宿主形状：工厂返回时已绑定到单个实例。
 */
export interface GoalElectronModuleDef {
  readonly name: string;
  register(context: IElectronModuleContext): Promise<void>;
  destroy(): Promise<void>;
}

/**
 * Options carrying the already-assembled goal instance.
 * 携带已装配目标实例的选项。
 */
export interface GoalElectronModuleOptions {
  readonly instance: GoalModuleInstance;
}

/**
 * Creates the goal Electron transport module handle.
 * 创建目标 Electron 传输模块 handle。
 *
 * Turns an already-assembled `GoalModuleInstance` into an
 * `IElectronModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers IPC channels and owns start/dispose
 * lifecycle. IPC channel names, payload schemas, controller methods and
 * response envelopes are unchanged — see the handler registrations below.
 *
 * 把已装配的 `GoalModuleInstance` 变成兼容 `IElectronModule` 的 handle。
 * 该 handle 是传输适配器而非组合根：只注册 IPC 通道并托管 start/dispose
 * 生命周期。IPC 通道名、payload schema、controller 方法与响应信封均保持不变——
 * 见下方各 handler 注册。
 *
 * @param options - Options carrying the assembled goal instance.
 * @returns An IElectronModule-compatible handle bound to the instance.
 */
export function createGoalElectronModule(
  options: GoalElectronModuleOptions,
): GoalElectronModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createGoalElectronModule requires options.instance');
  }
  // Created lazily per register() call so each handle owns exactly the
  // channels it installed.
  let registry: IpcChannelRegistry | null = null;

  return createDomainApiModule<IElectronModuleContext>({
    name: 'Goal',
    errorLabel: 'GoalElectronModule',
    instance: options.instance,
    async register(ctx) {
      const channels = createIpcChannelRegistry(ipcMain);
      registry = channels;
      /**
       * Registers a positional IPC channel with adapter-owned validation
       * through the shared `registerValidatedIpcChannel` helper. The wire
       * positional args are collected into an array and projected to the
       * canonical contract input before validation (goal convention).
       * 通过共享 `registerValidatedIpcChannel` 助手注册带 adapter 校验的
       * positional IPC 通道：wire positional 参数被收集为数组，校验前投影为
       * canonical contract 输入（goal 约定）。
       */
      const registerValidatedChannel = <TInput>(
        channel: string,
        schema: ZodLikeSchema<TInput>,
        controllerFn: Parameters<typeof registerValidatedIpcChannel<TInput>>[0]['controllerFn'],
        projectArgs?: (args: unknown[]) => unknown,
      ): void => {
        channels.install(channel, () => {
          registerValidatedIpcChannel({
            ipcMain,
            channel,
            schema,
            payload: 'positional',
            // `withAuthenticatedValidation` resolves the auth context from the
            // module context (ctx), so the per-package wrapper supplies it here.
            adapter: (schemaArg, controllerFnArg, projectArgsFn) =>
              withAuthenticatedValidation(ctx, schemaArg, controllerFnArg, projectArgsFn),
            controllerFn,
            project: (args) => {
              const list = Array.isArray(args) ? (args as unknown[]) : [args];
              // Single-object payload channels validate the first arg directly.
              return projectArgs ? projectArgs(list) : list[0];
            },
          });
        });
      };
      const registerChannel = (channel: string, handler: IpcListener): void => {
        channels.install(channel, () => {
          ipcMain.handle(channel, handler);
        });
      };

      try {
        const goalController = new GoalController(
          createGoalTransportHandlers(options.instance.api),
        );
        registerChannel(GoalChannels.LIST, async (_event, params) =>
          withAuthenticatedValue(ctx, async (requestContext: ExecutionContext) =>
            // Pass filters only - identityId is injected from requestContext inside controller
            goalController.list(params ?? {}, requestContext),
          ),
        );
        registerChannel(GoalChannels.HOME_SUMMARY, async () =>
          withAuthenticatedValue(ctx, async (requestContext: ExecutionContext) =>
            goalController.homeSummary(requestContext),
          ),
        );
        registerChannel(GoalChannels.GET, async (_event, id, includeChildren = true) =>
          withAuthenticatedValue(ctx, async (requestContext: ExecutionContext) =>
            goalController.get(id, requestContext, includeChildren),
          ),
        );
        registerValidatedChannel(GoalChannels.CREATE, CreateGoalSchema, (data, requestContext) =>
          goalController.create(data, requestContext),
        );
        // Issue #4 fix: route update through auth + adapter validation
        // 问题 #4 修复：将更新操作路由到认证 + adapter 校验
        registerValidatedChannel(
          GoalChannels.UPDATE,
          UpdateGoalInvocationSchema,
          (data, requestContext) =>
            goalController.update(data.params.id, data.body, requestContext),
          (args) => ({ params: { id: args[0] }, body: args[1] }),
        );
        // Issue #4 fix: route delete through auth + adapter validation
        // 问题 #4 修复：将删除操作路由到认证 + adapter 校验
        registerValidatedChannel(
          GoalChannels.DELETE,
          DeleteGoalInvocationSchema,
          (data, requestContext) =>
            goalController.delete(data.params.id, data.query.expectedVersion, requestContext),
          (args) => ({ params: { id: args[0] }, query: args[1] }),
        );
        // Issue #4 fix: route archive through auth + adapter validation
        // 问题 #4 修复：将归档操作路由到认证 + adapter 校验
        registerValidatedChannel(
          GoalChannels.ARCHIVE,
          GoalStatusCommandInvocationSchema,
          (data, requestContext) =>
            goalController.archive(data.params.id, data.body.expectedVersion, requestContext),
          (args) => ({ params: { id: args[0] }, body: args[1] }),
        );
        registerValidatedChannel(
          GoalChannels.ABANDON,
          GoalStatusCommandInvocationSchema,
          (data, requestContext) =>
            goalController.abandon(data.params.id, data.body.expectedVersion, requestContext),
          (args) => ({ params: { id: args[0] }, body: args[1] }),
        );
        registerValidatedChannel(
          GoalChannels.PLAN,
          GoalStatusCommandInvocationSchema,
          (data, requestContext) =>
            goalController.plan(data.params.id, data.body.expectedVersion, requestContext),
          (args) => ({ params: { id: args[0] }, body: args[1] }),
        );
        registerValidatedChannel(
          GoalChannels.ACTIVATE,
          GoalStatusCommandInvocationSchema,
          (data, requestContext) =>
            goalController.activate(data.params.id, data.body.expectedVersion, requestContext),
          (args) => ({ params: { id: args[0] }, body: args[1] }),
        );
        registerValidatedChannel(
          GoalChannels.COMPLETE,
          GoalStatusCommandInvocationSchema,
          (data, requestContext) =>
            goalController.complete(data.params.id, data.body.expectedVersion, requestContext),
          (args) => ({ params: { id: args[0] }, body: args[1] }),
        );
        registerChannel(GoalChannels.SEARCH, async (_event, params) =>
          withAuthenticatedValue(ctx, async (requestContext: ExecutionContext) =>
            goalController.search(
              String(params?.query ?? ''),
              requestContext,
              typeof params?.systemView === 'string' ? params.systemView : undefined,
            ),
          ),
        );
        registerChannel(GoalChannels.AGGREGATE, async (_, id) =>
          withAuthenticatedValue(ctx, async (requestContext: ExecutionContext) =>
            goalController.getAggregate(id, requestContext),
          ),
        );
        registerValidatedChannel(
          GoalChannels.CLONE,
          CloneGoalInvocationSchema,
          (data, requestContext) =>
            goalController.cloneGoal(data.params.id, data.body, requestContext),
          (args) => ({ params: { id: args[0] }, body: args[1] ?? {} }),
        );
        registerValidatedChannel(
          GoalChannels.KEY_RESULT_ADD,
          AddKeyResultInvocationSchema,
          (data, requestContext) =>
            goalController.addKeyResult(data.params.id, data.body, requestContext),
          (args) => ({
            params: { id: args[0] },
            body: { ...(args[1] as Record<string, unknown>), goalId: args[0] },
          }),
        );
        registerChannel(GoalChannels.KEY_RESULT_LIST, async (_, goalId) =>
          withAuthenticatedValue(ctx, async (requestContext: ExecutionContext) =>
            goalController.getKeyResults(goalId, requestContext),
          ),
        );
        registerValidatedChannel(
          GoalChannels.KEY_RESULT_UPDATE,
          UpdateKeyResultInvocationSchema,
          (data, requestContext) =>
            goalController.updateKeyResult(
              data.params.id,
              data.params.krId,
              data.body,
              requestContext,
            ),
          (args) => ({ params: { id: args[0], krId: args[1] }, body: args[2] }),
        );
        registerValidatedChannel(
          GoalChannels.KEY_RESULT_DELETE,
          DeleteKeyResultInvocationSchema,
          (data, requestContext) =>
            goalController.deleteKeyResult(
              data.params.id,
              data.params.krId,
              data.query,
              requestContext,
            ),
          (args) => ({ params: { id: args[0], krId: args[1] }, query: args[2] }),
        );
        registerValidatedChannel(
          GoalChannels.KEY_RESULT_BATCH_UPDATE_WEIGHTS,
          BatchKeyResultWeightsInvocationSchema,
          (data, requestContext) =>
            goalController.batchUpdateKeyResultWeights(data.params.id, data.body, requestContext),
          (args) => ({ params: { id: args[0] }, body: args[1] }),
        );
        registerValidatedChannel(
          GoalChannels.REVIEW_CREATE,
          CreateReviewInvocationSchema,
          (data, requestContext) =>
            goalController.addReview(data.params.id, data.body, requestContext),
          (args) => ({
            params: { id: args[0] },
            body: { ...(args[1] as Record<string, unknown>), goalId: args[0] },
          }),
        );
        registerValidatedChannel(
          GoalChannels.REVIEW_CONTEXT,
          ReviewContextInvocationSchema,
          (data, requestContext) =>
            goalController.getReviewContext(
              data.params.id,
              data.query.window === undefined ? data.query.windowDays : data.query,
              requestContext,
            ),
          (args) => ({
            params: { id: args[0] },
            query: typeof args[1] === 'number' ? { windowDays: args[1] } : (args[1] ?? {}),
          }),
        );
        registerChannel(GoalChannels.REVIEW_LIST, async (_, goalId) =>
          withAuthenticatedValue(ctx, async (requestContext: ExecutionContext) =>
            goalController.listReviews(goalId, requestContext),
          ),
        );
        registerValidatedChannel(
          GoalChannels.REVIEW_UPDATE,
          UpdateReviewInvocationSchema,
          (data, requestContext) =>
            goalController.updateReview(
              data.params.id,
              data.params.reviewId,
              data.body,
              requestContext,
            ),
          (args) => ({ params: { id: args[0], reviewId: args[1] }, body: args[2] }),
        );
        registerValidatedChannel(
          GoalChannels.REVIEW_DELETE,
          DeleteReviewInvocationSchema,
          (data, requestContext) =>
            goalController.deleteReview(
              data.params.id,
              data.params.reviewId,
              data.query,
              requestContext,
            ),
          (args) => ({ params: { id: args[0], reviewId: args[1] }, query: args[2] }),
        );
        registerValidatedChannel(
          GoalChannels.RECORD_CREATE,
          CreateRecordInvocationSchema,
          (data, requestContext) =>
            goalController.createRecord(
              data.params.id,
              data.params.krId,
              data.body,
              requestContext,
            ),
          (args) => ({
            params: { id: args[0], krId: args[1] },
            body: { ...(args[2] as Record<string, unknown>), keyResultId: args[1] },
          }),
        );
        registerValidatedChannel(
          GoalChannels.RECORD_UPDATE,
          UpdateRecordInvocationSchema,
          (data, requestContext) =>
            goalController.updateRecord(
              data.params.id,
              data.params.krId,
              data.params.recordId,
              data.body,
              requestContext,
            ),
          (args) => ({
            params: { id: args[0], krId: args[1], recordId: args[2] },
            body: args[3],
          }),
        );
        registerChannel(
          GoalChannels.RECORD_LIST_BY_KEY_RESULT,
          async (_, goalId, keyResultId, params) =>
            withAuthenticatedValue(ctx, async (requestContext: ExecutionContext) =>
              goalController.listRecordsByKeyResult(
                goalId,
                keyResultId,
                params ?? undefined,
                requestContext,
              ),
            ),
        );
        registerChannel(GoalChannels.RECORD_LIST_BY_GOAL, async (_, goalId, params) =>
          withAuthenticatedValue(ctx, async (requestContext: ExecutionContext) =>
            goalController.listRecordsByGoal(goalId, params ?? undefined, requestContext),
          ),
        );
        registerValidatedChannel(
          GoalChannels.RECORD_DELETE,
          DeleteRecordInvocationSchema,
          (data, requestContext) =>
            goalController.deleteRecord(
              data.params.id,
              data.params.krId,
              data.params.recordId,
              data.query,
              requestContext,
            ),
          (args) => ({ params: { id: args[0], krId: args[1], recordId: args[2] }, query: args[3] }),
        );
        await options.instance.start();

        logger.info('Goal module registered');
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

export { createGoalPowerSyncScheduleProjectionSource } from '../server/infrastructure';
