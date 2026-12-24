/**
 * Repository API Transport Module Factory
 * 仓库 API 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `RepositoryModuleInstance` onto the
 * Express router and owns that instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `RepositoryModuleInstance` 挂到 Express 路由上，
 * 并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/api) is responsible for composition: it selects the Prisma
 * adapters, builds repositories, resolves the storage base directory, and
 * passes the closure checker / GitHub App config / cloud purger ports through
 * `createRepositoryModule(...)`. This factory never reads `context.db`, never
 * constructs repositories/use cases, and never starts a runtime adapter.
 *
 * 宿主（apps/api）负责组合：选择 Prisma 适配器、构建 repository、解析存储
 * 基础目录，并通过 `createRepositoryModule(...)` 传入 closure checker /
 * GitHub App 配置 / cloud purger ports。本工厂不读取 `context.db`，不创建
 * repository/use case，也不启动任何 runtime adapter。
 *
 * `instance.api` is the HTTP/IPC-shared application seam
 * (`RepositoryApplicationPort`). It is exposed to sibling modules in the same
 * host through `getApplicationPort()`, which returns the bound instance's api —
 * never a package-global and never a fresh composition. API AI consumes this
 * port to build its knowledge persistence / index adapters.
 *
 * `instance.api` 是 HTTP/IPC 共用的应用 seam（`RepositoryApplicationPort`）。
 * 通过 `getApplicationPort()` 暴露给同一宿主内的兄弟模块——它返回已绑定实例的
 * api，绝不是包级全局、也绝不重新组合。API AI 用它构建知识持久化 / 索引适配器。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` builds routes from
 * `instance.api`, awaits `instance.start()`, then mounts them at
 * `/repositories` with rollback on any mount error; a failed registration
 * disposes the instance (best-effort, logged) and rethrows the ORIGINAL error;
 * `destroy()` is always allowed and idempotent and awaits `instance.dispose()`.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 用 `instance.api` 构建路由、await `instance.start()`，之后再
 * 挂载到 `/repositories`（任一挂载抛错都会回滚 stack）；注册失败会 best-effort
 * dispose 实例（记录日志）并重新抛出原始错误；destroy() 任何状态都允许且始终
 * 幂等，并 await `instance.dispose()`。
 */

import {
  createDomainApiModule,
  mountDomainRoutes,
  type DomainApiModuleHandle,
  type ServerTransportModuleContext,
} from '@memoflow/host-runtime';
import type { RepositoryModuleInstance } from '../server/infrastructure';
import type { RepositoryApplicationPort } from '../server/application';
import { registerRepositoryRoutes } from './routes/index';

/**
 * Transport-only context for 仓库 registration — reuses the canonical
 * shared `ServerTransportModuleContext`. Deliberately carries no `db`, so
 * this seam can never become a second composition root.
 *
 * 仓库注册的传输专用上下文——复用规范的共享 `ServerTransportModuleContext`。
 * 刻意不包含 `db`，该 seam 绝不可能是第二个组合根。
 */
export type RepositoryApiModuleContext = ServerTransportModuleContext;

/**
 * Repository API module handle extending the shared lifecycle contract.
 * Repository API 模块 handle，继承共享生命周期契约。
 */
export interface RepositoryApiModuleDef extends DomainApiModuleHandle<RepositoryApiModuleContext> {
  /** The composed application surface for sibling modules in the same host.
   *  同一宿主内兄弟模块使用的已组合应用表面。 */
  readonly getApplicationPort: () => RepositoryApplicationPort;
}

/**
 * Options carrying the already-assembled repository instance.
 * 携带已装配仓库实例的选项。
 */
export interface RepositoryApiModuleOptions {
  readonly instance: RepositoryModuleInstance;
}

/**
 * Creates the repository API transport module handle.
 * 创建仓库 API 传输模块 handle。
 *
 * Turns an already-assembled `RepositoryModuleInstance` into an
 * `IApiModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers routes and owns start/dispose lifecycle.
 * `getApplicationPort()` returns the bound instance's api.
 *
 * 把已装配的 `RepositoryModuleInstance` 变成兼容 `IApiModule` 的 handle。
 * 该 handle 是传输适配器而非组合根：只注册路由并托管 start/dispose 生命周期。
 * `getApplicationPort()` 返回已绑定实例的 api。
 *
 * @param options - Options carrying the assembled repository instance.
 * @returns An IApiModule-compatible handle bound to the instance.
 */
export function createRepositoryApiModule(
  options: RepositoryApiModuleOptions,
): RepositoryApiModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createRepositoryApiModule requires options.instance');
  }

  const handle = createDomainApiModule<RepositoryApiModuleContext>({
    name: 'Repository',
    instance: options.instance,
    async register(context) {
      // Build the routes BEFORE starting the instance and BEFORE mounting:
      // a failed start must not leave any route installed on the host router.
      const repositoryRoutes = registerRepositoryRoutes(
        options.instance.api,
        context.middleware,
        context.openApiRegistry,
      );

      await options.instance.start();

      // Mount only after a successful start, with rollback on any mount error.
      mountDomainRoutes(context.router, [['/repositories', repositoryRoutes]]);
    },
  });

  return {
    ...handle,
    getApplicationPort: () => options.instance.api,
  };
}
