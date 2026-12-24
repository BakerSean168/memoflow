/**
 * Schedule API Transport Module Factory
 * 日程 API 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `ScheduleModuleInstance` onto the Express
 * router and owns that instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `ScheduleModuleInstance` 挂到 Express 路由上，
 * 并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/api) is responsible for composition: it creates the schedule
 * repository set, the lease coordinator and the source executor through the
 * two-phase schedule composer, calls `createScheduleModule(...)`, and passes
 * the resulting instance in through `ScheduleApiModuleOptions`. This factory
 * never reads `context.db`, never constructs repositories/use cases, and never
 * starts a runtime adapter.
 *
 * 宿主（apps/api）负责组合：通过两阶段 schedule composer 创建 schedule
 * repository set、lease coordinator 与 source executor、调用
 * `createScheduleModule(...)`，再把组装结果通过 `ScheduleApiModuleOptions`
 * 传入。本工厂不读取 `context.db`，不创建 repository/use case，也不启动任何
 * runtime adapter。
 *
 * `instance.api` / `instance.eventApi` are the HTTP/IPC-shared application
 * seams (`ScheduleApplicationPort` / `ScheduleEventApplicationPort`). Both the
 * API transport (this module) and the Electron IPC transport consume the same
 * ports, so behaviour parity across hosts is guaranteed by construction.
 *
 * `instance.api` / `instance.eventApi` 是 HTTP/IPC 共用的应用 seam
 * （`ScheduleApplicationPort` / `ScheduleEventApplicationPort`）。API 传输层
 * （本模块）与 Electron IPC 传输层消费同一组 port，从而从构造上保证跨宿主
 * 行为一致。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` builds BOTH route objects
 * before starting, awaits `instance.start()`, then mounts `/schedules` and
 * `/schedules/events` with rollback on any mount error; a failed registration
 * disposes the instance (best-effort, logged) and rethrows the ORIGINAL error;
 * `destroy()` is always allowed and idempotent and awaits `instance.dispose()`.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 在启动前构建两组路由对象、await `instance.start()`，之后再
 * 挂载 `/schedules` 与 `/schedules/events`（任一挂载抛错都会回滚 stack）；注册
 * 失败会 best-effort dispose 实例（记录日志）并重新抛出原始错误；destroy() 任何
 * 状态都允许且始终幂等，并 await `instance.dispose()`。
 */

import {
  createDomainApiModule,
  mountDomainRoutes,
  type DomainApiModuleHandle,
  type ServerTransportModuleContext,
} from '@memoflow/host-runtime';
import type { ScheduleModuleInstance } from '../server/infrastructure';
import { registerScheduleRoutes } from './routes';
import { registerScheduleEventRoutes } from './schedule-event.routes';

/**
 * Transport-only context for 日程 registration — reuses the canonical
 * shared `ServerTransportModuleContext`. Deliberately carries no `db`, so
 * this seam can never become a second composition root.
 *
 * 日程注册的传输专用上下文——复用规范的共享 `ServerTransportModuleContext`。
 * 刻意不包含 `db`，该 seam 绝不可能是第二个组合根。
 */
export type ScheduleApiModuleContext = ServerTransportModuleContext;

/**
 * Schedule API module handle extending the shared lifecycle contract.
 * Schedule API 模块 handle，继承共享生命周期契约。
 */
export interface ScheduleApiModuleDef extends DomainApiModuleHandle<ScheduleApiModuleContext> {}

/**
 * Options carrying the already-assembled schedule instance.
 * 携带已装配日程实例的选项。
 */
export interface ScheduleApiModuleOptions {
  readonly instance: ScheduleModuleInstance;
}

/**
 * Creates the schedule API transport module handle.
 * 创建日程 API 传输模块 handle。
 *
 * Turns an already-assembled `ScheduleModuleInstance` into an
 * `IApiModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers routes and owns start/dispose lifecycle.
 *
 * 把已装配的 `ScheduleModuleInstance` 变成兼容 `IApiModule` 的 handle。
 * 该 handle 是传输适配器而非组合根：只注册路由并托管 start/dispose 生命周期。
 *
 * @param options - Options carrying the assembled schedule instance.
 * @returns An IApiModule-compatible handle bound to the instance.
 */
export function createScheduleApiModule(options: ScheduleApiModuleOptions): ScheduleApiModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createScheduleApiModule requires options.instance');
  }

  return createDomainApiModule<ScheduleApiModuleContext>({
    name: 'Schedule',
    instance: options.instance,
    async register(context) {
      // Build BOTH route objects BEFORE starting the instance and BEFORE
      // mounting: a failed start must not leave any route installed on the
      // host router.
      const scheduleRoutes = registerScheduleRoutes(
        options.instance.api,
        context.middleware,
        context.openApiRegistry,
      );
      const eventRoutes = registerScheduleEventRoutes(
        options.instance.eventApi,
        context.middleware,
        context.openApiRegistry,
      );

      await options.instance.start();

      // Mount only after a successful start, with rollback on any mount error.
      mountDomainRoutes(context.router, [
        ['/schedules', scheduleRoutes],
        ['/schedules/events', eventRoutes],
      ]);
    },
  });
}
