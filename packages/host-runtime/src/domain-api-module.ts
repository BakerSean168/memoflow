/**
 * Shared domain API module lifecycle factory (Issue #1893).
 * 共享 domain API 模块生命周期工厂。
 *
 * Every domain package (`task` / `goal` / `schedule` / `scheduler` / `account`
 * / `setting` / `notification` / `repository` / `data-portability`) and the
 * Electron IPC transport modules share one fail-closed lifecycle state
 * machine instead of copy-pasted variants. The factory owns:
 *
 * - single-registration gate (`created -> registered | failed` then any state
 *   -> `disposed`), always rejecting a second registration;
 * - `await instance.start()` / `await instance.dispose()` — both lifecycle
 *   hooks are awaited so async implementations are safe;
 * - route mount with rollback: the pre-mount router stack length is captured
 *   and truncated on any mount error, so a partially mounted handle never
 *   leaks routes;
 * - best-effort teardown on registration failure: the instance is awaited
 *   disposed (errors logged, never masking the original registration error)
 *   and the ORIGINAL error is rethrown;
 * - idempotent `destroy()`: the state flips to `disposed` BEFORE the instance
 *   is awaited disposed, so a reentrant/retry destroy stays a no-op even if
 *   dispose throws (the error may propagate);
 * - a terminal `failed` state: remove the handles installed by this call and
 *   dispose the instance exactly once; a later destroy is a no-op.
 *
 * 每个 domain 包（task / goal / schedule / scheduler / account / setting /
 * notification / repository / data-portability）与 Electron IPC 传输模块共享
 * 同一套 fail-closed 生命周期状态机，不再各自复制一份。工厂负责：
 * 单次注册门禁（`created -> registered | failed`，之后任意状态 -> `disposed`，
 * 第二次注册总是被拒绝）；`await instance.start()` / `await instance.dispose()`
 * ——两个生命周期钩子都被 await，异步实现是安全的；带回滚的路由挂载（捕获挂载前
 * router stack 长度，挂载抛错时截断）；注册失败时 best-effort teardown（await
 * dispose、记录日志、绝不掩盖原始注册错误，并重新抛出原始错误）；幂等
 * `destroy()`（先把状态置为 `disposed` 再 await dispose，因此即使 dispose 抛错，
 * 重入/重试 destroy 仍为 no-op，错误可向外传播）；终态 `failed`（移除本次已安装的
 * handle、恰好 dispose 一次，之后的 destroy 为 no-op）。
 *
 * @module @memoflow/host-runtime
 */

import type { ServerTransportModuleContext } from './server-module-context';

/**
 * Per-handle lifecycle state. Only `created` may enter `registered` (or
 * `failed` on a registration error); any state may end in `disposed`.
 *
 * 每个 handle 的生命周期状态。只有 `created` 可以进入 `registered`
 * （或注册失败时进入 `failed`）；任意状态都可以结束于 `disposed`。
 */
export type DomainApiModuleState = 'created' | 'registered' | 'disposed' | 'failed';

/**
 * The bound module instance contract the factory drives. Works for both the
 * HTTP API transport (`api/module.ts`) and the Electron IPC transport
 * (`electron/index.ts`).
 * 工厂驱动的已绑定实例契约，同时适用于 Express API 传输与 Electron IPC 传输。
 */
export interface DomainApiModuleInstance {
  /** Starts the already-assembled module instance. 启动已装配模块实例。 */
  start(): void | Promise<void>;
  /** Disposes the already-assembled module instance. 释放已装配模块实例。 */
  dispose(): void | Promise<void>;
}

/**
 * Teardown handed to `onRegisterFailure` for the channels/handles installed by
 * the current `register()` call, in installation order.
 * 传给 `onRegisterFailure` 的本次 register() 已安装通道/句柄（按安装顺序），
 * 用于逆向清理。
 */
export interface DomainApiRegisterFailureBuffer {
  readonly installed: readonly string[];
  /**
   * Marks a handle as installed by this call. Returns false when the same
   * handle was already recorded, so the same channel cannot be removed twice.
   * 记录本次调用已安装的 handle；重复记录返回 false，避免同一通道被重复移除。
   */
  install(handle: string): boolean;
}

/**
 * Transport-specific hooks for the shared lifecycle factory.
 * 共享生命周期工厂的传输专属钩子。
 */
