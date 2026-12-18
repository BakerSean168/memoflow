/**
 * Runtime-local event bus singleton (Issue #1677 Phase 2c).
 *
 * The untyped `CrossPlatformEventBus` singleton lives in the `layer:shared`
 * package so UI packages (`notification-ui`) can subscribe to runtime events
 * without depending on the `layer:infra` utils package. Server composition roots
 * re-export it through `@memoflow/utils/domain` typed by `AppEventRegistry`.
 */

import { CrossPlatformEventBus } from './cross-platform-event-bus';

/** Runtime-local event map used by the shared singleton. */
export type RuntimeEventMap = Record<string, any>;

/**
 * 当前 JavaScript runtime 内的应用事件总线单例。
 *
 * API process、Electron main、Browser renderer 各自拥有独立 runtime；跨进程通信
 * 继续使用 HTTP / IPC / SSE / PowerSync，durable integration event 使用 Outbox/Queue。
 *
 * @see docs/internals/decisions/ADR-033-cross-module-communication-patterns.md
 * @see docs/internals/decisions/ADR-064-emittery-runtime-event-delivery.md
 */
export const eventBus = new CrossPlatformEventBus<RuntimeEventMap>();

// The shared singleton keeps the same debug toggle as the historical
// GlobalEventBus (development builds trace dispatch/on/off).
if (typeof process !== 'undefined' && process.env?.NODE_ENV === 'development') {
  eventBus.setDebugMode(true);
}
