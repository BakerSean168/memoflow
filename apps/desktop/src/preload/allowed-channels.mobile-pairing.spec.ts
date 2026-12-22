import { describe, expect, it } from 'vitest';
import { MobilePairingChannels } from '@memoflow/desktop-contracts';
import { ALLOWED_CHANNELS } from './allowed-channels';

describe('mobile pairing IPC allowlist', () => {
  it('allows every pairing request and state-change channel', () => {
    const allowed = new Set<string>(ALLOWED_CHANNELS);
    for (const channel of Object.values(MobilePairingChannels)) {
      expect(allowed.has(channel)).toBe(true);
    }
  });
});
