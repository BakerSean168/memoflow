/**
 * Notification Electron Transport Module Factory
 * 通知 Electron 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `NotificationModuleInstance` onto
 * Electron's `ipcMain` and owns that instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `NotificationModuleInstance` 挂到 Electron 的
 * `ipcMain` 上，并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/desktop) is responsible for composition: it selects the
 * PowerSync adapters, builds repositories, the closure checker, channel
 * capabilities and the native desktop transport, and calls
 * `createNotificationModule(...)`. Those host capabilities are already encoded
 * in the instance — this factory never reads them from context, never reads
 * `ctx.db`, never constructs repositories/use cases, and never starts a runtime
 * adapter.
 *
 * 宿主（apps/desktop）负责组合：选择 PowerSync 适配器、构建 repository、
 * closure checker、channel capabilities 与原生 desktop transport，并调用
 * `createNotificationModule(...)`。这些宿主能力已编码在实例中——本工厂绝不
 * 从 context 读取它们、绝不读取 `ctx.db`、不创建 repository/use case，也不
 * 启动任何 runtime adapter。
 *
 * `instance.api` is the HTTP/IPC-shared application seam
 * (`NotificationInboxPort`). Both the Express API transport and this
 * Electron IPC transport consume the same port, so behaviour parity across
 * hosts is guaranteed by construction.
 *
 * `instance.api` 是 HTTP/IPC 共用的应用 seam（`NotificationInboxPort`）。
 * Express API 传输层与本 Electron IPC 传输层消费同一个 port，
 * 从而从构造上保证跨宿主行为一致。
 *
 * Channel ownership: this handle installs and cleans up ONLY the core CRUD /
 * preferences channels below. The custom-renderer channels
 * (`CUSTOM_RECEIVE`/`CUSTOM_CLICK`/`CUSTOM_CLOSE`/`CUSTOM_RESIZE`/
 * `CUSTOM_MOUSE_ENTER`/`CUSTOM_MOUSE_LEAVE`/`CUSTOM_RENDERER_READY`) are
 * installed by the desktop `custom-notification.manager`, which remains their
 * owner — this module must never remove channels it did not install. `destroy`
 * therefore removes exactly the core channels this handle registered.
 *
 * 通道归属：本 handle 只安装并清理下列核心 CRUD / preferences 通道。
 * custom-renderer 通道（`CUSTOM_RECEIVE`/`CUSTOM_CLICK`/`CUSTOM_CLOSE`/
 * `CUSTOM_RESIZE`/`CUSTOM_MOUSE_ENTER`/`CUSTOM_MOUSE_LEAVE`/
 * `CUSTOM_RENDERER_READY`）由桌面 `custom-notification.manager` 安装，其归属
 * 仍是该 manager——本模块绝不能移除未由本模块安装的通道。因此 `destroy`
 * 只移除本 handle 注册的核心通道。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` installs every core IPC
 * handler before awaiting `instance.start()`, rolls back exactly the channels
 * installed by THIS call on any failure, disposes the instance (best-effort,
 * logged) and rethrows the ORIGINAL error; `destroy()` removes only the core
 * channels this handle installed (custom-renderer channels remain owned by the
 * desktop `custom-notification.manager`), then awaits `instance.dispose()` —
 * idempotent.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 先注册全部核心 IPC handler 再 await `instance.start()`，
 * 任何失败都会逆向移除本次已安装的通道、best-effort dispose 实例（记录日志）
 * 并重新抛出原始错误；destroy() 只移除本 handle 安装的核心通道（custom-renderer
 * 通道仍归属桌面 `custom-notification.manager`），再 await
 * `instance.dispose()`——幂等。
 */

