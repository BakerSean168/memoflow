/**
 * Account Electron Transport Module Factory
 * 账户 Electron 传输模块工厂
 *
 * This module is a transport adapter, NOT a composition root:
 * it only wires an already-assembled `AccountModuleInstance` onto Electron's
 * `ipcMain` and owns that instance's start/dispose lifecycle.
 *
 * 本模块是传输适配器，而不是组合根：
 * 它只负责把已装配好的 `AccountModuleInstance` 挂到 Electron 的 `ipcMain` 上，
 * 并托管该实例的 start/dispose 生命周期。
 *
 * The host (apps/desktop) is responsible for composition: it selects the
 * PowerSync adapters, builds the account repository, constructs the
 * `DesktopAccountProfileSync` (cloud close / profile sync) from the profile
 * database and `syncOptions`, calls `createAccountModule(...)`, and passes the
 * resulting instance in through `AccountElectronModuleOptions`. This factory
 * never reads `ctx.db`, never constructs repositories/use cases, and never
 * starts a runtime adapter.
 *
 * 宿主（apps/desktop）负责组合：选择 PowerSync 适配器、构建账户 repository、
 * 用 profile 数据库与 `syncOptions` 构造 `DesktopAccountProfileSync`
 * （cloud close / profile sync）、调用 `createAccountModule(...)`，再把组装
 * 结果通过 `AccountElectronModuleOptions` 传入。本工厂不读取 `ctx.db`，
 * 不创建 repository/use case，也不启动任何 runtime adapter。
 *
 * `instance.api` is the HTTP/IPC-shared application seam
 * (`AccountApplicationPort`). Both the Express API transport and this Electron
 * IPC transport consume the same port, so behaviour parity across hosts is
 * guaranteed by construction.
 *
 * `instance.api` 是 HTTP/IPC 共用的应用 seam（`AccountApplicationPort`）。
 * Express API 传输层与本 Electron IPC 传输层消费同一个 port，
 * 从而从构造上保证跨宿主行为一致。
 *
 * Lifecycle is owned by the shared `createDomainApiModule` factory: a handle
 * may register once from `created`; `register()` installs every IPC handler
 * BEFORE awaiting `instance.start()` (a handler-build failure leaves no runtime
 * side effects), rolls back exactly the channels installed by THIS call on any
 * failure, disposes the instance (best-effort, logged) and rethrows the
 * ORIGINAL error; `destroy()` removes all account channels and clears the
 * profile-sync retry timer, then awaits `instance.dispose()` — idempotent, with
 * the state flipped to `disposed` before dispose runs.
 *
 * 生命周期由共享 `createDomainApiModule` 工厂托管：handle 仅可从 `created` 注册
 * 一次；register() 先注册全部 IPC handler 再 await `instance.start()`（handler
 * 注册失败不会留下 runtime 副作用），任何失败都会逆向移除本次已安装的通道、
 * best-effort dispose 实例（记录日志）并重新抛出原始错误；destroy() 先移除全部
 * 账户通道、清理 profile-sync 重试定时器，再 await `instance.dispose()`——幂等，
 * 且在 dispose 之前已把状态置为 `disposed`。
 */

import { ipcMain } from 'electron';
import {
  createDomainApiModule,
  createIpcChannelRegistry,
  type IpcChannelRegistry,
} from '@memoflow/host-runtime/electron-ipc';
import { ok } from '@memoflow/transport-contracts/result';
import { AccountChannels, type IElectronModuleContext } from '@memoflow/desktop-contracts';
import type {
  AccountAvatarContent,
  AccountAvatarMeta,
  AccountAvatarUploadResult,
  CloseAccountReq,
  UpdateAccountReq,
  UploadAccountAvatarReq,
} from '@memoflow/account-contracts';
import {
  CloudAvatarScopeSchema,
  CloseAccountSchema,
  UploadAccountAvatarRequestSchema,
} from '@memoflow/account-contracts';
import { fail } from '@memoflow/transport-contracts/result';
import { formatZodErrors } from '@memoflow/utils/result';
import { createLogger } from '@memoflow/utils/logger';
import type { AccountModuleInstance } from '../server/infrastructure';
import { AccountController } from '../server/transport';
import { withAuthenticatedValue } from './authenticated-ipc';
import {
  DesktopAccountProfileSync,
  type DesktopAccountProfileSyncOptions,
} from './desktop-account-profile-sync';

