/**
 * Shared Electron IPC channel registration & validation helpers (Issue #1893).
 * 共享 Electron IPC 通道注册与校验助手。
 *
 * Unifies the IPC registration/validation glue the domain Electron modules
 * (`task`, `goal`, and siblings) previously duplicated:
 *
 * - `createIpcChannelRegistry()` records the channels installed by ONE
 *   `register()` call and removes them in reverse (LIFO) order on failure, and
 *   by explicit channel list on destroy — the same fail-closed cleanup contract
 *   the shared domain API lifecycle factory applies to routes.
 * - `registerValidatedIpcChannel()` installs an `ipcMain.handle` channel whose
 *   handler validates the projected wire payload through the package's
 *   `withAuthenticatedValidation` (auth/context → validation → controller).
 *   Object-payload and positional-payload channels share the same helper via
 *   the single `project` hook:
 *   - object payload (default): the single argument object is projected
 *     optionally and validated directly (the `task` module convention);
 *   - `payload: 'positional'`: every IPC argument after the event is collected
 *     into an array and handed to the projector (the `goal` module convention).
 *
 * 统一此前 domain Electron 模块（task / goal 及同族）各自复制的 IPC 注册与校验
 * 胶水：`createIpcChannelRegistry()` 记录单次 `register()` 安装的通道，失败时逆序
 * （LIFO）移除、destroy 时按通道清单移除；`registerValidatedIpcChannel()` 安装
 * `ipcMain.handle` 通道，handler 通过包自己的 `withAuthenticatedValidation` 校验
 * 投影后的 wire payload（auth/context -> validation -> controller）。object payload
 * （默认）与 positional payload（`payload: 'positional'`）由同一个 `project` 钩子
 * 适配。
 *
 * The helper is dependency-free by design (no `electron` import): callers pass
 * the `ipcMain` receiver, and the validation adapter is injected.
 * 本助手刻意不依赖 `electron`：调用方传入 `ipcMain` 接收器与校验 adapter。
 */

import type { ExecutionContext } from '@memoflow/transport-contracts';

/**
 * Structural schema interface (avoid a hard Zod dependency in the seam).
 * 结构化的 schema 接口（避免 seam 硬依赖 Zod）。
 */
export interface IpcPayloadSchema<TInput> {
  safeParse(
    data: unknown,
  ):
    | { success: true; data: TInput }
    | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } };
}

/**
 * Minimal structural `ipcMain` shape (no hard `electron` dependency).
 * 最小结构化 `ipcMain` 形态（不硬依赖 `electron`）。
 */
export interface IpcMainLike {
  // `handle`/`removeHandler` are structural seams: the listener parameter is
  // typed loosely so Electron's `IpcMain` (whose listener binds
  // `IpcMainInvokeEvent` and `any[]` args) is assignable without a hard
  // `electron` dependency. Concrete listeners installed through this seam are
  // typed by the helper's own options.
  handle(channel: string, listener: (...args: any[]) => unknown): unknown;
  removeHandler(channel: string): unknown;
}

/** Structural `ipcMain.handle` listener signature. */
export type IpcListener = (event: any, ...args: any[]) => any;

/**
 * Minimal structural `IpcResult` envelope returned by the injected adapter.
 * 注入 adapter 返回的最小结构化 `IpcResult` 信封。
 */
export interface IpcResultEnvelopeLike {
  readonly ok: boolean;
  readonly error?: { readonly code: string; readonly message: string };
}

/**
 * Per-registration channel registry. Every channel installed by one
 * `register()` call is recorded; a failure removes exactly those channels in
 * reverse (LIFO) order and a destroy removes the full channel list.
 * 单次 register 的通道注册表：记录本次安装的通道；失败时只逆序移除本次安装的
 * 通道，destroy 时移除完整通道清单。
 */
