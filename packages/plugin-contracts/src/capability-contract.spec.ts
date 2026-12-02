import { describe, expect, it } from 'vitest';
import type { CapabilityDescriptor } from './index';

describe('capability wire descriptor', () => {
  it('can cross a JSON boundary without implementation handles', () => {
    const descriptor: CapabilityDescriptor = {
      id: 'memoflow.goal.read:selected',
      apiVersion: 1,
      owner: 'goal',
      kind: 'query',
      inputSchemaRef: 'goal/selected',
      outputSchemaRef: 'goal/GetGoalRes',
      effects: ['read'],
      surfaces: ['desktop'],
      timeoutMs: 5000,
      idempotency: 'none',
    };
    expect(JSON.parse(JSON.stringify(descriptor))).toEqual(descriptor);
  });
});
