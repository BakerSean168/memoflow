import { describe, expect, it } from 'vitest';
import { resolveMobileAiGuideState } from './mobile-ai-desktop';

describe('resolveMobileAiGuideState', () => {
  it.each([null, 'ready'] as const)(
    'requires sign-in even with desktop state %s',
    (desktopState) => {
      expect(resolveMobileAiGuideState({ hasSession: false, desktopState })).toBe(
        'sign-in-required',
      );
    },
  );

  it.each([null, 'https://sync.example.com'])(
    'keeps missing desktop state unavailable with server address %s',
    (serverAddress) => {
      const input = { hasSession: true, desktopState: null, serverAddress };
      expect(resolveMobileAiGuideState(input)).toBe('unavailable');
    },
  );

  it.each([
    'unavailable',
    'unpaired',
    'connecting',
    'offline',
    'ready',
    'revoked',
    'account-mismatch',
  ] as const)('preserves reported desktop state %s after sign-in', (desktopState) => {
    expect(resolveMobileAiGuideState({ hasSession: true, desktopState })).toBe(desktopState);
  });
});
