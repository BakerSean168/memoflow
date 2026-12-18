import { QueryClient } from '@tanstack/vue-query';
import { describe, expect, it, vi } from 'vitest';
import { ok } from '@memoflow/transport-contracts/result';
import { createTestServerStateRuntime } from '@routine-ui-test-host/platform/server-state';
import { routineUpcomingQueryKeys } from '@routine-ui-test-host/platform/server-state/query-keys';
import { ROUTINE_UPCOMING_STALE_TIME_MS } from '@routine-ui-test-host/platform/server-state/query-policy';
import { fetchRoutineUpcomingCached } from './routineUpcomingCache';

const deps = { routineUpcomingQueryKeys, ROUTINE_UPCOMING_STALE_TIME_MS };

describe('Routine upcoming projection cache', () => {
  it('refetches a scheduled plan once its due instant passes', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const queryClient = new QueryClient();
    const getUpcomingOccurrences = vi.fn().mockResolvedValue({
      ok: true,
      data: { occurrences: [{ occurrenceAt: 1010, timingStatus: 'scheduled' }] },
    });
    const input = {
      queryClient,
      identityScope: 'identity-1',
      service: { getUpcomingOccurrences },
      start: 0,
      end: 2000,
      includeElapsed: true,
    };
    try {
      await fetchRoutineUpcomingCached(input, deps);
      clock.mockReturnValue(1020);
      await fetchRoutineUpcomingCached(input, deps);
      expect(getUpcomingOccurrences).toHaveBeenCalledTimes(2);
    } finally {
      queryClient.clear();
      clock.mockRestore();
    }
  });

  it('keeps already-due and pending rows cached until the normal stale window', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    const queryClient = new QueryClient();
    const getUpcomingOccurrences = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        occurrences: [
          { occurrenceAt: 9_000, timingStatus: 'overdue' },
          { occurrenceAt: 9_500, timingStatus: 'awaiting-completion' },
        ],
      },
    });
    const input = {
      queryClient,
      identityScope: 'identity-1',
      service: { getUpcomingOccurrences },
      start: 0,
      end: 20_000,
      includeElapsed: true,
    };
    try {
      await fetchRoutineUpcomingCached(input, deps);
      clock.mockReturnValue(20_000);
      await fetchRoutineUpcomingCached(input, deps);
      expect(getUpcomingOccurrences).toHaveBeenCalledTimes(1);
    } finally {
      queryClient.clear();
      clock.mockRestore();
    }
  });

  it('separates interval summaries from the Planner wall-clock projection', async () => {
    const queryClient = new QueryClient();
    const getUpcomingOccurrences = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: { occurrences: [] } })
      .mockResolvedValueOnce({ ok: true, data: { occurrences: [{ routineId: 'elapsed' }] } });
    const input = {
      queryClient,
      identityScope: 'identity-1',
      service: { getUpcomingOccurrences },
      start: 100,
      end: 200,
    };
    expect(await fetchRoutineUpcomingCached(input, deps)).toEqual([]);
    expect(await fetchRoutineUpcomingCached({ ...input, includeElapsed: true }, deps)).toEqual([
      { routineId: 'elapsed' },
    ]);
    expect(getUpcomingOccurrences).toHaveBeenLastCalledWith({
      start: 100,
      end: 200,
      limit: 500,
      includeElapsed: true,
    });
    expect(await fetchRoutineUpcomingCached(input, deps)).toEqual([]);
    expect(getUpcomingOccurrences).toHaveBeenCalledTimes(2);
    queryClient.clear();
  });

  it('refetches an invalidated range inside the stale window and only marks other ranges stale', async () => {
    const runtime = createTestServerStateRuntime();
    const todayStart = Date.UTC(2026, 8, 28);
    const todayEnd = Date.UTC(2026, 8, 29);
    const previousStart = Date.UTC(2026, 8, 27);
    let revision = 1;
    const getUpcomingOccurrences = vi.fn(async ({ start }: { start: number }) =>
      ok({
        occurrences: [
          {
            identityId: 'identity-1',
            routineId: 'routine-1',
            occurrenceKey: `routine-1:${start}:${revision}`,
            title: 'Wind down',
            description: null,
            occurrenceAt: start + 23 * 3_600_000 + 50 * 60_000,
            endAt: null,
            revision,
            editable: false,
          },
        ],
      }),
    );
    const input = {
      queryClient: runtime.queryClient,
      identityScope: 'identity-1',
      service: { getUpcomingOccurrences },
      start: todayStart,
      end: todayEnd,
    };

    const before = await fetchRoutineUpcomingCached(input, deps);
    expect(before[0]?.occurrenceKey).toBe(`routine-1:${todayStart}:1`);
    await fetchRoutineUpcomingCached({ ...input, start: previousStart, end: todayStart }, deps);
    expect(getUpcomingOccurrences).toHaveBeenCalledTimes(2);

    revision = 2;
    await runtime.dispatcher.invalidate({
      target: 'routine-upcoming',
      identityScope: 'identity-1',
      source: 'mutation',
    });

    // Inactive ranges are only marked stale: no eager refetch happened yet.
    expect(getUpcomingOccurrences).toHaveBeenCalledTimes(2);
    expect(
      runtime.queryClient.getQueryState(
        routineUpcomingQueryKeys.range('identity-1', previousStart, todayStart, 500),
      )?.isInvalidated,
    ).toBe(true);

    // The active/mounted range re-reads immediately even though the 30s staleTime has not
    // elapsed, because the owner mutation invalidated the identity-scoped projection.
    const after = await fetchRoutineUpcomingCached(input, deps);
    expect(after[0]?.occurrenceKey).toBe(`routine-1:${todayStart}:2`);
    expect(getUpcomingOccurrences).toHaveBeenCalledTimes(3);

    // Re-entering a previously inactive range reads the new projection too.
    const reentered = await fetchRoutineUpcomingCached(
      {
        ...input,
        start: previousStart,
        end: todayStart,
      },
      deps,
    );
    expect(reentered[0]?.occurrenceKey).toBe(`routine-1:${previousStart}:2`);
    expect(getUpcomingOccurrences).toHaveBeenCalledTimes(4);

    runtime.dispose();
  });
});
