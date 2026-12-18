import { describe, expect, it } from 'vitest';
import type * as schema from '@agentclientprotocol/sdk';
import { acpElicitationRequest, acpElicitationResponse } from './elicitation-form';

function request(overrides: Record<string, unknown>): schema.CreateElicitationRequest {
  return {
    mode: 'form',
    sessionId: 's',
    message: 'Need input',
    requestedSchema: {
      type: 'object',
      properties: {
        color: { type: 'string', title: 'Color', enum: ['Red', 'Blue'] },
        tags: { type: 'array', title: 'Tags', items: { type: 'string', enum: ['one', 'two'] } },
        note: { type: 'string', title: 'Note' },
      },
      required: ['color'],
    },
    ...overrides,
  } as schema.CreateElicitationRequest;
}

describe('ACP elicitation form mapping', () => {
  it('maps single choice, multi choice and free text to one question request', () => {
    const outcome = acpElicitationRequest(request({}));
    expect(outcome.type).toBe('form');
    if (outcome.type !== 'form') return;
    expect(outcome.form.request.questions).toEqual([
      { id: 'color', prompt: 'Need input', options: ['Red', 'Blue'] },
      { id: 'tags', prompt: 'Need input', options: ['one', 'two'] },
      { id: 'note', prompt: 'Need input', options: [] },
    ]);
  });

  it('accepts answers and keeps the provider value, not its label', () => {
    const outcome = acpElicitationRequest(request({}));
    if (outcome.type !== 'form') throw new Error('expected form');
    expect(
      acpElicitationResponse(outcome.form, [
        { questionId: 'color', values: ['Blue'] },
        { questionId: 'tags', values: ['one', 'two'] },
        { questionId: 'note', values: ['hello'] },
      ]),
    ).toEqual({
      action: 'accept',
      content: { color: 'Blue', tags: ['one', 'two'], note: 'hello' },
    });
  });

  it('declines missing required answers and unknown choice values', () => {
    const outcome = acpElicitationRequest(request({}));
    if (outcome.type !== 'form') throw new Error('expected form');
    expect(acpElicitationResponse(outcome.form, [])).toEqual({ action: 'decline' });
    expect(
      acpElicitationResponse(outcome.form, [{ questionId: 'color', values: ['Green'] }]),
    ).toEqual({ action: 'decline' });
  });

  it('declines URL mode and unsupported property types instead of guessing', () => {
    expect(acpElicitationRequest(request({ mode: 'url' }))).toEqual({ type: 'decline' });
    expect(
      acpElicitationRequest(
        request({
          requestedSchema: {
            type: 'object',
            properties: { count: { type: 'number', title: 'Count' } },
            required: [],
          },
        }),
      ),
    ).toEqual({ type: 'decline' });
  });
});