export { Account } from '../server/domain';
export type { IAccountRepository } from '../server/domain';
export type { Transactional } from '../server/infrastructure';
export { DesktopAccountProfileSync, type DesktopAccountProfileSyncOptions };
export type {
  PendingProfileSyncField,
  PendingProfileSyncState,
  ProfileSyncFailureCategory,
} from './desktop-account-profile-sync';

const logger = createLogger('AccountElectron');

const allChannels = Object.values(AccountChannels);

/**
 * Account Electron module handle.
 * 账户 Electron 模块 handle。
 *
 * Structurally compatible with `IElectronModule` from
 * `@memoflow/desktop-contracts`, but defined locally so this seam stays
 * host-shaped: the factory returns it already bound to one instance.
 *
 * 与 `@memoflow/desktop-contracts` 的 `IElectronModule` 结构兼容，
 * 但在本地定义，使该 seam 保持宿主形状：工厂返回时已绑定到单个实例。
 */
export interface AccountElectronModuleDef {
  readonly name: string;
  register(context: IElectronModuleContext): Promise<void>;
  destroy(): Promise<void>;
}

/**
 * Options carrying the already-assembled account instance and the host-owned
 * profile-sync / cloud-close ports.
 *
 * 携带已装配账户实例以及宿主持有的 profile-sync / cloud-close port 的选项。
 *
 * `profileSync` is built by the host from the profile database and `syncOptions`
 * (see `DesktopAccountProfileSync`). When provided, UPDATE_PROFILE routes
 * through it and a deferred flush timer keeps the cloud profile in sync; the
 * CLOSE handler uses `syncOptions` for the cloud account close saga. When both
 * are absent, the module degrades to the plain controller paths.
 *
 * `profileSync` 由宿主用 profile 数据库与 `syncOptions` 构造
 * （见 `DesktopAccountProfileSync`）。提供时 UPDATE_PROFILE 会走 profile sync
 * 并有延迟 flush 定时器保持云端资料同步；CLOSE handler 用 `syncOptions`
 * 执行云端账号关闭 saga。两者都缺省时，模块退化为纯 controller 路径。
 */
export interface AccountCloudAvatarPort {
  getProfileId(): string | null;
  /** Cloud identity bound to the active Profile, or null for a local Profile. */
  getCloudAccountId(): string | null;
  getCloudAccessToken(): Promise<string | null>;
  readMeta(token: string): Promise<AccountAvatarMeta>;
  download(token: string): Promise<AccountAvatarContent>;
  upload(token: string, request: UploadAccountAvatarReq): Promise<AccountAvatarUploadResult>;
}

export interface AccountElectronModuleOptions {
  readonly instance: AccountModuleInstance;
  readonly syncOptions?: DesktopAccountProfileSyncOptions;
  readonly profileSync?: DesktopAccountProfileSync;
  /** Issue #859: cloud avatar transport (token stays in the main process). */
  readonly cloudAvatar?: AccountCloudAvatarPort;
}

/**
 * Creates the account Electron transport module handle.
 * 创建账户 Electron 传输模块 handle。
 *
 * Turns an already-assembled `AccountModuleInstance` into an
 * `IElectronModule`-compatible handle. The handle is a transport adapter, not a
 * composition root: it only registers IPC channels and owns start/dispose
 * lifecycle. IPC channel names, payload schemas, controller methods and
 * response envelopes are unchanged — see the handler registrations below.
 *
 * 把已装配的 `AccountModuleInstance` 变成兼容 `IElectronModule` 的 handle。
 * 该 handle 是传输适配器而非组合根：只注册 IPC 通道并托管 start/dispose
 * 生命周期。IPC 通道名、payload schema、controller 方法与响应信封均保持不变——
 * 见下方各 handler 注册。
 *
 * @param options - Options carrying the assembled account instance and host ports.
 * @returns An IElectronModule-compatible handle bound to the instance.
 */
