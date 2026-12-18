import { describe, expect, it } from 'vitest';
import {
  readAcpConfigValue,
  readAcpSessionConfig,
  readAcpSessionModes,
  resolveAcpMode,
} from './session-config';

describe('ACP session configuration', () => {
  it('reads a grouped model select with provider names and reasoning levels', () => {
    const config = readAcpSessionConfig({
      configOptions: [
        {
          id: 'model',
          category: 'model',
          type: 'select',
          currentValue: 'pro',
          options: [
            {
              group: 'Vendor',
              name: 'Vendor',
              options: [
                { value: 'pro', name: 'Pro' },
                { value: 'flash', name: 'Flash' },
              ],
            },
          ],
        },
        {
          id: 'thinking_level',
          category: 'thought_level',
          type: 'select',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
    });
    expect(config.selection).toBe('config');
    expect(config.currentModelId).toBe('pro');
    expect(config.models).toEqual([
      {
        id: 'pro',
        name: 'Pro',
        provider: 'Vendor',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
      },
      {
        id: 'flash',
        name: 'Flash',
        provider: 'Vendor',
        reasoningEfforts: ['low', 'medium', 'high'],
        defaultReasoningEffort: 'medium',
      },
    ]);
    expect(config.thinkingConfigId).toBe('thinking_level');
  });

  it('accepts the legacy flat model list only when it is self-consistent', () => {
    expect(
      readAcpSessionConfig({
        models: {
          currentModelId: 'b',
          availableModels: [
            { modelId: 'a', name: 'A' },
            { modelId: 'b', name: 'B' },
          ],
        },
      }),
    ).toMatchObject({ selection: 'models', currentModelId: 'b' });
    expect(() =>
      readAcpSessionConfig({
        models: {
          currentModelId: 'missing',
          availableModels: [{ modelId: 'a', name: 'A' }],
        },
      }),
    ).toThrowError(/selected model|Agent/i);
  });

  it('rejects a model select whose current value is not advertised', () => {
    expect(() =>
      readAcpSessionConfig({
        configOptions: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: 'missing',
            options: [{ value: 'a', name: 'A' }],
          },
        ],
      }),
    ).toThrow();
  });

  it('resolves only recognized unrestricted modes and verifies config read-back', () => {
    const modes = readAcpSessionModes({
      modes: {
        currentModeId: 'default',
        availableModes: [{ id: 'default' }, { id: 'yolo' }],
      },
    })!;
    expect(resolveAcpMode(modes, 'full-access')).toBe('yolo');
    expect(resolveAcpMode(modes, 'approval-required')).toBe('default');
    expect(
      resolveAcpMode({ currentModeId: 'custom', availableModes: [{ id: 'custom' }] }, undefined),
    ).toBeUndefined();
    expect(
      readAcpConfigValue(
        {
          configOptions: [
            { id: 'thinking_level', type: 'select', currentValue: 'high', options: [] },
          ],
        },
        'thinking_level',
      ),
    ).toBe('high');
  });
});
