import { describe, expect, it } from 'vitest';
import { createElapsedTrigger } from './trigger';
import {
  computeDurableElapsedNextOccurrence,
  computeRoutineScheduleRevision,
} from './durable-elapsed';

describe('computeDurableElapsedNextOccurrence', () => {
  const activatedAt = Date.parse('2026-09-28T00:00:00.000Z');

  it('runs three one-minute last-satisfied cycles only after each user completion', () => {
    const trigger = createElapsedTrigger({
      durationMs: 60_000,
      anchor: 'last-satisfied',
    });
    if (trigger.timingOwner !== 'scheduler') throw new Error('expected scheduler trigger');
    const occurrences: Array<{
      occurrenceKey: string;
      sourceRevision: string;
      resolutionState: 'Open' | 'Satisfied';
      resolvedAt: number | null;
    }> = [];
    const dueTimes = [activatedAt + 60_000, activatedAt + 125_000, activatedAt + 190_000];
    for (const dueAt of dueTimes) {
      const next = computeDurableElapsedNextOccurrence({
        routineId: 'minute',
        trigger,
        activatedAt,
        occurrences,
      });
      expect(next?.dueAt).toBe(dueAt);
      occurrences.push({
        occurrenceKey: next!.occurrenceKey,
        sourceRevision: '1',
        resolutionState: 'Open',
        resolvedAt: null,
      });
      expect(
        computeDurableElapsedNextOccurrence({
          routineId: 'minute',
          trigger,
          activatedAt,
          occurrences,
        }),
      ).toBeNull();
      occurrences[occurrences.length - 1] = {
        ...occurrences.at(-1)!,
        resolutionState: 'Satisfied',
        resolvedAt: dueAt + 5_000,
      };
    }
    expect(new Set(occurrences.map((occurrence) => occurrence.occurrenceKey)).size).toBe(3);
  });

  it('uses activation as the cold-start anchor for last-satisfied', () => {
    const trigger = createElapsedTrigger({
      durationMs: 50 * 60_000,
      anchor: 'last-satisfied',
    });
    if (trigger.timingOwner !== 'scheduler') throw new Error('expected scheduler trigger');

    expect(
      computeDurableElapsedNextOccurrence({
        routineId: 'move',
        trigger,
        activatedAt,
        occurrences: [],
      }),
    ).toMatchObject({
      occurrenceKey: 'routine:move:elapsed:activation-' + activatedAt + ':1',
      dueAt: activatedAt + 50 * 60_000,
      runAt: activatedAt + 50 * 60_000,
      generation: 1,
    });
  });

  it('resets last-satisfied to the completion time and starts generation 1 again', () => {
    const trigger = createElapsedTrigger({
      durationMs: 50 * 60_000,
      anchor: 'last-satisfied',
    });
    if (trigger.timingOwner !== 'scheduler') throw new Error('expected scheduler trigger');
    const resolvedAt = activatedAt + 55 * 60_000;

    const next = computeDurableElapsedNextOccurrence({
      routineId: 'move',
      trigger,
      activatedAt,
      occurrences: [
        {
          occurrenceKey: 'routine:move:elapsed:activation-' + activatedAt + ':1',
          sourceRevision: '1',
          resolutionState: 'Satisfied',
          resolvedAt,
        },
      ],
    });

    expect(next).toMatchObject({
      dueAt: resolvedAt + 50 * 60_000,
      generation: 1,
    });
    expect(next?.occurrenceKey).toMatch(
      /^routine:move:elapsed:satisfied-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:1$/,
    );
    expect(next?.occurrenceKey).not.toContain(String(resolvedAt));
  });

  it('derives the next occurrence key from the completed occurrence instead of its completion time', () => {
    const trigger = createElapsedTrigger({
      durationMs: 50 * 60_000,
      anchor: 'last-satisfied',
    });
    if (trigger.timingOwner !== 'scheduler') throw new Error('expected scheduler trigger');
    const completed = {
      occurrenceKey: 'routine:move:elapsed:activation-' + activatedAt + ':1',
      sourceRevision: '1',
      resolutionState: 'Satisfied' as const,
    };
    const earlier = computeDurableElapsedNextOccurrence({
      routineId: 'move',
      trigger,
      activatedAt,
      occurrences: [{ ...completed, resolvedAt: activatedAt + 55 * 60_000 }],
    });
    const later = computeDurableElapsedNextOccurrence({
      routineId: 'move',
      trigger,
      activatedAt,
      occurrences: [{ ...completed, resolvedAt: activatedAt + 80 * 60_000 }],
    });

    expect(earlier?.occurrenceKey).toBe(later?.occurrenceKey);
    expect(earlier?.dueAt).not.toBe(later?.dueAt);
  });

  it('does not arm another generation while the current occurrence remains open', () => {
    const trigger = createElapsedTrigger({
      durationMs: 50 * 60_000,
      anchor: 'routine-activation',
    });
    if (trigger.timingOwner !== 'scheduler') throw new Error('expected scheduler trigger');

    expect(
      computeDurableElapsedNextOccurrence({
        routineId: 'move',
        trigger,
        activatedAt,
        occurrences: [
          {
            occurrenceKey: 'routine:move:elapsed:activation-' + activatedAt + ':1',
            sourceRevision: '1',
            resolutionState: 'Open',
            resolvedAt: null,
          },
        ],
      }),
    ).toBeNull();
  });

  it.each(['activation', 'satisfied'])(
    'blocks a new satisfied anchor while an occurrence on the %s anchor is open',
    (anchor) => {
      const trigger = createElapsedTrigger({ durationMs: 60_000, anchor: 'last-satisfied' });
      if (trigger.timingOwner !== 'scheduler') throw new Error('expected scheduler trigger');
      const resolvedAt = activatedAt + 120_000;
      const open = {
        occurrenceKey: `routine:move:elapsed:${anchor}-${activatedAt}:1`,
        sourceRevision: '1',
        resolutionState: 'Open' as const,
        resolvedAt: null,
      };
      const satisfied = {
        occurrenceKey: 'routine:move:elapsed:other:1',
        sourceRevision: '1',
        resolutionState: 'Satisfied' as const,
        resolvedAt,
      };
      expect(
        computeDurableElapsedNextOccurrence({
          routineId: 'move',
          trigger,
          activatedAt,
          occurrences: [open, satisfied],
        }),
      ).toBeNull();
      expect(
        computeDurableElapsedNextOccurrence({
          routineId: 'move',
          trigger,
          activatedAt,
          occurrences: [{ ...open, resolutionState: 'Expired', resolvedAt }, satisfied],
        }),
      ).toMatchObject({
        dueAt: resolvedAt + 60_000,
      });
      expect(
        computeDurableElapsedNextOccurrence({
          routineId: 'move',
          trigger,
          activatedAt,
          occurrences: [{ ...open, resolutionState: 'Expired', resolvedAt }, satisfied],
        })?.occurrenceKey,
      ).toMatch(
        /^routine:move:elapsed:satisfied-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:1$/,
      );
    },
  );

  it('skips already-past routine-activation boundaries after a late resolution', () => {
    const trigger = createElapsedTrigger({
      durationMs: 50 * 60_000,
      anchor: 'routine-activation',
    });
    if (trigger.timingOwner !== 'scheduler') throw new Error('expected scheduler trigger');
    const resolvedAt = activatedAt + 125 * 60_000;

    expect(
      computeDurableElapsedNextOccurrence({
        routineId: 'move',
        trigger,
        activatedAt,
        occurrences: [
          {
            occurrenceKey: 'routine:move:elapsed:activation-' + activatedAt + ':1',
            sourceRevision: '1',
            resolutionState: 'Skipped',
            resolvedAt,
          },
        ],
      }),
    ).toMatchObject({
      occurrenceKey: 'routine:move:elapsed:activation-' + activatedAt + ':3',
      dueAt: activatedAt + 150 * 60_000,
      generation: 3,
    });
  });

  it('does not reuse satisfaction from before the current activation boundary', () => {
    const trigger = createElapsedTrigger({
      durationMs: 50 * 60_000,
      anchor: 'last-satisfied',
    });
    if (trigger.timingOwner !== 'scheduler') throw new Error('expected scheduler trigger');

    expect(
      computeDurableElapsedNextOccurrence({
        routineId: 'move',
        trigger,
        activatedAt,
        occurrences: [
          {
            occurrenceKey: 'old',
            sourceRevision: '1',
            resolutionState: 'Satisfied',
            resolvedAt: activatedAt - 10_000,
          },
        ],
      }),
    ).toMatchObject({
      occurrenceKey: 'routine:move:elapsed:activation-' + activatedAt + ':1',
    });
  });
  it('isolates revision history and advances multiple generations with stable keys', () => {
    const trigger = createElapsedTrigger({ durationMs: 60_000, anchor: 'routine-activation' });
    if (trigger.timingOwner !== 'scheduler') throw new Error('expected scheduler trigger');
    const input = {
      routineId: 'move',
      trigger,
      activatedAt,
      scheduleRevision: 'v2',
      occurrences: [] as Array<{
        occurrenceKey: string;
        sourceRevision: null;
        resolutionState: 'Open' | 'Satisfied';
        resolvedAt: number | null;
      }>,
    };
    input.occurrences.push({
      occurrenceKey: 'routine:move:elapsed:revision-v1:activation-' + activatedAt + ':1',
      sourceRevision: null,
      resolutionState: 'Open',
      resolvedAt: null,
    });
    for (let generation = 1; generation <= 3; generation++) {
      const next = computeDurableElapsedNextOccurrence(input)!;
      expect(next.generation).toBe(generation);
      expect(computeDurableElapsedNextOccurrence(input)).toEqual(next);
      input.occurrences.push({
        occurrenceKey: next.occurrenceKey,
        sourceRevision: null,
        resolutionState: 'Open',
        resolvedAt: null,
      });
      expect(computeDurableElapsedNextOccurrence(input)).toBeNull();
      Object.assign(input.occurrences.at(-1)!, {
        resolutionState: 'Satisfied',
        resolvedAt: Number(next.dueAt),
      });
    }
  });
});

it('derives stable scheduling revisions independently of presentation and isolates changed intervals', () => {
  const trigger = createElapsedTrigger({ durationMs: 60000 });
  const input = { trigger, activatedAt: 1000, name: 'before' };
  const revision = computeRoutineScheduleRevision(input);
  expect(computeRoutineScheduleRevision({ ...input, activatedAt: new Date(1000) })).toBe(revision);
  expect(
    computeRoutineScheduleRevision({
      ...input,
      trigger: createElapsedTrigger({ durationMs: 120000 }),
    }),
  ).not.toBe(revision);
  expect(computeRoutineScheduleRevision({ ...input, activatedAt: 2000 })).not.toBe(revision);
  if (trigger.timingOwner !== 'scheduler') throw new Error('expected scheduler');
  expect(
    computeDurableElapsedNextOccurrence({
      ...input,
      trigger,
      routineId: 'stable',
      occurrences: [],
      scheduleRevision: revision,
    })?.occurrenceKey,
  ).toContain(encodeURIComponent(revision));
});
