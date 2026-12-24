/**
 * Notification API Transport Module Factory
 * 通知 API 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `NotificationModuleInstance` onto the
 * Express router and owns that instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `NotificationModuleInstance` 挂到 Express 路由上，
 * 并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/api) is responsible for composition: it selects the Prisma
 * adapters, builds repositories, the closure checker, channel capabilities and
 * desktop/push transports, and calls `createNotificationModule(...)`. Those
 * host capabilities are already encoded in the instance — this factory never
 * reads them from context, never reads `context.db`, never constructs
 * repositories/use cases, and never starts a runtime adapter.
 *
 * 宿主（apps/api）负责组合：选择 Prisma 适配器、构建 repository、closure
 * checker、channel capabilities 与 desktop/push transports，并调用
 * `createNotificationModule(...)`。这些宿主能力已编码在实例中——本工厂绝不
 * 从 context 读取它们、绝不读取 `context.db`、不创建 repository/use case，
 * 也不启动任何 runtime adapter。
 *
 * `instance.api` is the HTTP/IPC-shared application seam
 * (`NotificationInboxPort`). Both the API transport (this module) and the
 * Electron IPC transport consume the same port, so behaviour parity across
 * hosts is guaranteed by construction.
 *
 * `instance.api` 是 HTTP/IPC 共用的应用 seam（`NotificationInboxPort`）。
 * API 传输层（本模块）与 Electron IPC 传输层消费同一个 port，
 * 从而从构造上保证跨宿主行为一致。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` builds routes from
 * `instance.api`, awaits `instance.start()`, then mounts them at
 * `/notifications` with rollback on any mount error; a failed registration
 * disposes the instance (best-effort, logged) and rethrows the ORIGINAL error;
 * `destroy()` is always allowed and idempotent and awaits `instance.dispose()`.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 用 `instance.api` 构建路由、await `instance.start()`，之后再
 * 挂载到 `/notifications`（任一挂载抛错都会回滚 stack）；注册失败会 best-effort
 * dispose 实例（记录日志）并重新抛出原始错误；destroy() 任何状态都允许且始终
 * 幂等，并 await `instance.dispose()`。
 */

import {
  createDomainApiModule,
  mountDomainRoutes,
  type DomainApiModuleHandle,
  type ServerTransportModuleContext,
} from '@memoflow/host-runtime';
import type { NotificationModuleInstance } from '../server/infrastructure';
import { registerNotificationRoutes } from './routes';

/**
 * Transport-only context for 通知 registration — reuses the canonical
 * shared `ServerTransportModuleContext`. Deliberately carries no `db`, so
 * this seam can never become a second composition root.
 *
 * 通知注册的传输专用上下文——复用规范的共享 `ServerTransportModuleContext`。
 * 刻意不包含 `db`，该 seam 绝不可能是第二个组合根。
 */
export type NotificationApiModuleContext = ServerTransportModuleContext;

/**
 * Notification API module handle extending the shared lifecycle contract.
 * Notification API 模块 handle，继承共享生命周期契约。
 */
export interface NotificationApiModuleDef extends DomainApiModuleHandle<NotificationApiModuleContext> {
  /** Notification-owned stable delivery preference portability capability. */
  readonly portableCapability: NotificationModuleInstance['portableCapability'];
  /** Notification-owned Fact/Inbox and typed Interaction portability capability. */
  readonly portableFactCapability: NotificationModuleInstance['portableFactCapability'];
}

/**
 * Options carrying the already-assembled notification instance.
 * 携带已装配通知实例的选项。
 */
export interface NotificationApiModuleOptions {
  readonly instance: NotificationModuleInstance;
}

/**
 * Creates the notification API transport module handle.
 * 创建通知 API 传输模块 handle。
 *
 * Turns an already-assembled `NotificationModuleInstance` into an
 * `IApiModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers routes and owns start/dispose lifecycle.
 *
 * 把已装配的 `NotificationModuleInstance` 变成兼容 `IApiModule` 的 handle。
 * 该 handle 是传输适配器而非组合根：只注册路由并托管 start/dispose 生命周期。
 *
 * @param options - Options carrying the assembled notification instance.
 * @returns An IApiModule-compatible handle bound to the instance.
 */
export function createNotificationApiModule(
  options: NotificationApiModuleOptions,
): NotificationApiModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createNotificationApiModule requires options.instance');
  }

  const handle = createDomainApiModule<NotificationApiModuleContext>({
    name: 'Notification',
    instance: options.instance,
    async register(context) {
      // Build the routes BEFORE starting the instance and BEFORE mounting:
      // a failed start must not leave any route installed on the host router.
      const notificationRoutes = registerNotificationRoutes(
        options.instance.api,
        options.instance.operations,
        context.middleware,
        context.openApiRegistry,
      );

      await options.instance.start();

      // Mount only after a successful start, with rollback on any mount error.
      mountDomainRoutes(context.router, [['/notifications', notificationRoutes]]);
    },
  });

  return {
    ...handle,
    portableCapability: options.instance.portableCapability,
    portableFactCapability: options.instance.portableFactCapability,
  };
}