export interface IpcChannelRegistry {
  /**
   * Calls `install()` to add the channel and records the channel for teardown.
   * Returns false (without installing) when this registry already recorded the
   * same channel.
   * 通过 `install()` 安装通道并记录以便清理；同一 registry 已记录该通道时返回
   * false 且不重复安装。
   */
  install(channel: string, install: () => void): boolean;
  /**
   * Channels installed so far (installation order).
   * 已安装通道清单（按安装顺序）。
   */
  readonly installed: readonly string[];
  /**
   * Removes every channel installed so far in reverse (LIFO) order. Idempotent:
   * a later call removes nothing further.
   * 逆序（LIFO）移除目前安装的全部通道；幂等，之后调用不再产生移除效果。
   */
  rollback(): void;
  /**
   * Removes an explicit channel list (destroy path). Idempotent.
   * 按显式通道清单移除（destroy 路径）；幂等。
   */
  removeAll(channels: readonly string[]): void;
}

/**
 * Creates the per-registration IPC channel registry.
 * 创建单次注册的 IPC 通道注册表。
 */
export function createIpcChannelRegistry(ipcMain: IpcMainLike): IpcChannelRegistry {
  const installed: string[] = [];
  let rolledBack = false;

  return {
    get installed() {
      return installed;
    },
    install(channel, install) {
      if (installed.includes(channel)) return false;
      install();
      installed.push(channel);
      return true;
    },
    rollback() {
      if (rolledBack) return;
      rolledBack = true;
      for (let i = installed.length - 1; i >= 0; i -= 1) {
        ipcMain.removeHandler(installed[i]!);
      }
    },
    removeAll(channels) {
      for (const channel of channels) ipcMain.removeHandler(channel);
    },
  };
}

/**
 * Options for `registerValidatedIpcChannel`.
 * `registerValidatedIpcChannel` 的选项。
 */
export interface RegisterValidatedIpcChannelOptions<TInput> {
  /** `ipcMain` receiver the channel is installed on. 安装通道的 `ipcMain`。 */
  readonly ipcMain: IpcMainLike;
  /** Channel name to install. 要安装的通道名。 */
  readonly channel: string;
  /** Contract input schema (Zod or structural equivalent). 输入 contract schema。 */
  readonly schema: IpcPayloadSchema<TInput>;
  /**
   * Adapter that validates the schema and calls the controller through the
   * package's authenticated wrapper (the package's `withAuthenticatedValidation`).
   * 通过包自己的鉴权包装器校验 schema 并调用 controller 的 adapter（即包内的
   * `withAuthenticatedValidation`）。
   */
  readonly adapter: (
    schema: IpcPayloadSchema<TInput>,
    controllerFn: (data: TInput, context: ExecutionContext) => Promise<any>,
    projectArgs: (args: unknown) => unknown,
  ) => (event: any, args: unknown) => any;
  /**
   * Controller invoked with the parsed input and the canonical request context.
   * 用已解析输入与 canonical request context 调用 controller。
   */
  readonly controllerFn: (data: TInput, context: ExecutionContext) => Promise<any>;
  /**
   * Wire-shape adapter applied to the single argument object (object payload)
   * or to the collected positional argument array (positional payload).
   * Defaults to the identity function.
   * 应用到单个参数对象（object payload）或收集的参数数组（positional payload）的
   * wire 形状适配器；默认恒等。
   */
  readonly project?: (input: unknown) => unknown;
  /**
   * `'object'` (default) validates the first argument object; `'positional'`
   * collects every argument after the event into an array.
   * `'object'`（默认）校验第一个参数对象；`'positional'` 把 event 之后的所有
   * 参数收集为数组。
   */
  readonly payload?: 'object' | 'positional';
}

/**
 * Installs one validated IPC channel on `ipcMain` and returns the listener.
 * 在 `ipcMain` 上安装一个带校验的 IPC 通道并返回 listener。
 *
 * @returns The installed listener (useful for direct invocation in tests).
 */
