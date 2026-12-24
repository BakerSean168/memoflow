/**
 * Account API Transport Module Factory
 * 账户 API 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `AccountModuleInstance` onto the Express
 * router and owns that instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `AccountModuleInstance` 挂到 Express 路由上，
 * 并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/api) is responsible for composition: it selects the Prisma
 * adapters, builds repositories, the CloudAuth revocation port and runtime
 * contributions, calls `createAccountModule(...)`, and passes the resulting
 * instance in through `AccountApiModuleOptions`. This factory never reads
 * `context.db`, never constructs repositories/use cases, and never starts a
 * runtime adapter. CloudAuth-specific behavior is already encoded in the
 * instance (closure revocation), so register() needs no auth capability.
 *
 * 宿主（apps/api）负责组合：选择 Prisma 适配器、构建 repository、
 * CloudAuth 撤销 port 与 runtime contribution、调用 `createAccountModule(...)`，
 * 再把组装结果通过 `AccountApiModuleOptions` 传入。本工厂不读取
 * `context.db`，不创建 repository/use case，也不启动任何 runtime adapter。
 * CloudAuth 相关行为已编码在实例中（closure revocation），因此 register()
 * 不需要任何 auth capability。
 *
 * `instance.api` is the HTTP/IPC-shared application seam
 * (`AccountApplicationPort`). Both the API transport (this module) and the
 * Electron IPC transport consume the same port, so behaviour parity across
 * hosts is guaranteed by construction.
 *
 * `instance.api` 是 HTTP/IPC 共用的应用 seam（`AccountApplicationPort`）。
 * API 传输层（本模块）与 Electron IPC 传输层消费同一个 port，
 * 从而从构造上保证跨宿主行为一致。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` builds routes from
 * `instance.api`, awaits `instance.start()`, then mounts them at `/accounts`
 * with rollback on any mount error; a failed registration disposes the
 * instance (best-effort, logged) and rethrows the ORIGINAL error; `destroy()`
 * is always allowed and idempotent and awaits `instance.dispose()`.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 用 `instance.api` 构建路由、await `instance.start()`，之后再
 * 挂载到 `/accounts`（任一挂载抛错都会回滚 stack）；注册失败会 best-effort
 * dispose 实例（记录日志）并重新抛出原始错误；destroy() 任何状态都允许且始终
 * 幂等，并 await `instance.dispose()`。
 */

import {
  createDomainApiModule,
  mountDomainRoutes,
  type DomainApiModuleHandle,
  type ServerTransportModuleContext,
} from '@memoflow/host-runtime';
import type { AccountModuleInstance } from '../server/infrastructure';
import type { BusinessDataSummaryReader } from '../server/application';
import { registerAccountRoutes } from './routes';

/**
 * Transport-only context for 账户 registration — reuses the canonical
 * shared `ServerTransportModuleContext`. Deliberately carries no `db`, so
 * this seam can never become a second composition root.
 *
 * 账户注册的传输专用上下文——复用规范的共享 `ServerTransportModuleContext`。
 * 刻意不包含 `db`，该 seam 绝不可能是第二个组合根。
 */
export type AccountApiModuleContext = ServerTransportModuleContext;

/**
 * Account API module handle extending the shared lifecycle contract.
 * Account API 模块 handle，继承共享生命周期契约。
 */
export interface AccountApiModuleDef extends DomainApiModuleHandle<AccountApiModuleContext> {}

/**
 * Options carrying the already-assembled account instance.
 * 携带已装配账户实例的选项。
 */
export interface AccountApiModuleOptions {
  readonly instance: AccountModuleInstance;
  readonly readDataSummary?: BusinessDataSummaryReader;
}

/**
 * Creates the account API transport module handle.
 * 创建账户 API 传输模块 handle。
 *
 * Turns an already-assembled `AccountModuleInstance` into an
 * `IApiModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers routes and owns start/dispose lifecycle.
 *
 * 把已装配的 `AccountModuleInstance` 变成兼容 `IApiModule` 的 handle。
 * 该 handle 是传输适配器而非组合根：只注册路由并托管 start/dispose 生命周期。
 *
 * @param options - Options carrying the assembled account instance.
 * @returns An IApiModule-compatible handle bound to the instance.
 */
export function createAccountApiModule(options: AccountApiModuleOptions): AccountApiModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createAccountApiModule requires options.instance');
  }

  return createDomainApiModule<AccountApiModuleContext>({
    name: 'Account',
    instance: options.instance,
    async register(context) {
      // Build the routes BEFORE starting the instance and BEFORE mounting:
      // a failed start must not leave any route installed on the host router.
      const accountRoutes = registerAccountRoutes(
        options.instance.api,
        context.middleware,
        context.openApiRegistry,
        options.readDataSummary,
      );

      await options.instance.start();

      // Mount only after a successful start, with rollback on any mount error.
      mountDomainRoutes(context.router, [['/accounts', accountRoutes]]);
    },
  });
}
