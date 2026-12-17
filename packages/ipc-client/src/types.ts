/**
 * IPC Client Types
 *
 * Electron IPC communication types for the Result-mode IPC client.
 *
 * @module @memoflow/ipc-client
 */

import type { ElectronBridge } from '@memoflow/desktop-contracts';

// ============================================================================
// IPC Client Config
// ============================================================================

/**
 * ResultIpcClient configuration.
 */
export interface IpcClientConfig {
  /**
   * ElectronBridge instance from preload.
   */
  bridge: ElectronBridge;

  /**
   * Enable invoke logging (dev only).
   * @default false
   */
  enableLogging?: boolean;

  /**
   * Invoke timeout in milliseconds.
   * @default 30000
   */
  timeout?: number;

  /**
   * Retry once after timeout.
   * @default false
   */
  retryOnTimeout?: boolean;
}

/**
 * Default config for ResultIpcClient.
 */
export const DEFAULT_IPC_CLIENT_CONFIG: Required<
  Pick<IpcClientConfig, 'enableLogging' | 'timeout' | 'retryOnTimeout'>
> = {
  enableLogging: false,
  timeout: 30_000,
  retryOnTimeout: false,
};

// ============================================================================
// Result IPC Client Interface
// ============================================================================

/**
 * Result IPC Client interface
 *
 * All invokes return `Promise<Result<T>>` and never throw.
 * Module IPC adapters depend on this interface; implementation is
 * `ResultIpcClient` from `@memoflow/ipc-client` (injected at the App layer).
 *
 * Optional `getBridge` supports push/event subscriptions (e.g. AI streaming).
 * Simple invoke-only stubs may omit it.
 */
export interface IResultIpcClient {
  invoke<T = unknown>(
    channel: string,
    ...args: unknown[]
  ): Promise<import('@memoflow/transport-contracts/result').Result<T>>;
  getBridge?: () => ElectronBridge | undefined;
}
