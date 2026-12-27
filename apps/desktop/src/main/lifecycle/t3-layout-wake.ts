/**
 * Main-process heartbeat that asks the shell renderer to re-sample the T3
 * surface layout while a native T3 view covers the main window.
 *
 * On macOS a Chromium renderer whose window is occluded gets its timers
 * throttled and, after a while, its timer wakeups moved far into the future
 * (intensive timer throttling), while message tasks keep running. The shell
 * renderer's own `setTimeout`-based settles therefore stop firing silently
 * (Nightly run 52027019113). A `webContents.send` message is not part of the
 * renderer's timer budget, so the main process nudges the shell once a second
 * while any view is attached to the window's content view.
 */

/** Channel the T3 preload exposes through `memoFlowT3.onLayoutWake`. */
export const T3_LAYOUT_WAKE_CHANNEL = 'memoflow:t3-layout-wake';
/** Heartbeat period; keeps the nudge well inside any throttle window. */
export const LAYOUT_WAKE_INTERVAL_MS = 1_000;

export interface T3LayoutWakeTarget {
  readonly contentView?: { readonly children?: readonly unknown[] };
  readonly webContents: {
    isDestroyed?: () => boolean;
    send(channel: string, ...args: unknown[]): void;
  };
  isDestroyed(): boolean;
}

/** True while at least one native child view is layered over the window. */
export function hasAttachedChildViews(window: T3LayoutWakeTarget): boolean {
  return (window.contentView?.children?.length ?? 0) > 0;
}

/**
 * Start waking `window` on a fixed interval until `stop()` is called.
 *
 * The timer is unref'd so it can never keep the process alive on its own.
 */
export function startT3LayoutWake(
  window: T3LayoutWakeTarget,
  intervalMs = LAYOUT_WAKE_INTERVAL_MS,
): () => void {
  const timer = setInterval(() => {
    if (window.isDestroyed() || window.webContents.isDestroyed?.()) return;
    // The view may have been removed since the last tick; nothing to wake then.
    if (!hasAttachedChildViews(window)) return;
    window.webContents.send(T3_LAYOUT_WAKE_CHANNEL);
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
