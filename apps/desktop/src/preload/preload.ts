/**
 * @file Electron Preload Script
 * @description
 * Implements a secure `contextBridge` to expose specific API capabilities to the renderer process.
 * Acts as a security barrier, ensuring only authorized IPC channels can be accessed.
 * Follows Electron security best practices (context isolation, sandboxing).
 *
 * The exposed API matches `ElectronBridge` from `@memoflow/desktop-contracts`.
 *
 * @module preload
 */

import { contextBridge, ipcRenderer } from 'electron';
import { ALLOWED_CHANNELS } from './allowed-channels';

// ========== IPC Channel Whitelist ==========
// Security: Only allow communication on these specific channels.

/**
 * @typedef AllowedChannel
 * @description Type representing valid allowed channels.
 */
type AllowedChannel = (typeof ALLOWED_CHANNELS)[number];

// Fast lookup set for allowed channels
const allowedChannelsSet = new Set<string>(ALLOWED_CHANNELS);

/**
 * @function isAllowedChannel
 * @description Validates if a channel string is permitted.
 *
 * @param {string} channel - The channel name to check.
 * @returns {boolean} True if the channel is allowed.
 */
function isAllowedChannel(channel: string): channel is AllowedChannel {
  return allowedChannelsSet.has(channel);
}

// Map to store event listeners for safe removal.
// A callback may be registered on multiple channels, so the wrapped listener
// reference is tracked per (channel, callback) pair. Storing it here (instead of
// on the callback object) keeps it intact across Electron's contextBridge proxy
// boundary, where arbitrary properties set on proxied functions are not visible.
type ListenerCallback = (...args: unknown[]) => void;
// The wrapped listener keeps Electron's real `IpcRendererEvent`-first signature so
// it is assignable to both `ipcRenderer.on`/`removeListener` and the tracking map.
type WrappedListener = (event: Electron.IpcRendererEvent, ...args: unknown[]) => void;
const eventListeners = new Map<string, Map<ListenerCallback, WrappedListener>>();

/**
 * @constant electronAPI
 * @description The API exposed to the renderer process via `window.electronAPI`.
 *
 * Satisfies `ElectronBridge` used by ResultIpcClient and app-vue desktop DI.
 */
const electronAPI = {
  /**
   * @method invoke
   * @description Invokes a main process handler via IPC.
   * Used for request-response communication (e.g., fetching data).
   *
   * @template T The expected return type.
   * @param {string} channel - The IPC channel name.
   * @param {...unknown[]} args - Arguments to pass to the handler.
   * @returns {Promise<T>} A promise that resolves with the handler's result.
   */
  invoke: <T = unknown>(channel: string, ...args: unknown[]): Promise<T> => {
    if (!isAllowedChannel(channel)) {
      return Promise.reject(new Error(`IPC channel "${channel}" is not allowed`));
    }
    return ipcRenderer.invoke(channel, ...args);
  },

  /**
   * @method on
   * @description Registers a listener for messages sent from the main process.
   * Used for push notifications or event updates.
   *
   * @param {string} channel - The IPC channel to listen on.
   * @param {(...args: unknown[]) => void} callback - The function to call when a message is received.
   * @returns {() => void} An unsubscribe function that removes this listener.
   */
  on: (channel: string, callback: ListenerCallback): (() => void) => {
    if (!isAllowedChannel(channel)) {
      console.warn(`IPC channel "${channel}" is not allowed for listening`);
      return () => undefined;
    }

    // Wrap callback to strip the event object from arguments, exposing only data
    const wrappedCallback: WrappedListener = (_event, ...args) => {
      callback(...args);
    };

    // Store the wrapped reference keyed by (channel, callback) so it survives the
    // contextBridge proxy boundary and supports the same callback on many channels.
    let channelListeners = eventListeners.get(channel);
    if (!channelListeners) {
      channelListeners = new Map();
      eventListeners.set(channel, channelListeners);
    }
    // Re-registering the same callback on the same channel is idempotent: drop the
    // stale wrapped listener first so we never attach a duplicate.
    const previous = channelListeners.get(callback);
    if (previous) {
      ipcRenderer.removeListener(channel, previous);
    }
    channelListeners.set(callback, wrappedCallback);

    ipcRenderer.on(channel, wrappedCallback);

    return () => off(channel, callback);
  },

  /**
   * @method off
   * @description Removes a previously registered listener.
   *
   * @param {string} channel - The IPC channel.
   * @param {(...args: unknown[]) => void} callback - The original callback function to remove.
   */
  off: (channel: string, callback: ListenerCallback): void => {
    off(channel, callback);
  },
};

/**
 * @function off
 * @description Removes a listener registered via `electronAPI.on`, using the
 * wrapped reference kept in `eventListeners`.
 */
function off(channel: string, callback: ListenerCallback): void {
  const channelListeners = eventListeners.get(channel);
  const wrappedCallback = channelListeners?.get(callback);
  if (wrappedCallback) {
    ipcRenderer.removeListener(channel, wrappedCallback);
    channelListeners!.delete(callback);
    if (channelListeners!.size === 0) {
      eventListeners.delete(channel);
    }
  }
}

/**
 * @function drainAllListeners
 * @description Removes every listener registered through `electronAPI.on`.
 * Called on window unload so the preload's listeners do not outlive the window.
 */
function drainAllListeners(): void {
  for (const [channel, channelListeners] of eventListeners) {
    for (const wrappedCallback of channelListeners.values()) {
      ipcRenderer.removeListener(channel, wrappedCallback);
    }
  }
  eventListeners.clear();
}

// Drain listeners when the renderer window unloads to avoid leaking them.
// `window` is always present in the real preload (renderer) context; the guard
// keeps the module importable under Node-based unit tests.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('unload', drainAllListeners, { once: true });
}

// Expose the API to the renderer process safely
contextBridge.exposeInMainWorld('electronAPI', electronAPI);

// Export type for TypeScript usage in renderer
export type { ElectronBridge } from '@memoflow/desktop-contracts';
