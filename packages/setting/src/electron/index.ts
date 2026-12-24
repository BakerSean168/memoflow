/**
 * Setting Electron Transport Module Factory
 * 设置 Electron 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `SettingModuleInstance` onto Electron's
 * `ipcMain` and owns that instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `SettingModuleInstance` 挂到 Electron 的 `ipcMain` 上，
 * 并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/desktop) is responsible for composition: it selects the
 * PowerSync adapters, builds the repository set and runtime contributions,
 * calls `createSettingModule(...)`, and passes the resulting instance in
 * through `SettingElectronModuleOptions`. This factory never reads `ctx.db`,
 * never constructs repositories/use cases, and never starts a runtime adapter.
 *
 * 宿主（apps/desktop）负责组合：选择 PowerSync 适配器、构建 repository set
 * 与 runtime contribution、调用 `createSettingModule(...)`，再把组装结果通过
 * `SettingElectronModuleOptions` 传入。本工厂不读取 `ctx.db`，不创建
 * repository/use case，也不启动任何 runtime adapter。
 *
 * `instance.api` is the HTTP/IPC-shared application seam
 * (`SettingApplicationPort`). Both the Express API transport and this Electron
 * IPC transport consume the same port, so behaviour parity across hosts is
 * guaranteed by construction.
 *
 * `instance.api` 是 HTTP/IPC 共用的应用 seam（`SettingApplicationPort`）。
 * Express API 传输层与本 Electron IPC 传输层消费同一个 port，
 * 从而从构造上保证跨宿主行为一致。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` installs every IPC handler
 * before awaiting `instance.start()`, rolls back exactly the channels installed
 * by THIS call on any failure, disposes the instance (best-effort, logged) and
 * rethrows the ORIGINAL error; `destroy()` removes all setting channels, then
 * awaits `instance.dispose()` — idempotent.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 先注册全部 IPC handler 再 await `instance.start()`，任何失败
 * 都会逆向移除本次已安装的通道、best-effort dispose 实例（记录日志）并重新抛出
 * 原始错误；destroy() 先移除全部 setting 通道，再 await `instance.dispose()`——
 * 幂等。
 */