import { ipcMain } from 'electron';
import {
  createDomainApiModule,
  createIpcChannelRegistry,
  registerValidatedIpcChannel,
  type IpcChannelRegistry,
  type IpcListener,
} from '@memoflow/host-runtime/electron-ipc';
import { NotificationChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import {
  CreateNotificationSchema,
  MarkAllNotificationsReadInvocationSchema,
  MarkNotificationReadInvocationSchema,
  MarkNotificationUnreadInvocationSchema,
  CleanupResolvedNotificationsSchema,
  UpdateNotificationPreferenceSchema,
  ExecuteNotificationActionSchema,
} from '@memoflow/notification-contracts';
import { createLogger } from '@memoflow/utils/logger';
import type { NotificationModuleInstance } from '../server/infrastructure';
import { NotificationController } from '../server/transport';
import {
  withAuthenticatedIdentity,
  withAuthenticatedValidation,
  withAuthenticatedValue,
} from './authenticated-ipc';

const logger = createLogger('NotificationElectron');

/**
 * Core channels installed by this handle. Custom-renderer channels are owned by
 * the desktop `custom-notification.manager` and deliberately excluded.
 *
 * 本 handle 安装的核心通道。custom-renderer 通道归属桌面
 * `custom-notification.manager`，刻意不在此列。
 */
const coreChannels = [
  NotificationChannels.LIST,
  NotificationChannels.GET,
  NotificationChannels.CREATE,
  NotificationChannels.MARK_READ,
  NotificationChannels.MARK_UNREAD,
  NotificationChannels.MARK_ALL_READ,
  NotificationChannels.CLEANUP_RESOLVED,
  NotificationChannels.GET_UNREAD_COUNT,
  NotificationChannels.GET_ATTENTION_COUNT,
  NotificationChannels.PREFERENCES_GET,
  NotificationChannels.PREFERENCES_UPDATE,
  NotificationChannels.EXECUTE_ACTION,
] as const;

/**
 * Custom-renderer channels owned by the desktop custom-notification.manager.
 * Referenced here to document ownership; this handle never installs or removes
 * them. Kept as a single source of truth for the surface spec.
 *
 * custom-renderer 通道归属桌面 custom-notification.manager。在此引用仅为记录
 * 归属；本 handle 绝不安装或移除它们。作为 surface spec 的唯一事实来源保留。
 */
export const notificationCustomRendererChannels = [
  NotificationChannels.CUSTOM_RECEIVE,
  NotificationChannels.CUSTOM_CLICK,
  NotificationChannels.CUSTOM_CLOSE,
  NotificationChannels.CUSTOM_RESIZE,
  NotificationChannels.CUSTOM_MOUSE_ENTER,
  NotificationChannels.CUSTOM_MOUSE_LEAVE,
  NotificationChannels.CUSTOM_RENDERER_READY,
] as const;

/**
 * Notification Electron module handle.
 * 通知 Electron 模块 handle。
 *
 * Structurally compatible with `IElectronModule` from
 * `@memoflow/desktop-contracts`, but defined locally so this seam stays
 * host-shaped: the factory returns it already bound to one instance.
 *
 * 与 `@memoflow/desktop-contracts` 的 `IElectronModule` 结构兼容，
 * 但在本地定义，使该 seam 保持宿主形状：工厂返回时已绑定到单个实例。
 */
export interface NotificationElectronModuleDef {
  readonly name: string;
  /** Notification-owned stable delivery preference portability capability. */
  readonly portableCapability: NotificationModuleInstance['portableCapability'];
  /** Notification-owned Fact/Inbox and typed Interaction portability capability. */
  readonly portableFactCapability: NotificationModuleInstance['portableFactCapability'];
  register(context: IElectronModuleContext): Promise<void>;
  destroy(): Promise<void>;
}

/**
 * Options carrying the already-assembled notification instance.
 * 携带已装配通知实例的选项。
 */
export interface NotificationElectronModuleOptions {
  readonly instance: NotificationModuleInstance;
}

/**
 * Creates the notification Electron transport module handle.
 * 创建通知 Electron 传输模块 handle。
 *
 * Turns an already-assembled `NotificationModuleInstance` into an
 * `IElectronModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers IPC channels and owns start/dispose
 * lifecycle. IPC channel names, payload schemas, controller methods and
 * response envelopes are unchanged — see the handler registrations below.
 *
 * 把已装配的 `NotificationModuleInstance` 变成兼容 `IElectronModule` 的 handle。
 * 该 handle 是传输适配器而非组合根：只注册 IPC 通道并托管 start/dispose
 * 生命周期。IPC 通道名、payload schema、controller 方法与响应信封均保持不变——
 * 见下方各 handler 注册。
 *
 * @param options - Options carrying the assembled notification instance.
 * @returns An IElectronModule-compatible handle bound to the instance.
 */
export function createNotificationElectronModule(
  options: NotificationElectronModuleOptions,
): NotificationElectronModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createNotificationElectronModule requires options.instance');
  }
  // Created lazily per register() call so each handle owns exactly the
  // channels it installed.
  let registry: IpcChannelRegistry | null = null;

  const handle = createDomainApiModule<IElectronModuleContext>({
    name: 'Notification',
    errorLabel: 'NotificationElectronModule',
    instance: options.instance,
    async register(ctx: IElectronModuleContext) {
      const channels = createIpcChannelRegistry(ipcMain);
      registry = channels;
      const registerChannel = (channel: string, handler: IpcListener): void => {
        channels.install(channel, () => {
          ipcMain.handle(channel, handler);
        });
      };
      const registerValidatedChannel = <TInput>(
        channel: string,
        schema: Parameters<typeof registerValidatedIpcChannel<TInput>>[0]['schema'],
        controllerFn: Parameters<typeof registerValidatedIpcChannel<TInput>>[0]['controllerFn'],
        project?: (args: unknown) => unknown,
      ): void => {
        channels.install(channel, () => {
          registerValidatedIpcChannel({
            ipcMain,
            channel,
            schema,
            controllerFn,
            project,
            adapter: (schemaArg, controllerFnArg, projectArgs) =>
              withAuthenticatedValidation(ctx, schemaArg, controllerFnArg, projectArgs),
          });
        });
      };

      try {
        const controller = new NotificationController(options.instance.api);

        // 1. Core IPC Handlers — preserve all existing core channels.
        //    核心 IPC 处理器 — 保留所有现有核心通道。
        registerChannel(NotificationChannels.LIST, async (_, params) => {
          return withAuthenticatedValue(ctx, (requestContext) =>
            controller.list(
              {
                ...(params ?? {}),
              },
              requestContext,
            ),
          );
        });
        registerChannel(NotificationChannels.GET, (_, id) =>
          withAuthenticatedValue(ctx, (requestContext) => controller.get(id, requestContext)),
        );
        registerValidatedChannel(
          NotificationChannels.CREATE,
          CreateNotificationSchema,
          (data, requestContext) => controller.create(data, requestContext),
        );
        registerValidatedChannel(
          NotificationChannels.MARK_READ,
          MarkNotificationReadInvocationSchema,
          (data, requestContext) => controller.markAsRead(data.params.id, requestContext),
          (args) => ({
            params: { id: (args as { id?: string }).id ?? (args as string) },
          }),
        );
        registerValidatedChannel(
          NotificationChannels.MARK_UNREAD,
          MarkNotificationUnreadInvocationSchema,
          (data, requestContext) => controller.markAsUnread(data.params.id, requestContext),
          (args) => ({
            params: { id: (args as { id?: string }).id ?? (args as string) },
          }),
        );
        registerValidatedChannel(
          NotificationChannels.MARK_ALL_READ,
          MarkAllNotificationsReadInvocationSchema,
          (_data, requestContext) => controller.markAllAsRead(requestContext.identityId),
          (args) => args,
        );
        registerValidatedChannel(
          NotificationChannels.CLEANUP_RESOLVED,
          CleanupResolvedNotificationsSchema,
          (_data, requestContext) => controller.cleanupResolved(requestContext.identityId),
        );
        registerChannel(NotificationChannels.GET_UNREAD_COUNT, async () => {
          return withAuthenticatedIdentity(ctx, (identityId) =>
            controller.getUnreadCount(identityId),
          );
        });
        registerChannel(NotificationChannels.GET_ATTENTION_COUNT, async () =>
          withAuthenticatedIdentity(ctx, (identityId) => controller.getAttentionCount(identityId)),
        );
        registerChannel(NotificationChannels.PREFERENCES_GET, async () => {
          return withAuthenticatedValue(ctx, (requestContext) =>
            controller.getPreferences(requestContext),
          );
        });
        registerValidatedChannel(
          NotificationChannels.PREFERENCES_UPDATE,
          UpdateNotificationPreferenceSchema,
          (data, requestContext) => controller.updatePreferences(data, requestContext),
          (args) => args ?? {},
        );
        registerValidatedChannel(
          NotificationChannels.EXECUTE_ACTION,
          ExecuteNotificationActionSchema,
          (data, requestContext) =>
            controller.executeAction(
              data.notificationId,
              data.actionKey,
              requestContext,
              data.snoozeDurationMs,
            ),
          (args) => args,
        );

        await options.instance.start();

        logger.info('Notification module registered');
      } catch (error) {
        channels.rollback();
        throw error;
      }
    },
    onDestroy() {
      // Only remove the core channels this handle installed. Custom-renderer
      // channels remain owned by the desktop custom-notification.manager.
      // 只移除本 handle 安装的核心通道。custom-renderer 通道仍归属桌面
      // custom-notification.manager。
      registry?.removeAll(coreChannels);
      logger.info('Notification module destroyed');
    },
  });

  return {
    ...handle,
    portableCapability: options.instance.portableCapability,
    portableFactCapability: options.instance.portableFactCapability,
  };
}