export function buildValidatedIpcListener<TInput>(
  options: Omit<RegisterValidatedIpcChannelOptions<TInput>, 'ipcMain' | 'channel'>,
): IpcListener {
  const { schema, adapter, controllerFn, payload = 'object' } = options;
  const userProject = options.project;
  if (payload === 'positional') {
    // Positional channels receive the collected argument array; the projector
    // maps it to the canonical contract request shape.
    const run = adapter(schema, controllerFn, userProject ?? ((args: unknown) => args));
    return (event, ...positionalArgs) => run(event, positionalArgs);
  }
  // Object-payload channels receive the single envelope object; the projector
  // (when given) maps that envelope to the canonical contract request shape.
  const run = adapter(schema, controllerFn, userProject ?? ((args: unknown) => args));
  return (event, args) => run(event, args);
}

export function registerValidatedIpcChannel<TInput>(
  options: RegisterValidatedIpcChannelOptions<TInput>,
): IpcListener {
  const listener = buildValidatedIpcListener(options);
  options.ipcMain.handle(options.channel, listener);
  return listener;
}

/**
 * Options for `registerAuthenticatedIdentityIpcChannel`, the identity-scoped
 * counterpart of `registerValidatedIpcChannel` (for lambdas that only forward
 * `identityId`, e.g. desktop harness modules).
 * `registerAuthenticatedIdentityIpcChannel` 的选项，是
 * `registerValidatedIpcChannel` 的 identity 作用域对应物（供只转发 `identityId`
 * 的桌面装配模块使用）。
 */
export interface RegisterAuthenticatedIdentityIpcChannelOptions<TInput> {
  /** `ipcMain` receiver the channel is installed on. 安装通道的 `ipcMain`。 */
  readonly ipcMain: IpcMainLike;
  /** Channel name to install. 要安装的通道名。 */
  readonly channel: string;
  /** Contract input schema. 输入 contract schema。 */
  readonly schema: IpcPayloadSchema<TInput>;
  /**
   * Message used for the fail-closed `VALIDATION_ERROR` `IpcResult`.
   * fail-closed `VALIDATION_ERROR` `IpcResult` 使用的消息。
   */
  readonly invalidMessage: string;
  /**
   * Identity resolver: resolves the authenticated identityId from the module
   * context (`ctx`) and invokes the inner handler inside the package's
   * `withAuthenticatedIdentity` wrapper.
   * identity 解析器：从模块上下文 (`ctx`) 解析已认证 identityId，并在包自己的
   * `withAuthenticatedIdentity` 包装器内调用 inner handler。
   */
  readonly authenticate: (run: (identityId: string) => Promise<unknown>) => Promise<unknown>;
  /**
   * Handler run with the validated input and resolved identity. Returns the
   * `IpcResult` envelope (or a raw value the wrapper converts).
   * 用已校验输入与 identity 运行的 handler；返回 `IpcResult` 信封（或由包装器
   * 转换的原始值）。
   */
  readonly run: (input: TInput, identityId: string) => Promise<unknown>;
  /** Optional wire-shape projector (object payload default: identity). */
  readonly project?: (input: unknown) => unknown;
}

/**
 * Installs one identity-scoped, schema-validated IPC channel: the wire payload
 * is parsed by `schema` inside the authenticated wrapper; invalid input fails
 * closed with `{ ok: false, error: { code: 'VALIDATION_ERROR', message } }`
 * before `run` is called; the handler returns the value produced by `run`.
 * 安装一个 identity 作用域、带 schema 校验的 IPC 通道：wire payload 在鉴权包装器
 * 内由 `schema` 解析；非法输入在调用 `run` 之前 fail-closed 返回
 * `{ ok: false, error: { code: 'VALIDATION_ERROR', message } }`；handler 返回
 * `run` 的结果。
 */
export function registerAuthenticatedIdentityIpcChannel<TInput>(
  options: RegisterAuthenticatedIdentityIpcChannelOptions<TInput>,
): IpcListener {
  const { ipcMain, channel, schema, invalidMessage, authenticate, run } = options;
  const project = options.project ?? ((input: unknown) => input);
  const listener: IpcListener = (_event, input) =>
    authenticate(async (identityId) => {
      const parsed = schema.safeParse(project(input));
      if (!parsed.success) {
        return { ok: false, error: { code: 'VALIDATION_ERROR', message: invalidMessage } };
      }
      return run(parsed.data, identityId);
    });
  ipcMain.handle(channel, listener);
  return listener;
}
