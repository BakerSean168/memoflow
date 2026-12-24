/**
 * Data Portability Electron Transport Module Factory
 * 数据导出导入 Electron 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `DataPortabilityModuleInstance` onto
 * Electron's `ipcMain` and owns that instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `DataPortabilityModuleInstance` 挂到 Electron 的
 * `ipcMain` 上，并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/desktop) is responsible for composition: it selects the
 * owner-provided V3 capabilities, calls `createDataPortabilityModule(...)`,
 * and passes the resulting instance through
 * `DataPortabilityElectronModuleOptions`. This factory never reads `ctx.db`,
 * constructs repositories/use cases, or starts a persistence adapter.
 *
 * 宿主（apps/desktop）负责组合：选择 owner V3 capability、调用
 * `createDataPortabilityModule(...)`，再把组装结果通过
 * `DataPortabilityElectronModuleOptions` 传入。本工厂不读取 `ctx.db`，
 * 不创建 repository/use case，也不启动 persistence adapter。
 *
 * `instance.api` is the HTTP/IPC-shared application seam
 * (`DataPortabilityApplicationPort`). Both the Express API transport and this
 * Electron IPC transport consume the same port, so behaviour parity across
 * hosts is guaranteed by construction.
 *
 * `instance.api` 是 HTTP/IPC 共用的应用 seam（`DataPortabilityApplicationPort`）。
 * Express API 传输层与本 Electron IPC 传输层消费同一个 port，
 * 从而从构造上保证跨宿主行为一致。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` installs every IPC handler
 * BEFORE awaiting `instance.start()`, rolls back exactly the channels installed
 * by THIS call on any failure, disposes the instance (best-effort, logged) and
 * rethrows the ORIGINAL error; `destroy()` removes all data-portability
 * channels, then awaits `instance.dispose()` — idempotent.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 先注册全部 IPC handler 再 await `instance.start()`，任何失败
 * 都会逆向移除本次已安装的通道、best-effort dispose 实例（记录日志）并重新抛出
 * 原始错误；destroy() 先移除全部 data-portability 通道，再 await
 * `instance.dispose()`——幂等。
 */

import { ipcMain } from 'electron';
import {
  createDomainApiModule,
  createIpcChannelRegistry,
  type IpcChannelRegistry,
} from '@memoflow/host-runtime/electron-ipc';
import type { IElectronModuleContext } from '@memoflow/desktop-contracts';
import { DataPortabilityChannels } from '@memoflow/desktop-contracts';
import { ResultCode, ResultErrorException } from '@memoflow/transport-contracts/result';
import { createLogger } from '@memoflow/utils/logger';
import { formatZodErrors } from '@memoflow/utils/result';
import {
  ExportPortableDataV3ReqSchema,
  PortableDataV3ImportReqSchema,
  type ExportPortableDataV3Req,
  type PortableDataV3ImportReq,
} from '@memoflow/data-portability-contracts';
import type { DataPortabilityModuleInstance } from '../server/infrastructure/data-portability.module';
import { withAuthenticatedIdentity } from './authenticated-ipc';

const logger = createLogger('DataPortabilityElectron');

const allChannels = Object.values(DataPortabilityChannels);

/**
 * Data portability Electron module handle.
 * 数据导出导入 Electron 模块 handle。
 *
 * Structurally compatible with `IElectronModule` from
 * `@memoflow/desktop-contracts`, but defined locally so this seam stays
 * host-shaped: the factory returns it already bound to one instance.
 *
 * 与 `@memoflow/desktop-contracts` 的 `IElectronModule` 结构兼容，
 * 但在本地定义，使该 seam 保持宿主形状：工厂返回时已绑定到单个实例。
 */
export interface DataPortabilityElectronModuleDef {
  readonly name: string;
  register(context: IElectronModuleContext): Promise<void>;
  destroy(): Promise<void>;
}

/**
 * Options carrying the already-assembled data-portability instance.
 * 携带已装配 data-portability 实例的选项。
 */
