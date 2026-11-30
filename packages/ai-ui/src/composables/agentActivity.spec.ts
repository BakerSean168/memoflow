import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  computeRunElapsedMs,
  formatDuration,
  formatWorkingTimer,
  reduceRunTimingOnEvent,
  secondTick,
  setItemRunTiming,
  subscribeVisibleSecondTick,
  type ChatRunTiming,
} from './agentActivity';
import type { AssistantRuntimeEvent } from '@memoflow/ai-contracts';

afterEach(() => {
  vi.useRealTimers();
});

describe('Run timing reducer and duration formatting', () => {
  function runtimeEvent(
    type: AssistantRuntimeEvent['type'],
    createdAt: number,
    sequence = 1,
    runId = 'run-1',
    data: Record<string, unknown> = {},
  ): AssistantRuntimeEvent {
    return {
      eventId: `${runId}:${sequence}`,
      runId,
      conversationId: 'conv-1',
      sequence,
      createdAt,
      type,
      data,
    } as AssistantRuntimeEvent;
  }

  it('computes elapsed time from runtime started to terminal events excluding approval pauses', () => {
    let timing = reduceRunTimingOnEvent(
      undefined,
      runtimeEvent('assistant.run.started', 1_000, 1),
      false,
      1_000,
    );
    // Duplicate started event must not reset startedAt.
    timing = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.run.started', 2_500, 2),
      false,
      2_500,
    );
    expect(timing.startedAt).toBe(1_000);

    // Waiting for approval pauses generation clock at 3_000ms.
    timing = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.approval.required', 3_000, 3),
      true,
      3_000,
    );
    expect(computeRunElapsedMs(timing, 8_000)).toBe(2_000);

    // Approval resolved at 7_000ms -> 4_000ms excluded.
    timing = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.approval.resolved', 7_000, 4),
      false,
      7_000,
    );
    // Run completes at 10_500ms -> active elapsed = 10_500 - 1_000 - 4_000 = 5_500ms.
    timing = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.run.completed', 10_500, 5, 'run-1', { content: 'ok' }),
      false,
      10_500,
    );
    expect(computeRunElapsedMs(timing)).toBe(5_500);

    // Late non-terminal events after terminal cannot reopen or mutate timing.
    const afterLate = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.run.started', 99_000, 6),
      false,
      99_000,
    );
    expect(computeRunElapsedMs(afterLate)).toBe(5_500);
  });

  it('never fabricates elapsed time when started or terminal events are missing', () => {
    const startedOnly = reduceRunTimingOnEvent(
      undefined,
      runtimeEvent('assistant.run.started', 1_000, 1),
      false,
      1_000,
    );
    expect(computeRunElapsedMs(startedOnly)).toBeNull();

    const terminalWithoutStarted = reduceRunTimingOnEvent(
      undefined,
      runtimeEvent('assistant.run.completed', 5_000, 2, 'run-2', { content: 'ok' }),
      false,
      5_000,
    );
    expect(computeRunElapsedMs(terminalWithoutStarted)).toBeNull();
    expect(computeRunElapsedMs(null)).toBeNull();
  });

  it('handles out-of-order started arriving after pause/terminal events', () => {
    let timing = reduceRunTimingOnEvent(
      undefined,
      runtimeEvent('assistant.approval.required', 4_000, 2),
      true,
      4_000,
    );
    timing = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.run.started', 1_500, 1),
      true,
      1_500,
    );
    timing = reduceRunTimingOnEvent(
      timing,
      runtimeEvent('assistant.run.cancelled', 6_500, 3),
      false,
      6_500,
    );
    expect(computeRunElapsedMs(timing)).toBe(2_500);
  });

  it('formats durations across ms, seconds, minutes, and hours in en-US and zh-CN', () => {
    expect(formatDuration(450, 'en-US')).toBe('450ms');
    expect(formatDuration(4_240, 'en-US')).toBe('4.2s');
    expect(formatDuration(65_000, 'en-US')).toBe('1m 5s');
    expect(formatDuration(3_661_000, 'en-US')).toBe('1h 1m 1s');
    expect(formatWorkingTimer(9_900, 'en-US')).toBe('9s');

    expect(formatDuration(4_240, 'zh-CN')).toBe('4.2 秒');
    expect(formatDuration(65_000, 'zh-CN')).toBe('1 分 5 秒');
    expect(formatWorkingTimer(9_900, 'zh-CN')).toBe('9 秒');
  });

  it('shares a single secondTick timer across subscribers and clears when all unsubscribe', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const a = vi.fn();
    const b = vi.fn();
    const unsubA = subscribeVisibleSecondTick(a);
    const unsubB = secondTick.subscribe(b);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(a).toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
    unsubA();
    expect(vi.getTimerCount()).toBe(1);
    unsubB();
    expect(vi.getTimerCount()).toBe(0);
  });
});