export function createAccountElectronModule(
  options: AccountElectronModuleOptions,
): AccountElectronModuleDef {
  if (!options?.instance) {
    throw new Error('[FAIL-CLOSED] createAccountElectronModule requires options.instance');
  }
  let retryTimer: ReturnType<typeof setInterval> | null = null;
  // Created lazily per register() call so each handle owns exactly the
  // channels it installed.
  let registry: IpcChannelRegistry | null = null;

  return createDomainApiModule<IElectronModuleContext>({
    name: 'Account',
    errorLabel: 'AccountElectronModule',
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
      const syncOptions = options.syncOptions;
      const profileSync = options.profileSync;
      const cloudAvatar = options.cloudAvatar;

      const withCloudAvatarToken = (
        requestContext: { identityId: string },
        payload: unknown,
        run: (token: string) => Promise<unknown>,
      ) => {
        const scope = CloudAvatarScopeSchema.safeParse(payload);
        const matches = () =>
          scope.success &&
          scope.data.profileId !== null &&
          scope.data.profileId === cloudAvatar?.getProfileId() &&
          scope.data.accountKey === requestContext.identityId &&
          scope.data.accountKey === cloudAvatar?.getCloudAccountId();
        if (!cloudAvatar || !matches()) {
          return Promise.resolve(
            fail({ code: 'SERVICE_UNAVAILABLE', message: '仅云账户支持云端头像' }),
          );
        }
        return (async () => {
          const token = await cloudAvatar.getCloudAccessToken();
          if (!matches()) return fail({ code: 'CONFLICT', message: '连接已切换' });
          if (!token) {
            return fail({ code: 'REAUTH_REQUIRED', message: '云端头像同步需要重新认证' });
          }
          try {
            return ok(await run(token));
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return fail({ code: 'CLOUD_AVATAR_SYNC_FAILED', message });
          }
        })();
      };

      try {
        const controller = new AccountController(options.instance.api);

        install(AccountChannels.GET_ME, async () => {
          return withAuthenticatedValue(ctx, (requestContext) =>
            controller.getProfile(requestContext),
          );
        });

        install(AccountChannels.UPDATE_PROFILE, async (_event, payload: UpdateAccountReq) => {
          return withAuthenticatedValue(ctx, (requestContext) =>
            profileSync
              ? profileSync.update(payload, requestContext)
              : controller.updateProfile(payload, requestContext),
          );
        });

        install(AccountChannels.CLOSE, async (_event, payload: CloseAccountReq) => {
          return withAuthenticatedValue(ctx, async (requestContext) => {
            const identityId = requestContext.identityId;
            if (syncOptions) {
              const parsed = CloseAccountSchema.safeParse(payload);
              if (!parsed.success) {
                return fail({
                  code: 'VALIDATION_ERROR',
                  message: '参数验证失败',
                  details: formatZodErrors(parsed.error.issues),
                });
              }
              if (syncOptions.getCloudAccountId() !== identityId) {
                return fail({
                  code: 'CLOUD_ACCOUNT_REQUIRED',
                  message: '访客 Profile 无法关闭云端账号',
                });
              }
              const token = await syncOptions.getCloudAccessToken();
              if (!token) {
                return fail({ code: 'REAUTH_REQUIRED', message: '关闭云端账号前需要重新认证' });
              }
              if (!syncOptions.closeCloudAccount) {
                return fail({
                  code: 'CLOUD_ACCOUNT_CLOSE_UNAVAILABLE',
                  message: '云端账号关闭能力不可用',
                });
              }
              if (!syncOptions.markAccountClosing) {
                return fail({
                  code: 'CLOUD_ACCOUNT_CLOSE_UNAVAILABLE',
                  message: '账号关闭前阻断能力未配置',
                });
              }
              if (!syncOptions.afterCloudAccountClosed) {
                return fail({
                  code: 'CLOUD_ACCOUNT_CLOSE_UNAVAILABLE',
                  message: '账号关闭收尾能力未配置',
                });
              }
              if (!syncOptions.clearAccountClosingMarker) {
                return fail({
                  code: 'CLOUD_ACCOUNT_CLOSE_UNAVAILABLE',
                  message: '账号关闭回滚能力未配置',
                });
              }
              // Phase 1 — fail-closed gate: block local new-work (AI/scheduler) the
              // moment the user initiates close, before the cloud saga starts. If
              // this write fails, nothing was marked and the close must NOT proceed;
              // we also do NOT clear (could erase a pre-existing marker).
              try {
                await syncOptions.markAccountClosing();
              } catch (markErr: unknown) {
                const markMsg = markErr instanceof Error ? markErr.message : String(markErr);
                return fail({
                  code: 'CLOUD_ACCOUNT_CLOSE_FAILED',
                  message: `本地阻断写入失败: ${markMsg}`,
                });
              }
              try {
                const receipt = await syncOptions.closeCloudAccount(token, parsed.data);
                // Phase 3 — cloud close SUCCEEDED. Keep the marker (fail-closed):
                // the local Profile may still be active, so local new-work must stay
                // blocked. A teardown-callback failure is surfaced but must NOT
                // clear the marker.
                try {
                  await syncOptions.afterCloudAccountClosed();
                } catch (afterErr: unknown) {
                  const afterMsg = afterErr instanceof Error ? afterErr.message : String(afterErr);
                  return fail({ code: 'CLOUD_ACCOUNT_CLOSE_TEARDOWN_FAILED', message: afterMsg });
                }
                return ok(receipt);
              } catch (err: unknown) {
                // Phase 2 — cloud close FAILED: the account is NOT closed. Clear the
                // marker (identity-scoped) so local new-work is restored.
                await syncOptions.clearAccountClosingMarker(identityId).catch(() => undefined);
                const msg = err instanceof Error ? err.message : String(err);
                return fail({ code: 'CLOUD_ACCOUNT_CLOSE_FAILED', message: msg });
              }
            }
            return options.instance.api.closeAccount(payload, requestContext);
          });
        });

        install(AccountChannels.AVATAR_META, async (_event, payload: unknown) => {
          return withAuthenticatedValue(ctx, (requestContext) =>
            withCloudAvatarToken(requestContext, payload, (token) => cloudAvatar!.readMeta(token)),
          );
        });

        install(AccountChannels.AVATAR_DOWNLOAD, async (_event, payload: unknown) => {
          return withAuthenticatedValue(ctx, (requestContext) =>
            withCloudAvatarToken(requestContext, payload, (token) => cloudAvatar!.download(token)),
          );
        });

        install(AccountChannels.AVATAR_UPLOAD, async (_event, payload: unknown) => {
          return withAuthenticatedValue(ctx, async (requestContext) => {
            const parsed = UploadAccountAvatarRequestSchema.safeParse(payload);
            if (!parsed.success) {
              return fail({
                code: 'VALIDATION_ERROR',
                message: '参数验证失败',
                details: formatZodErrors(parsed.error.issues),
              });
            }
            return withCloudAvatarToken(requestContext, payload, (token) =>
              cloudAvatar!.upload(token, parsed.data),
            );
          });
        });

        await options.instance.start();

        if (profileSync) {
          void profileSync.flush({ pull: true }).catch((error) => {
            logger.warn('Initial Account profile sync failed', { error });
          });
          retryTimer = setInterval(() => {
            void profileSync.flush({ pull: true }).catch((error) => {
              logger.warn('Deferred Account profile sync failed', { error });
            });
          }, 30_000);
          retryTimer.unref?.();
        }

        logger.info('Account module registered');
      } catch (error) {
        if (retryTimer) {
          clearInterval(retryTimer);
          retryTimer = null;
        }
        channels.rollback();
        throw error;
      }
    },
    onDestroy() {
      registry?.removeAll(allChannels);
      if (retryTimer) {
        clearInterval(retryTimer);
        retryTimer = null;
      }
      logger.info('Account module destroyed');
    },
  });
}
