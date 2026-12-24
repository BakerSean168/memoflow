import type { ProfileImportApplicationPort } from '../server/infrastructure/prisma-profile-import';
/**
 * Data Portability API Transport Module Factory
 * 数据导出导入 API 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `DataPortabilityModuleInstance` onto the
 * Express router and owns that instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `DataPortabilityModuleInstance` 挂到 Express 路由上，
 * 并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/api) is responsible for composition: it registers the
 * owner-provided V3 capabilities, creates the separate server-held data
 * disclosure application port, calls `createDataPortabilityModule(...)`, and
 * passes the resulting instance in through
 * `DataPortabilityApiModuleOptions`. The server-held disclosure port is a
 * transport-level route dependency carried as an explicit option (it is
 * host-created, never inferred here).
 *
 * 宿主（apps/api）负责组合：注册 owner 提供的 V3 capability、创建独立的
 * server-held data disclosure 应用 port、调用
 * `createDataPortabilityModule(...)`，再把组装结果通过
 * `DataPortabilityApiModuleOptions` 传入。server-held disclosure port 是
 * 路由层的传输依赖，作为显式选项携带（由宿主创建，绝不在本模块推断）。
 *
 * `instance.api` is the HTTP/IPC-shared application seam
 * (`DataPortabilityApplicationPort`). Both the API transport (this module) and
 * the Electron IPC transport consume the same port, so behaviour parity across
 * hosts is guaranteed by construction.
 *
 * `instance.api` 是 HTTP/IPC 共用的应用 seam（`DataPortabilityApplicationPort`）。
 * API 传输层（本模块）与 Electron IPC 传输层消费同一个 port，
 * 从而从构造上保证跨宿主行为一致。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` builds routes from
 * `instance.api`, awaits `instance.start()`, then mounts them at
 * `/data-portability` with rollback on any mount error; a failed registration
 * disposes the instance (best-effort, logged) and rethrows the ORIGINAL error;
 * `destroy()` is always allowed and idempotent, awaits `instance.dispose()`
 * and then awaits the optional `instance.drain()` (in-flight recovery work).
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 用 `instance.api` 构建路由、await `instance.start()`，之后再
 * 挂载到 `/data-portability`（任一挂载抛错都会回滚 stack）；注册失败会
 * best-effort dispose 实例（记录日志）并重新抛出原始错误；destroy() 任何状态都
 * 允许且始终幂等，先 await `instance.dispose()`，再 await 可选的
 * `instance.drain()`（在途恢复工作）。
 */

import {
  createDomainApiModule,
  mountDomainRoutes,
  type DomainApiModuleHandle,
  type ServerTransportModuleContext,
} from '@memoflow/host-runtime';
import type { DataPortabilityModuleInstance } from '../server/infrastructure';
import type { ServerHeldDataDisclosureApplicationPort } from '../server/application';
import { registerDataPortabilityRoutes } from './routes';

/**
 * Transport-only context for data-portability registration.
 * Deliberately picks no `db`: the api module never needs persistence, and this
 * keeps the seam from becoming a second composition root.
 *
 * 数据导出导入注册的传输专用上下文。刻意不包含 `db`：API module 不需要
 * 持久化，这也避免该 seam 变成第二个组合根。
 */
export type DataPortabilityApiModuleContext = ServerTransportModuleContext;

/**
 * DataPortability API module handle extending the shared lifecycle contract.
 * DataPortability API 模块 handle，继承共享生命周期契约。
 */
export interface DataPortabilityApiModuleDef extends DomainApiModuleHandle<DataPortabilityApiModuleContext> {}

/**
 * Options carrying the already-assembled data-portability instance and the
 * host-created server-held disclosure port used by the disclosure routes.
 *
 * 携带已装配 data-portability 实例以及由宿主创建的、disclosure 路由使用的
 * server-held disclosure port 的选项。
 */
export interface DataPortabilityApiModuleOptions {
  readonly profileImport?: ProfileImportApplicationPort;
  readonly instance: DataPortabilityModuleInstance;
  readonly serverHeldDataDisclosureApi: ServerHeldDataDisclosureApplicationPort;
}

/**
 * Creates the data-portability API transport module handle.
 * 创建数据导出导入 API 传输模块 handle。
 *
 * Turns an already-assembled `DataPortabilityModuleInstance` into an
 * `IApiModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers routes and owns start/dispose lifecycle.
 *
 * 把已装配的 `DataPortabilityModuleInstance` 变成兼容 `IApiModule` 的 handle。
 * 该 handle 是传输适配器而非组合根：只注册路由并托管 start/dispose 生命周期。
 *
 * @param options - Options carrying the assembled instance and disclosure port.
 * @returns An IApiModule-compatible handle bound to the instance.
 */
export function createDataPortabilityApiModule(
  options: DataPortabilityApiModuleOptions,
): DataPortabilityApiModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createDataPortabilityApiModule requires options.instance');
  }

  return createDomainApiModule<DataPortabilityApiModuleContext>({
    name: 'DataPortability',
    instance: options.instance,
    async register(context) {
      const routes = registerDataPortabilityRoutes(
        options.instance.api,
        options.serverHeldDataDisclosureApi,
        context.middleware,
        context.openApiRegistry,
        options.profileImport,
      );

      await options.instance.start();

      // Mount only after a successful start, with rollback on any mount error.
      mountDomainRoutes(context.router, [['/data-portability', routes]]);
    },
    onDestroyed: () => options.instance.drain?.(),
  });
}
