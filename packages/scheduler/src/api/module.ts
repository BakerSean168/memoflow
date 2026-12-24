/**
 * Scheduler API Transport Module Factory
 * 调度器 API 传输模块工厂
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` builds routes from
 * `instance.api`, awaits `instance.start()`, then mounts them at `/scheduler`
 * with rollback on any mount error; a failed registration disposes the
 * instance (best-effort, logged) and rethrows the ORIGINAL error; `destroy()`
 * is always allowed and idempotent and awaits `instance.dispose()`.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 用 `instance.api` 构建路由、await `instance.start()`，之后再
 * 挂载到 `/scheduler`（任一挂载抛错都会回滚 stack）；注册失败会 best-effort
 * dispose 实例（记录日志）并重新抛出原始错误；destroy() 任何状态都允许且始终
 * 幂等，并 await `instance.dispose()`。
 */

import {
  createDomainApiModule,
  mountDomainRoutes,
  type DomainApiModuleHandle,
  type ServerTransportModuleContext,
} from '@memoflow/host-runtime';
import type { SchedulerModuleInstance } from '../server/infrastructure';
import { registerSchedulerRoutes } from './routes';

export type SchedulerApiModuleContext = ServerTransportModuleContext;
export interface SchedulerApiModuleDef extends DomainApiModuleHandle<SchedulerApiModuleContext> {}
export interface SchedulerApiModuleOptions {
  readonly instance: SchedulerModuleInstance;
}

export function createSchedulerApiModule(
  options: SchedulerApiModuleOptions,
): SchedulerApiModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createSchedulerApiModule requires options.instance');
  }

  return createDomainApiModule<SchedulerApiModuleContext>({
    name: 'Scheduler',
    instance: options.instance,
    async register(context) {
      const routes = registerSchedulerRoutes(
        options.instance.api,
        context.middleware,
        context.openApiRegistry,
      );

      await options.instance.start();

      // Mount only after a successful start, with rollback on any mount error.
      mountDomainRoutes(context.router, [['/scheduler', routes]]);
    },
  });
}
