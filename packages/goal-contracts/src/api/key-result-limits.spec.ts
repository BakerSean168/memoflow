import { describe, expect, it } from 'vitest';
import {
  KEY_RESULT_DESCRIPTION_MAX_LENGTH,
  KEY_RESULT_TITLE_MAX_LENGTH,
} from '../value-objects/key-result-limits';
import { KeyResultInputSchema } from './key-result-input.schema';
import { UpdateGoalSchema } from './goal-crud.dto';
import { UpdateKeyResultSchema } from './key-result.dto';

describe('key result text limits', () => {
  const baseInput = {
    title: 'KR',
    description: null,
    initialValue: 0,
    currentValue: 0,
    targetValue: 1,
    unit: null,
    weight: 3,
  };

  it('accepts the boundary and rejects longer create values', () => {
    expect(
      KeyResultInputSchema.safeParse({
        ...baseInput,
        title: 'x'.repeat(KEY_RESULT_TITLE_MAX_LENGTH),
        description: 'y'.repeat(KEY_RESULT_DESCRIPTION_MAX_LENGTH),
      }).success,
    ).toBe(true);

    expect(
      KeyResultInputSchema.safeParse({
        ...baseInput,
        title: 'x'.repeat(KEY_RESULT_TITLE_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);

    expect(
      KeyResultInputSchema.safeParse({
        ...baseInput,
        description: 'y'.repeat(KEY_RESULT_DESCRIPTION_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
  });

  it('accepts a tracking seed only on creation, never in either definition edit', () => {
    const id = 'IKeyResultId_550e8400-e29b-41d4-a716-446655440001';
    const edit = { expectedVersion: 1, calculationMethod: 'Average' };
    expect(UpdateKeyResultSchema.safeParse(edit).success).toBe(true);
    expect(UpdateKeyResultSchema.safeParse({ ...edit, currentValue: 30 }).success).toBe(false);
    const existing = { id, title: 'Existing KR', targetValue: 100, calculationMethod: 'Average' };
    const parse = (kr: unknown) =>
      UpdateGoalSchema.safeParse({ expectedVersion: 1, keyResults: [kr] }).success;
    expect(parse(existing)).toBe(true);
    expect(parse({ ...existing, currentValue: 30 })).toBe(false);
    expect(parse({ ...baseInput, currentValue: 5 })).toBe(true);
  });

  it('applies the same limits to standalone KR updates', () => {
    expect(
      UpdateKeyResultSchema.safeParse({
        expectedVersion: 1,
        title: 'x'.repeat(KEY_RESULT_TITLE_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);

    expect(
      UpdateKeyResultSchema.safeParse({
        expectedVersion: 1,
        description: 'y'.repeat(KEY_RESULT_DESCRIPTION_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
  });
});
