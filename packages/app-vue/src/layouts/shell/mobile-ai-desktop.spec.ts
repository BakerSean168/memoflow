import { describe, expect, it } from 'vitest';
import {
  createPairingInviteSecretRecord,
  isPairingExpired,
  presentMobileAiPairing,
  resolveMobileAiGuideState,
  resolveMobilePairingScope,
} from './mobile-ai-desktop';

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

describe('mobile pairing scope and projection', () => {
  it('resolves scope from the MemoFlow server origin and resolved identity only', () => {
    expect(
      resolveMobilePairingScope({
        serverOrigin: 'https://memoflow.example.test/',
        identityId: 'account-1',
      }),
    ).toEqual({ serverOrigin: 'https://memoflow.example.test', identityId: 'account-1' });
    // `default` is a placeholder, never a real handshake identity.
    expect(
      resolveMobilePairingScope({
        serverOrigin: 'https://memoflow.example.test',
        identityId: 'default',
      }),
    ).toBeNull();
    expect(
      resolveMobilePairingScope({
        serverOrigin: 'https://memoflow.example.test',
        identityId: null,
      }),
    ).toBeNull();
    expect(resolveMobilePairingScope({ serverOrigin: null, identityId: 'account-1' })).toBeNull();
  });

  it('projects a hidden-record view without credential or accessToken fields', () => {
    const invite = createPairingInviteSecretRecord({
      version: 1,
      baseUrl: 'http://192.168.1.20:4001/',
      environmentId: 'environment-a',
      identityId: 'identity-a',
      profileId: 'profile-a',
      grantId: 'grant-a',
      credential: 'pairing-credential-a',
      label: 'My Desktop',
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
    const view = presentMobileAiPairing(invite);
    expect(view).toEqual({
      added: true,
      kind: 'invite',
      label: 'My Desktop',
      baseUrl: 'http://192.168.1.20:4001',
      expiresAt: '2027-01-01T00:00:00.000Z',
      reason: null,
    });
    expect(JSON.stringify(view)).not.toContain('pairing-credential-a');
    expect('credential' in view).toBe(false);
    expect('accessToken' in view).toBe(false);

    const sessionView = presentMobileAiPairing({
      kind: 'session',
      baseUrl: 'http://192.168.1.20:4001',
      sessionExpiresAt: '2027-01-02T00:00:00.000Z',
    });
    expect(sessionView.expiresAt).toBe('2027-01-02T00:00:00.000Z');
    expect(JSON.stringify(sessionView)).not.toContain('accessToken');
  });

  it('projects an empty view when no record exists', () => {
    expect(presentMobileAiPairing(null)).toEqual({
      added: false,
      kind: null,
      label: null,
      baseUrl: null,
      expiresAt: null,
      reason: null,
    });
  });

  it('evaluates expiry truthfully for every projected kind', () => {
    const now = Date.parse('2026-12-23T00:00:00.000Z');
    const past = '2026-12-22T00:00:00.000Z';
    const future = '2026-12-24T00:00:00.000Z';

    expect(isPairingExpired(null, now)).toBe(false);
    expect(isPairingExpired(presentMobileAiPairing(null), now)).toBe(false);
    expect(
      isPairingExpired(
        presentMobileAiPairing({ kind: 'invite', baseUrl: 'http://desktop.test', expiresAt: past }),
        now,
      ),
    ).toBe(true);
    expect(
      isPairingExpired(
        presentMobileAiPairing({
          kind: 'invite',
          baseUrl: 'http://desktop.test',
          expiresAt: future,
        }),
        now,
      ),
    ).toBe(false);
    expect(
      isPairingExpired(
        presentMobileAiPairing({
          kind: 'session',
          baseUrl: 'http://desktop.test',
          sessionExpiresAt: past,
        }),
        now,
      ),
    ).toBe(true);
    expect(
      isPairingExpired(
        presentMobileAiPairing({ kind: 'legacy', baseUrl: 'http://desktop.test', expiresAt: past }),
        now,
      ),
    ).toBe(true);
    expect(
      isPairingExpired(
        presentMobileAiPairing({
          kind: 'exchange-pending',
          baseUrl: 'http://desktop.test',
        }),
        now,
      ),
    ).toBe(false);
    expect(
      isPairingExpired(
        presentMobileAiPairing({
          kind: 'invalid',
          baseUrl: 'http://desktop.test',
          reason: 'expired',
        }),
        now,
      ),
    ).toBe(true);
    expect(
      isPairingExpired(
        presentMobileAiPairing({
          kind: 'invalid',
          baseUrl: 'http://desktop.test',
          reason: 'rejected',
        }),
        now,
      ),
    ).toBe(false);
    expect(
      isPairingExpired(
        presentMobileAiPairing({
          kind: 'invalid',
          baseUrl: 'http://desktop.test',
          reason: 'exchange-unknown',
        }),
        now,
      ),
    ).toBe(false);
    expect(isPairingExpired({ baseUrl: 'http://desktop.test', expiresAt: past }, now)).toBe(true);
  });
});
