/**
 * Run timing, duration formatting and the shared clock.
 *
 * Timing reducers, duration formatting and the shared second-tick clock are
 * adapted from T3 Code (MIT License, Copyright (c) 2026 T3 Tools Inc.,
 * https://github.com/pingdotgg/t3code). Timeline rows are owned by
 * `t3-parity/messages-timeline.logic.ts`.
 */

import type { AssistantRuntimeEvent } from '@memoflow/ai-contracts';
import { ref, toRaw } from 'vue';
import type { ChatItem } from './types';

export interface ChatRunTiming {
  readonly runId: string;
  readonly startedAt: number | null;
  readonly completedAt: number | null;
  readonly pausedDurationMs: number;
  readonly pausedAt?: number | null;
  readonly clockOffsetMs?: number;
  readonly terminalObserved?: boolean;
}

/**
 * Shared store-shaped clock ported from T3 Code `packages/client-runtime/src/clock.ts`.
 * A single timer serves all live rows and clears as soon as the last subscriber leaves.
 */
export interface ClockStore<A> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => A;
}

function makeTickStore<A>(read: () => A, periodMs: number): ClockStore<A> {
  let value = read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  const schedule = () => {
    timer = setTimeout(
      () => {
        timer = undefined;
        const next = read();
        if (next !== value) {
          value = next;
          for (const listener of listeners) listener();
        }
        if (listeners.size > 0 && timer === undefined) schedule();
      },
      periodMs - (Date.now() % periodMs),
    );
  };

  return {
    subscribe: (listener) => {
      if (listeners.size === 0) {
        value = read();
        schedule();
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
    },
    getSnapshot: () => {
      if (timer === undefined) value = read();
      return value;
    },
  };
}

/** Epoch ms floored to the second, advancing on each wall-clock second. */
export const secondTick: ClockStore<number> = makeTickStore(
  () => Math.floor(Date.now() / 1000) * 1000,
  1000,
);

/** Subscribe to `secondTick` only while the document is visible; tears down immediately when hidden/unmounted. */
export function subscribeVisibleSecondTick(onTick: (nowMs: number) => void): () => void {
  let unsubscribeTick: (() => void) | undefined;
  let disposed = false;

  const isVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

  const syncSubscription = () => {
    if (disposed) return;
    if (isVisible()) {
      if (!unsubscribeTick) {
        unsubscribeTick = secondTick.subscribe(() => onTick(Date.now()));
        onTick(Date.now());
      }
    } else if (unsubscribeTick) {
      unsubscribeTick();
      unsubscribeTick = undefined;
    }
  };

  syncSubscription();
  const onVisibilityChange = () => syncSubscription();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return () => {
    disposed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    unsubscribeTick?.();
    unsubscribeTick = undefined;
  };
}

function isZhLocale(locale: string | undefined): boolean {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh');
}

/** Duration formatter ported from T3 Code `packages/shared/src/orchestrationTimingCopy.ts`. */
export function formatDuration(durationMs: number, locale = 'en-US'): string {
  const zh = isZhLocale(locale);
  if (!Number.isFinite(durationMs) || durationMs < 0) return zh ? '0 毫秒' : '0ms';
  if (durationMs < 1_000) {
    const ms = Math.max(1, Math.round(durationMs));
    return zh ? `${ms} 毫秒` : `${ms}ms`;
  }
  if (durationMs < 10_000) {
    const seconds = Math.round(durationMs / 100) / 10;
    return zh ? `${seconds} 秒` : `${seconds}s`;
  }
  const totalSeconds = Math.round(durationMs / 1_000);
  if (totalSeconds < 60) {
    return zh ? `${totalSeconds} 秒` : `${totalSeconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours === 0) {
    return zh ? `${minutes} 分 ${seconds} 秒` : `${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return zh ? `${hours} 小时 ${minutes} 分 ${seconds} 秒` : `${hours}h ${minutes}m ${seconds}s`;
  }
  if (seconds > 0) {
    return zh ? `${hours} 小时 ${seconds} 秒` : `${hours}h ${seconds}s`;
  }
  return zh ? `${hours} 小时` : `${hours}h`;
}

/** Live working timer formatter ported from T3 Code `TimelineWorkGroupRows.logic.ts`. */
export function formatWorkingTimer(elapsedMs: number, locale = 'en-US'): string {
  const zh = isZhLocale(locale);
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return zh ? '0 秒' : '0s';
  const elapsedSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  if (elapsedSeconds < 60) {
    return zh ? `${elapsedSeconds} 秒` : `${elapsedSeconds}s`;
  }
  return formatDuration(elapsedSeconds * 1_000, locale);
}

const itemRunTimingMap = new WeakMap<ChatItem, ChatRunTiming>();
export const runTimingProjectionRevision = ref(0);

function runTimingsEqual(left: ChatRunTiming | undefined, right: ChatRunTiming): boolean {
  if (!left) return false;
  return (
    left.runId === right.runId &&
    left.startedAt === right.startedAt &&
    left.completedAt === right.completedAt &&
    left.pausedDurationMs === right.pausedDurationMs &&
    (left.pausedAt ?? null) === (right.pausedAt ?? null) &&
    (left.clockOffsetMs ?? 0) === (right.clockOffsetMs ?? 0) &&
    Boolean(left.terminalObserved) === Boolean(right.terminalObserved)
  );
}

export function setItemRunTiming(item: ChatItem, timing: ChatRunTiming): void {
  const raw = toRaw(item);
  const existing = itemRunTimingMap.get(raw);
  if (runTimingsEqual(existing, timing)) return;
  itemRunTimingMap.set(raw, timing);
  runTimingProjectionRevision.value += 1;
}

export function getItemRunTiming(item: ChatItem): ChatRunTiming | null {
  const raw = toRaw(item);
  const inline = (raw as ChatItem & { runTiming?: ChatRunTiming }).runTiming;
  return inline ?? itemRunTimingMap.get(raw) ?? null;
}

/**
 * Pure event-driven run timing reducer.
 *
 * Uses only runtime envelope timestamps (`event.createdAt`), never client
 * observation timestamps, for elapsed calculations. Handles duplicate started
 * events, waiting pauses, out-of-order arrivals, and missing terminal/start events.
 */
export function reduceRunTimingOnEvent(
  previous: ChatRunTiming | undefined,
  event: AssistantRuntimeEvent,
  hasPendingWait: boolean,
  clientNowMs = Date.now(),
): ChatRunTiming {
  const sameRun = previous?.runId === event.runId ? previous : undefined;
  const base: ChatRunTiming = sameRun ?? {
    runId: event.runId,
    startedAt: null,
    completedAt: null,
    pausedDurationMs: 0,
    pausedAt: null,
    clockOffsetMs: 0,
    terminalObserved: false,
  };

  if (event.type === 'assistant.run.started') {
    const earliestStart =
      base.startedAt === null ? event.createdAt : Math.min(base.startedAt, event.createdAt);
    const clockOffsetMs =
      base.startedAt === null
        ? event.createdAt > clientNowMs
          ? event.createdAt - clientNowMs
          : 0
        : (base.clockOffsetMs ?? 0);
    // Out-of-order late started after pause/completion keeps existing pause/terminal timestamps clamped.
    const pausedAt =
      base.pausedAt != null ? Math.max(earliestStart, base.pausedAt) : (base.pausedAt ?? null);
    const completedAt = base.completedAt != null ? Math.max(earliestStart, base.completedAt) : null;
    return {
      ...base,
      startedAt: earliestStart,
      pausedAt,
      completedAt,
      clockOffsetMs,
    };
  }

  // Once a terminal outcome is observed for this run, late non-terminal events cannot reopen or shift timing.
  if (base.terminalObserved) {
    return base;
  }

  if (
    event.type === 'assistant.approval.required' ||
    event.type === 'assistant.ask_user.required' ||
    event.type === 'assistant.request.required'
  ) {
    if (base.pausedAt != null) return base;
    const pausedAt =
      base.startedAt !== null ? Math.max(base.startedAt, event.createdAt) : event.createdAt;
    return {
      ...base,
      pausedAt,
    };
  }

  if (
    event.type === 'assistant.approval.resolved' ||
    event.type === 'assistant.ask_user.resolved' ||
    event.type === 'assistant.request.resolved'
  ) {
    if (hasPendingWait || base.pausedAt == null) return base;
    const addedPause = Math.max(0, event.createdAt - base.pausedAt);
    return {
      ...base,
      pausedDurationMs: base.pausedDurationMs + addedPause,
      pausedAt: null,
    };
  }

  if (
    event.type === 'assistant.run.completed' ||
    event.type === 'assistant.run.failed' ||
    event.type === 'assistant.run.cancelled'
  ) {
    const closingPause = base.pausedAt != null ? Math.max(0, event.createdAt - base.pausedAt) : 0;
    const completedAt =
      base.startedAt !== null ? Math.max(base.startedAt, event.createdAt) : event.createdAt;
    return {
      ...base,
      completedAt,
      pausedDurationMs: base.pausedDurationMs + closingPause,
      pausedAt: null,
      terminalObserved: true,
    };
  }

  return base;
}

/**
 * Compute active generation duration in milliseconds from a `ChatRunTiming`.
 * Returns `null` when reliable runtime start/terminal boundaries are absent.
 */
export function computeRunElapsedMs(
  timing: ChatRunTiming | null | undefined,
  liveNowMs?: number,
): number | null {
  if (!timing || timing.startedAt === null || !Number.isFinite(timing.startedAt)) {
    return null;
  }
  const pausedDuration = Number.isFinite(timing.pausedDurationMs)
    ? Math.max(0, timing.pausedDurationMs)
    : 0;
  if (
    timing.terminalObserved &&
    timing.completedAt !== null &&
    Number.isFinite(timing.completedAt)
  ) {
    return Math.max(0, timing.completedAt - timing.startedAt - pausedDuration);
  }
  if (liveNowMs !== undefined && Number.isFinite(liveNowMs)) {
    if (timing.pausedAt != null && Number.isFinite(timing.pausedAt)) {
      return Math.max(0, timing.pausedAt - timing.startedAt - pausedDuration);
    }
    return Math.max(0, liveNowMs + (timing.clockOffsetMs ?? 0) - timing.startedAt - pausedDuration);
  }
  return null;
}

export function isAgentWaiting(item: ChatItem): boolean {
  const pending = (value: { status: string }) =>
    value.status === 'pending' || value.status === 'sending';
  // Recovered ask_user/approval cards can be pending without an open stream.
  return Boolean(
    item.approvals?.some(pending) ||
    item.askUserRequests?.some(pending) ||
    item.nativeRequests?.some(pending),
  );
}
