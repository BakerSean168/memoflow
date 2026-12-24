/**
 * Goal API Transport Module Factory
 * 目标 API 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `GoalModuleInstance` onto the Express
 * router and owns that instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `GoalModuleInstance` 挂到 Express 路由上，
 * 并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/api) is responsible for composition: it selects the Prisma
 * adapters, builds repositories, runtime contributions and the Task-binding
 * read port, calls `createGoalModule(...)`, and passes the resulting instance
 * in through `GoalApiModuleOptions`. This factory never reads `context.db`,
 * never constructs repositories/use cases, and never starts a runtime adapter.
 *
 * 宿主（apps/api）负责组合：选择 Prisma 适配器、构建 repository、
 * runtime contribution 与 Task-binding read port、调用 `createGoalModule(...)`，
 * 再把组装结果通过 `GoalApiModuleOptions` 传入。本工厂不读取 `context.db`，
 * 不创建 repository/use case，也不启动任何 runtime adapter。
 *
 * `instance.api` is the HTTP/IPC-shared application seam
 * (`GoalApplicationPort`). Both the API transport (this module) and the
 * Electron IPC transport consume the same port, so behaviour parity across
 * hosts is guaranteed by construction.
 *
 * `instance.api` 是 HTTP/IPC 共用的应用 seam（`GoalApplicationPort`）。
 * API 传输层（本模块）与 Electron IPC 传输层消费同一个 port，
 * 从而从构造上保证跨宿主行为一致。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` builds routes from
 * `instance.api`, awaits `instance.start()`, then mounts them at `/goals` with
 * rollback on any mount error; a failed registration disposes the instance
 * (best-effort, logged) and rethrows the ORIGINAL error; `destroy()` is always
 * allowed and idempotent and awaits `instance.dispose()`.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 用 `instance.api` 构建路由、await `instance.start()`，之后再
 * 挂载到 `/goals`（任一挂载抛错都会回滚 stack）；注册失败会 best-effort dispose
 * 实例（记录日志）并重新抛出原始错误；destroy() 任何状态都允许且始终幂等，并
 * await `instance.dispose()`。
 */

import {
  createDomainApiModule,
  mountDomainRoutes,
  type DomainApiModuleHandle,
  type ServerTransportModuleContext,
} from '@memoflow/host-runtime';
import type { GoalModuleInstance } from '../server/infrastructure';
import { createGoalTransportHandlers } from '../server/transport';
import { registerGoalRoutes } from './routes';

/**
 * Transport-only context for 目标 registration — reuses the canonical
 * shared `ServerTransportModuleContext`. Deliberately carries no `db`, so
 * this seam can never become a second composition root.
 *
 * 目标注册的传输专用上下文——复用规范的共享 `ServerTransportModuleContext`。
 * 刻意不包含 `db`，该 seam 绝不可能是第二个组合根。
 */
export type GoalApiModuleContext = ServerTransportModuleContext;

/**
 * Goal API module handle extending the shared lifecycle contract.
 * Goal API 模块 handle，继承共享生命周期契约。
 */
export interface GoalApiModuleDef extends DomainApiModuleHandle<GoalApiModuleContext> {}

/**
 * Options for `createGoalApiModule`.
 * `createGoalApiModule` 的选项。
 */
export interface GoalApiModuleOptions {
  readonly instance: GoalModuleInstance;
}

/**
 * Creates the goal API transport module handle.
 * 创建目标 API 传输模块 handle。
 *
 * Turns an already-assembled `GoalModuleInstance` into an
 * `IApiModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers routes and owns start/dispose lifecycle.
 *
 * 把已装配的 `GoalModuleInstance` 变成兼容 `IApiModule` 的 handle。
 * 该 handle 是传输适配器而非组合根：只注册路由并托管 start/dispose 生命周期。
 *
 * @param options - Options carrying the assembled goal instance.
 * @returns An IApiModule-compatible handle bound to the instance.
 */
export function createGoalApiModule(options: GoalApiModuleOptions): GoalApiModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createGoalApiModule requires options.instance');
  }

  return createDomainApiModule<GoalApiModuleContext>({
    name: 'Goal',
    instance: options.instance,
    async register(context) {
      const goalHandlers = createGoalTransportHandlers(options.instance.api);

      // Build the routes BEFORE starting the instance and BEFORE mounting:
      // a failed start must not leave any route installed on the host router.
      const goalRoutes = registerGoalRoutes(
        goalHandlers,
        context.middleware,
        context.openApiRegistry,
      );

      await options.instance.start();

      // Mount only after a successful start, with rollback on any mount error.
      mountDomainRoutes(context.router, [['/goals', goalRoutes]]);
    },
  });
}
