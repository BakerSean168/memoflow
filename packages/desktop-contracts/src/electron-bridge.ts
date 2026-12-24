/**
 * Electron Bridge Contract
 *
 * The Preload-exposed API surface (`contextBridge.exposeInMainWorld`) that the
 * renderer uses to talk to the Electron main process.
 *
 * Issue #1677 Phase 1 moved this pure interface out of `@memoflow/ipc-client`
 * so UI packages no longer depend on a transport implementation package for a
 * type-only contract.
 *
 * @module @memoflow/desktop-contracts/electron-bridge
 */

/**
 * Electron API — exposed by preload via contextBridge.
 */
export interface ElectronBridge {
  /**
   * Invoke a main-process handler and wait for the response.
   */
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;

  /**
   * Listen for main-process push messages.
   * @returns An unsubscribe function that removes this listener.
   */
  on(channel: string, callback: (...args: unknown[]) => void): () => void;

  /**
   * Remove a push-message listener.
   */
  off(channel: string, callback: (...args: unknown[]) => void): void;
}
