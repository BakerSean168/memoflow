import { describe, expect, it } from 'vitest';
import { InterventionWindowCommandSchema } from './intervention-window';

const target = { occurrenceKey: 'routine:stand:0', version: 2 };

describe('InterventionWindowCommandSchema (ROUTINE-4104)', () => {
  it('binds every command to the observed occurrence and validates snooze duration', () => {
    expect(InterventionWindowCommandSchema.parse({ action: 'complete', ...target })).toEqual({
      action: 'complete',
      ...target,
    });
    expect(
      InterventionWindowCommandSchema.parse({ action: 'snooze', durationMs: 300_000, ...target }),
    ).toEqual({ action: 'snooze', durationMs: 300_000, ...target });
    expect(() =>
      InterventionWindowCommandSchema.parse({ action: 'snooze', durationMs: 0, ...target }),
    ).toThrow();
    expect(() =>
      InterventionWindowCommandSchema.parse({
        action: 'dismiss',
        hiddenOwnerMutation: true,
        ...target,
      }),
    ).toThrow();
  });

  it('requires the occurrenceKey and version the user actually saw', () => {
    expect(() => InterventionWindowCommandSchema.parse({ action: 'complete' })).toThrow();
    expect(() =>
      InterventionWindowCommandSchema.parse({ action: 'complete', occurrenceKey: '', version: 2 }),
    ).toThrow();
    expect(() =>
      InterventionWindowCommandSchema.parse({
        action: 'complete',
        occurrenceKey: 'routine:stand:0',
        version: 0,
      }),
    ).toThrow();
    expect(() =>
      InterventionWindowCommandSchema.parse({
        action: 'snooze',
        durationMs: 300_000,
        occurrenceKey: 'routine:stand:0',
      }),
    ).toThrow();
  });
});