export interface DataPortabilityElectronModuleOptions {
  readonly instance: DataPortabilityModuleInstance;
}

function parseExportPayload(dto: unknown): ExportPortableDataV3Req {
  const parsed = ExportPortableDataV3ReqSchema.safeParse(dto ?? {});
  if (!parsed.success) {
    throw new ResultErrorException(
      '参数验证失败',
      ResultCode.VALIDATION_ERROR,
      formatZodErrors(parsed.error.issues),
    );
  }
  return parsed.data;
}

function parseImportPayload(dto: unknown): PortableDataV3ImportReq {
  const parsed = PortableDataV3ImportReqSchema.safeParse(dto ?? {});
  if (!parsed.success) {
    throw new ResultErrorException(
      '参数验证失败',
      ResultCode.VALIDATION_ERROR,
      formatZodErrors(parsed.error.issues),
    );
  }
  return parsed.data;
}

/**
 * Creates the data-portability Electron transport module handle.
 * 创建数据导出导入 Electron 传输模块 handle。
 *
 * Turns an already-assembled `DataPortabilityModuleInstance` into an
 * `IElectronModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers IPC channels and owns start/dispose
 * lifecycle. IPC channel names, payload schemas, controller methods and
 * response envelopes are V3-only — see the handler registrations below.
 *
 * 把已装配的 `DataPortabilityModuleInstance` 变成兼容 `IElectronModule` 的
 * handle。该 handle 是传输适配器而非组合根：只注册 IPC 通道并托管
 * start/dispose 生命周期。IPC 通道名、payload schema、controller 方法与响应
 * 信封均为 V3——见下方各 handler 注册。
 *
 * @param options - Options carrying the assembled data-portability instance.
 * @returns An IElectronModule-compatible handle bound to the instance.
 */
export function createDataPortabilityElectronModule(
  options: DataPortabilityElectronModuleOptions,
): DataPortabilityElectronModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createDataPortabilityElectronModule requires options.instance');
  }
  // Created lazily per register() call so each handle owns exactly the
  // channels it installed.
  let registry: IpcChannelRegistry | null = null;

  return createDomainApiModule<IElectronModuleContext>({
    name: 'DataPortability',
    errorLabel: 'DataPortabilityElectronModule',
    instance: options.instance,
    async register(ctx: IElectronModuleContext) {
      const channels = createIpcChannelRegistry(ipcMain);
      registry = channels;
      try {
        // The channel registry records each channel as it is installed, so a
        // mid-registration failure rolls back exactly what was installed.
        channels.install(DataPortabilityChannels.EXPORT, () =>
          ipcMain.handle(DataPortabilityChannels.EXPORT, (_, dto) => {
            return withAuthenticatedIdentity(ctx, (identityId) => {
              const payload = parseExportPayload(dto);
              return options.instance.api.exportPortableDataV3(identityId, payload);
            });
          }),
        );

        channels.install(DataPortabilityChannels.DRY_RUN, () =>
          ipcMain.handle(DataPortabilityChannels.DRY_RUN, (_, dto) => {
            return withAuthenticatedIdentity(ctx, (identityId) => {
              const payload = parseImportPayload(dto);
              return options.instance.api.dryRunPortableDataV3(identityId, payload);
            });
          }),
        );

        channels.install(DataPortabilityChannels.APPLY, () =>
          ipcMain.handle(DataPortabilityChannels.APPLY, (_, dto) => {
            return withAuthenticatedIdentity(ctx, (identityId) => {
              const payload = parseImportPayload(dto);
              return options.instance.api.applyPortableDataV3(identityId, payload);
            });
          }),
        );

        await options.instance.start();

        logger.info('DataPortability module registered');
      } catch (error) {
        channels.rollback();
        throw error;
      }
    },
    onDestroy() {
      registry?.removeAll(allChannels);
      logger.info('DataPortability module destroyed');
    },
  });
}
