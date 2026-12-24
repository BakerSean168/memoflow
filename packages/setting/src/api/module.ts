/**
 * Setting API Transport Module Factory
 * 设置 API 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `SettingModuleInstance` onto the Express
 * router and owns that instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `SettingModuleInstance` 挂到 Express 路由上，
 * 并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/api) is responsible for composition: it selects the Prisma
 * adapters, builds the repository set and runtime contributions, calls
 * `createSettingModule(...)`, and passes the resulting instance in through
 * `SettingApiModuleOptions`. This factory never reads `context.db`, never
 * constructs repositories/use cases, and never starts a runtime adapter.
 *
 * 宿主（apps/api）负责组合：选择 Prisma 适配器、构建 repository set 与
 * runtime contribution、调用 `createSettingModule(...)`，再把组装结果通过
 * `SettingApiModuleOptions` 传入。本工厂不读取 `context.db`，不创建
 * repository/use case，也不启动任何 runtime adapter。
 *
 * `instance.api` is the HTTP/IPC-shared application seam
 * (`SettingApplicationPort`). Both the API transport (this module) and the
 * Electron IPC transport consume the same port, so behaviour parity across
 * hosts is guaranteed by construction.
 *
 * `instance.api` 是 HTTP/IPC 共用的应用 seam（`SettingApplicationPort`）。
 * API 传输层（本模块）与 Electron IPC 传输层消费同一个 port，
 * 从而从构造上保证跨宿主行为一致。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` builds routes from
 * `instance.api`, awaits `instance.start()`, then mounts them at `/settings`
 * with rollback on any mount error; a failed registration disposes the
 * instance (best-effort, logged) and rethrows the ORIGINAL error; `destroy()`
 * is always allowed and idempotent and awaits `instance.dispose()`.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 用 `instance.api` 构建路由、await `instance.start()`，之后再
 * 挂载到 `/settings`（任一挂载抛错都会回滚 stack）；注册失败会 best-effort
 * dispose 实例（记录日志）并重新抛出原始错误；destroy() 任何状态都允许且始终
 * 幂等，并 await `instance.dispose()`。
 */

import {
  createDomainApiModule,
  mountDomainRoutes,
  type DomainApiModuleHandle,
  type ServerTransportModuleContext,
} from '@memoflow/host-runtime';
import type { SettingModuleInstance } from '../server/infrastructure';
import type { UserTimeContextPort } from '@memoflow/time';
import { registerSettingRoutes } from './routes';

/**
 * Transport-only context for 设置 registration — reuses the canonical
 * shared `ServerTransportModuleContext`. Deliberately carries no `db`, so
 * this seam can never become a second composition root.
 *
 * 设置注册的传输专用上下文——复用规范的共享 `ServerTransportModuleContext`。
 * 刻意不包含 `db`，该 seam 绝不可能是第二个组合根。
 */
export type SettingApiModuleContext = ServerTransportModuleContext;

/**
 * Setting API module handle extending the shared lifecycle contract.
 * Setting API 模块 handle，继承共享生命周期契约。
 */
export interface SettingApiModuleDef extends DomainApiModuleHandle<SettingApiModuleContext> {
  readonly userTimeContextPort: UserTimeContextPort;
  /** Owner-provided preferences@3 portability capability for host registry composition. */
  readonly portableCapability: SettingModuleInstance['portableCapability'];
}

/**
 * Options carrying the already-assembled setting instance.
 * 携带已装配设置实例的选项。
 */
export interface SettingApiModuleOptions {
  readonly instance: SettingModuleInstance;
}

/**
 * Creates the setting API transport module handle.
 * 创建设置 API 传输模块 handle。
 *
 * Turns an already-assembled `SettingModuleInstance` into an
 * `IApiModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers routes and owns start/dispose lifecycle.
 *
 * 把已装配的 `SettingModuleInstance` 变成兼容 `IApiModule` 的 handle。
 * 该 handle 是传输适配器而非组合根：只注册路由并托管 start/dispose 生命周期。
 *
 * @param options - Options carrying the assembled setting instance.
 * @returns An IApiModule-compatible handle bound to the instance.
 */
export function createSettingApiModule(options: SettingApiModuleOptions): SettingApiModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createSettingApiModule requires options.instance');
  }

  const handle = createDomainApiModule<SettingApiModuleContext>({
    name: 'Setting',
    instance: options.instance,
    async register(context) {
      // Build the routes BEFORE starting the instance and BEFORE mounting:
      // a failed start must not leave any route installed on the host router.
      const settingRoutes = registerSettingRoutes(
        options.instance.api,
        context.middleware,
        context.openApiRegistry,
      );

      await options.instance.start();

      // Mount only after a successful start, with rollback on any mount error.
      mountDomainRoutes(context.router, [['/settings', settingRoutes]]);
    },
  });

  return {
    ...handle,
    userTimeContextPort: options.instance.userTimeContextPort,
    portableCapability: options.instance.portableCapability,
  };
}