export interface DomainApiModuleFactoryOptions<TContext> {
  /**
   * Module name used in logs and lifecycle error messages
   * (e.g. `'Task'`, `'TaskApiModule'`).
   * 日志与生命周期错误消息中的模块名（例如 `'Task'` / `'TaskApiModule'`）。
   */
  readonly name: string;
  /** Bound module instance carrying `start()`/`dispose()`. 已绑定模块实例。 */
  readonly instance: DomainApiModuleInstance;
  /**
   * Registers this module's routes/channels against the context. May throw
   * for route-build, handle-install or start failures.
   * 针对 context 注册本模块的路由/通道；路由构建、handle 安装或 start 失败都可抛错。
   */
  readonly register: (context: TContext) => void | Promise<void>;
  /**
   * Optional transport teardown for handles installed by a failed `register()`
   * (IPC channel removal, route stack rollback, …). Runs before the instance
   * is disposed. Errors thrown here are logged and never mask the original
   * registration error.
   * 注册失败时对本次已安装 handle 的可选传输层清理（IPC 通道移除、路由 stack
   * 回滚等）。先于实例 dispose 执行；此处的错误只记录日志，绝不掩盖原始注册错误。
   */
  readonly onRegisterFailure?: (failure: DomainApiRegisterFailureBuffer) => void;
  /**
   * Optional transport teardown run once when a live handle is destroyed
   * (before the instance is disposed).
   * 存活 handle destroy 时执行一次的可选传输层清理（在实例 dispose 之前）。
   */
  readonly onDestroy?: () => void;
  /**
   * Optional post-dispose hook run after a live handle awaited
   * `instance.dispose()` (e.g. awaiting in-flight recovery work). Its return
   * value is awaited; a reentrant/retry destroy after the state flipped to
   * `disposed` stays a no-op.
   * 可选的后置钩子：存活 handle await `instance.dispose()` 之后执行（例如等待在途
   * 恢复工作）。其返回值会被 await；状态已置为 `disposed` 后的重入/重试 destroy
   * 仍为 no-op。
   */
  readonly onDestroyed?: () => void | Promise<void>;
  /**
   * Optional logger for lifecycle error messages. Defaults to a console
   * logger keyed by `name`.
   * 生命周期错误消息的可选 logger；默认使用以 `name` 为键的 console logger。
   */
  readonly logError?: (message: string, error: unknown) => void;
  /**
   * Label used in the "cannot register again" error message. Defaults to
   * `${name}ApiModule` for the Express/domain modules; pass the Electron
   * module label (`TaskElectronModule`) there.
   * “不可再次注册”错误消息中的标签，API 模块默认 `${name}ApiModule`；
   * Electron 模块请传入自己的标签（如 `TaskElectronModule`）。
   */
  readonly errorLabel?: string;
}

/**
 * Handle returned by `createDomainApiModule`. Structurally compatible with
 * `ServerModuleHandle` (Express) and `IElectronModule` (Electron IPC): both
 * contexts are accepted because the factory is context-agnostic.
 * `createDomainApiModule` 返回的 handle，结构与 `ServerModuleHandle`（Express）
 * 和 `IElectronModule`（Electron IPC）兼容：工厂不绑定传输上下文，因此两种
 * context 都可用。
 */
export interface DomainApiModuleHandle<TContext> {
  readonly name: string;
  register(context: TContext): Promise<void>;
  destroy(): Promise<void>;
}

const defaultLogError = (name: string) => (message: string, error: unknown) => {
  // console.error keeps the module dependency-free: host-runtime only depends
  // on contract packages (a concrete logger would import @memoflow/utils,
  // which already depends on host-runtime and would create a cycle).
  console.error(`[${name}] ${message}`, error);
};

/**
 * Creates the shared domain API module handle with a fail-closed lifecycle
 * state machine.
 * 创建带 fail-closed 生命周期状态机的共享 domain API 模块 handle。
 *
 * @param options - Transport-specific hooks for this module.
 * @returns An `ServerModuleHandle`-compatible handle with async
 *   `register()`/`destroy()`.
 */
export function createDomainApiModule<TContext = ServerTransportModuleContext>(
  options: DomainApiModuleFactoryOptions<TContext>,
): DomainApiModuleHandle<TContext> {
  const { name, instance } = options;
  const errorLabel = options.errorLabel ?? `${name}ApiModule`;
  const logError = options.logError ?? defaultLogError(name);
  let state: DomainApiModuleState = 'created';

  return {
    name,

    async register(context) {
      if (state !== 'created') {
        throw new Error(
          `${errorLabel}.register() called while in '${state}' state; a handle may only register once from 'created'`,
        );
      }

      const installed: string[] = [];
      const failureBuffer: DomainApiRegisterFailureBuffer = {
        installed,
        install(handle: string) {
          if (installed.includes(handle)) return false;
          installed.push(handle);
          return true;
        },
      };

      try {
        await options.register(context);
        state = 'registered';
      } catch (error) {
        state = 'failed';
        if (options.onRegisterFailure) {
          try {
            options.onRegisterFailure({ installed, install: failureBuffer.install });
          } catch (failureError) {
            logError('transport teardown failed during failed registration', failureError);
          }
        }
        try {
          await instance.dispose();
        } catch (disposeError) {
          logError('module instance dispose failed during failed registration', disposeError);
        }
        throw error;
      }
    },

    async destroy() {
      if (state === 'disposed' || state === 'failed') {
        return;
      }
      if (state === 'registered') {
        if (options.onDestroy) {
          try {
            options.onDestroy();
          } catch (destroyError) {
            logError('transport teardown failed during destroy', destroyError);
          }
        }
      }
      state = 'disposed';
      await instance.dispose();
      if (options.onDestroyed) await options.onDestroyed();
    },
  };
}

/**
 * Mounts one or more routers on the host router after the module instance
 * started successfully, rolling the router stack back to its pre-mount length
 * on any mount error so no partial mount leaks.
 * 在模块实例启动成功后把一组 router 挂载到宿主 router；任一挂载抛错时把 router
 * stack 截断回挂载前长度，绝不留下半挂载。
 *
 * @param router - Host Express router.
 * @param mounts - `[path, handler]` pairs to mount in order. An empty path
 *   mounts without a prefix.
 */
export function mountDomainRoutes(
  router: ServerTransportModuleContext['router'],
  mounts: ReadonlyArray<readonly [string, ServerTransportModuleContext['router']]>,
): void {
  // Capture the pre-mount length only when the router exposes a stack; test
  // doubles without a stack still mount, just without rollback bookkeeping.
  const stack = Array.isArray(router.stack) ? router.stack : null;
  const stackLen = stack ? stack.length : -1;
  try {
    for (const [path, handler] of mounts) {
      if (path) router.use(path, handler);
      else router.use(handler);
    }
  } catch (mountError) {
    if (stack) stack.length = stackLen;
    throw mountError;
  }
}
