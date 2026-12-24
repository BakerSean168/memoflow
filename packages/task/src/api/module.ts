/**
 * Task API Transport Module Factory
 * 任务 API 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `TaskModuleInstance` onto the Express
 * router and owns that module instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `TaskModuleInstance` 挂到 Express 路由上，
 * 并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/api) is responsible for composition: it selects the Prisma
 * adapters, builds repositories, runtime contributions (including the outbox
 * runtime when a goal-progress handler is supplied) and the schedule
 * projection runtime, calls `createTaskModule(...)`, and passes the resulting
 * module instance in through `TaskApiModuleOptions`. This factory never reads
 * `context.db`, never constructs repositories/use cases, and never starts a
 * runtime adapter.
 *
 * 宿主（apps/api）负责组合：选择 Prisma 适配器、构建 repository、
 * runtime contribution（提供 goal-progress handler 时含 outbox runtime）
 * 与 schedule projection runtime、调用 `createTaskModule(...)`，再把组装结果
 * 通过 `TaskApiModuleOptions` 传入。本工厂不读取 `context.db`，
 * 不创建 repository/use case，也不启动任何 runtime adapter。
 *
 * `moduleInstance.api` is the HTTP/IPC-shared application seam
 * (`TaskApplicationPort`). Both the API transport (this module) and the
 * Electron IPC transport consume the same port, so behaviour parity across
 * hosts is guaranteed by construction.
 *
 * `moduleInstance.api` 是 HTTP/IPC 共用的应用 seam（`TaskApplicationPort`）。
 * API 传输层（本模块）与 Electron IPC 传输层消费同一个 port，
 * 从而从构造上保证跨宿主行为一致。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` builds routes, awaits
 * `instance.start()`, then mounts the routes with rollback on any mount error;
 * a failed registration disposes the instance (best-effort, logged) and
 * rethrows the ORIGINAL error; `destroy()` is always allowed and idempotent and
 * awaits `instance.dispose()`.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 构建路由、await `instance.start()`，之后挂载路由（任一挂载
 * 抛错都会回滚 stack）；注册失败会 best-effort dispose 实例（记录日志）并重新
 * 抛出原始错误；destroy() 任何状态都允许且始终幂等，并 await
 * `instance.dispose()`。
 */

import {
  createDomainApiModule,
  mountDomainRoutes,
  type DomainApiModuleHandle,
  type ServerTransportModuleContext,
} from '@memoflow/host-runtime';
import type { TaskModuleInstance } from '../server/infrastructure';
import { createTaskTransportHandlers } from '../server/transport';
import { TaskOccurrenceController } from '../server/transport/task-occurrence.controller';
import { TaskPlanController } from '../server/transport/task-plan.controller';
import { registerTaskRoutes } from './routes';

/**
 * Transport-only context for 任务 registration — reuses the canonical
 * shared `ServerTransportModuleContext`. Deliberately carries no `db`, so
 * this seam can never become a second composition root.
 *
 * 任务注册的传输专用上下文——复用规范的共享 `ServerTransportModuleContext`。
 * 刻意不包含 `db`，该 seam 绝不可能是第二个组合根。
 */
export type TaskApiModuleContext = ServerTransportModuleContext;

/**
 * Task API module handle extending the shared lifecycle contract.
 * Task API 模块 handle，继承共享生命周期契约。
 */
export interface TaskApiModuleDef extends DomainApiModuleHandle<TaskApiModuleContext> {}

/**
 * Options for `createTaskApiModule`.
 * `createTaskApiModule` 的选项。
 */
export interface TaskApiModuleOptions {
  readonly instance: TaskModuleInstance;
}

/**
 * Creates the task API transport module handle.
 * 创建任务 API 传输模块 handle。
 *
 * Turns an already-assembled `TaskModuleInstance` into an
 * `IApiModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers routes and owns start/dispose lifecycle.
 * Lifecycle (single registration, awaited start/dispose, route mount rollback,
 * fail-closed cleanup) is owned by the shared `createDomainApiModule` factory.
 *
 * 把已装配的 `TaskModuleInstance` 变成兼容 `IApiModule` 的 handle。
 * 该 handle 是传输适配器而非组合根：只注册路由并托管 start/dispose 生命周期。
 * 生命周期（单次注册、await start/dispose、路由挂载回滚、fail-closed 清理）由共享
 * `createDomainApiModule` 工厂托管。
 *
 * @param options - Options carrying the assembled task module instance.
 * @returns An IApiModule-compatible handle bound to the module instance.
 */
export function createTaskApiModule(options: TaskApiModuleOptions): TaskApiModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createTaskApiModule requires options.instance');
  }

  return createDomainApiModule<TaskApiModuleContext>({
    name: 'Task',
    instance: options.instance,
    async register(context) {
      const handlers = createTaskTransportHandlers(options.instance.api);
      const templateController = new TaskPlanController(handlers.plan);
      const instanceController = new TaskOccurrenceController(handlers.occurrence);

      // Build the routes BEFORE starting the instance and BEFORE mounting:
      // a failed start must not leave any route installed on the host router.
      const taskRoutes = registerTaskRoutes(
        { templateController, instanceController },
        context.middleware,
        context.openApiRegistry,
      );

      await options.instance.start();

      // Mount only after a successful start, with rollback on any mount error.
      mountDomainRoutes(context.router, [['', taskRoutes]]);
    },
  });
}