import { ipcMain } from 'electron';
import {
  createDomainApiModule,
  createIpcChannelRegistry,
  type IpcChannelRegistry,
} from '@memoflow/host-runtime/electron-ipc';
import { SettingChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import {
  PatchPreferenceNamespaceBodySchema,
  PreferenceNamespaceSchema,
  ResetPreferenceNamespaceBodySchema,
  ResetUserPreferencesBodySchema,
  parsePreferenceNamespacePatch,
  type PreferenceRevisionConflict,
} from '@memoflow/setting-contracts';
import { fail } from '@memoflow/transport-contracts/result';
import { createLogger } from '@memoflow/utils/logger';
import type { SettingModuleInstance } from '../server/infrastructure';
import type { UserTimeContextPort } from '@memoflow/time';
import { withAuthenticatedIdentity } from './authenticated-ipc';

const logger = createLogger('SettingElectron');

const allChannels = Object.values(SettingChannels);

function isPreferenceConflict(value: unknown): value is PreferenceRevisionConflict {
  return (
    typeof value === 'object' &&
    value !== null &&
    'code' in value &&
    value.code === 'preference_revision_conflict'
  );
}

function preferenceConflictResult(conflict: PreferenceRevisionConflict) {
  return fail({
    code: 'CONFLICT',
    message: `Preference ${conflict.namespace} changed on another writer`,
  });
}

/**
 * Setting Electron module handle.
 * 设置 Electron 模块 handle。
 *
 * Structurally compatible with `IElectronModule` from
 * `@memoflow/desktop-contracts`, but defined locally so this seam stays
 * host-shaped: the factory returns it already bound to one instance.
 *
 * 与 `@memoflow/desktop-contracts` 的 `IElectronModule` 结构兼容，
 * 但在本地定义，使该 seam 保持宿主形状：工厂返回时已绑定到单个实例。
 */
export interface SettingElectronModuleDef {
  readonly name: string;
  readonly userTimeContextPort: UserTimeContextPort;
  /** Owner-provided preferences@3 portability capability for host registry composition. */
  readonly portableCapability: SettingModuleInstance['portableCapability'];
  register(context: IElectronModuleContext): Promise<void>;
  destroy(): Promise<void>;
}

/**
 * Options carrying the already-assembled setting instance.
 * 携带已装配设置实例的选项。
 */
export interface SettingElectronModuleOptions {
  readonly instance: SettingModuleInstance;
}

/**
 * Creates the setting Electron transport module handle.
 * 创建设置 Electron 传输模块 handle。
 *
 * Turns an already-assembled `SettingModuleInstance` into an
 * `IElectronModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers IPC channels and owns start/dispose
 * lifecycle. IPC channel names, payload schemas, controller methods and
 * response envelopes are unchanged — see the handler registrations below.
 *
 * 把已装配的 `SettingModuleInstance` 变成兼容 `IElectronModule` 的 handle。
 * 该 handle 是传输适配器而非组合根：只注册 IPC 通道并托管 start/dispose
 * 生命周期。IPC 通道名、payload schema、controller 方法与响应信封均保持
 * 不变——见下方各 handler 注册。
 *
 * @param options - Options carrying the assembled setting instance.
 * @returns An IElectronModule-compatible handle bound to the instance.
 */
export function createSettingElectronModule(
  options: SettingElectronModuleOptions,
): SettingElectronModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createSettingElectronModule requires options.instance');
  }
  // Created lazily per register() call so each handle owns exactly the
  // channels it installed.
  let registry: IpcChannelRegistry | null = null;

  const handle = createDomainApiModule<IElectronModuleContext>({
    name: 'Setting',
    errorLabel: 'SettingElectronModule',
    instance: options.instance,
    async register(ctx: IElectronModuleContext) {
      const channels = createIpcChannelRegistry(ipcMain);
      registry = channels;
      const install = (
        channel: (typeof allChannels)[number],
        handler: (...args: any[]) => unknown,
      ) => {
        channels.install(channel, () => {
          ipcMain.handle(channel, handler);
        });
      };

      try {
        const mod = options.instance;

        install(SettingChannels.PREFERENCES_PROFILE_GET, () =>
          withAuthenticatedIdentity(ctx, (identityId) => mod.api.getPreferenceProfile(identityId)),
        );

        install(SettingChannels.PREFERENCE_GET, (_event, namespaceInput) => {
          const namespace = PreferenceNamespaceSchema.safeParse(namespaceInput);
          if (!namespace.success) {
            return Promise.resolve(
              fail({ code: 'VALIDATION_ERROR', message: 'Invalid preference namespace' }),
            );
          }
          return withAuthenticatedIdentity(ctx, (identityId) =>
            mod.api.getPreferenceNamespace(identityId, namespace.data),
          );
        });

        install(SettingChannels.PREFERENCE_PATCH, (_event, input) => {
          const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
          const namespace = PreferenceNamespaceSchema.safeParse(raw.namespace);
          const body = PatchPreferenceNamespaceBodySchema.safeParse(raw.body);
          if (!namespace.success || !body.success) {
            return Promise.resolve(
              fail({ code: 'VALIDATION_ERROR', message: 'Invalid preference mutation' }),
            );
          }
          let patch;
          try {
            patch = parsePreferenceNamespacePatch(namespace.data, body.data.patch);
          } catch {
            return Promise.resolve(
              fail({
                code: 'VALIDATION_ERROR',
                message: 'Preference patch does not match namespace',
              }),
            );
          }
          return withAuthenticatedIdentity(ctx, async (identityId) => {
            const result = await mod.api.patchPreferenceNamespace(
              identityId,
              namespace.data,
              patch,
              body.data.expectedRevision,
            );
            return isPreferenceConflict(result) ? preferenceConflictResult(result) : result;
          });
        });

        install(SettingChannels.PREFERENCE_RESET, (_event, input) => {
          const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
          const namespace = PreferenceNamespaceSchema.safeParse(raw.namespace);
          const body = ResetPreferenceNamespaceBodySchema.safeParse(raw.body);
          if (!namespace.success || !body.success) {
            return Promise.resolve(
              fail({ code: 'VALIDATION_ERROR', message: 'Invalid preference reset' }),
            );
          }
          return withAuthenticatedIdentity(ctx, async (identityId) => {
            const result = await mod.api.resetPreferenceNamespace(
              identityId,
              namespace.data,
              body.data.expectedRevision,
            );
            return isPreferenceConflict(result) ? preferenceConflictResult(result) : result;
          });
        });

        install(SettingChannels.PREFERENCES_RESET, (_event, input) => {
          const body = ResetUserPreferencesBodySchema.safeParse(input ?? {});
          if (!body.success) {
            return Promise.resolve(
              fail({ code: 'VALIDATION_ERROR', message: 'Invalid preference reset request' }),
            );
          }
          return withAuthenticatedIdentity(ctx, async (identityId) => {
            const result = await mod.api.resetUserPreferences(
              identityId,
              body.data.expectedRevisions,
            );
            return isPreferenceConflict(result) ? preferenceConflictResult(result) : result;
          });
        });

        install(SettingChannels.IMPORT, (_event, dto) => {
          const payload = (dto && typeof dto === 'object' ? dto : {}) as Record<string, unknown>;
          if (typeof payload.data !== 'string') {
            return Promise.resolve(
              fail({
                code: 'VALIDATION_ERROR',
                message: 'Preference import data must be JSON text',
              }),
            );
          }
          let data: unknown;
          try {
            data = JSON.parse(payload.data) as unknown;
          } catch {
            return Promise.resolve(
              fail({
                code: 'VALIDATION_ERROR',
                message: 'Preference import data is not valid JSON',
              }),
            );
          }
          return withAuthenticatedIdentity(ctx, (identityId) =>
            mod.api.importSettings(identityId, data),
          );
        });

        install(SettingChannels.EXPORT, () =>
          withAuthenticatedIdentity(ctx, (identityId) => mod.api.exportSettings(identityId)),
        );

        await mod.start();

        logger.info('Setting module registered');
      } catch (error) {
        channels.rollback();
        throw error;
      }
    },
    onDestroy() {
      registry?.removeAll(allChannels);
      logger.info('Setting module destroyed');
    },
  });

  return {
    ...handle,
    userTimeContextPort: options.instance.userTimeContextPort,
    portableCapability: options.instance.portableCapability,
  };
}
