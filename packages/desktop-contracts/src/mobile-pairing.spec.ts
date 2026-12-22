import { describe, expect, it } from 'vitest';
import {
  MOBILE_PAIRING_INVITE_PREFIX,
  createMobilePairingQrUri,
  decodeMobilePairingInvite,
  encodeMobilePairingInvite,
  parseMobilePairingQrUri,
  type MobilePairingInvitePayload,
} from './mobile-pairing';

const NOW = Date.parse('2026-12-23T12:00:00.000Z');

function payload(overrides: Partial<MobilePairingInvitePayload> = {}): MobilePairingInvitePayload {
  return {
    version: 1,
    baseUrl: 'http://192.168.1.20:4001/',
    environmentId: 'environment-a',
    identityId: 'identity-a',
    profileId: 'profile-a',
    grantId: 'grant-a',
    credential: 'pairing-credential-a',
    label: 'Phone',
    expiresAt: '2026-12-23T12:05:00.000Z',
    ...overrides,
  };
}

describe('mobile pairing invite payload', () => {
  it('round-trips an invite code and builds the QR URI', () => {
    const code = encodeMobilePairingInvite(payload(), { now: NOW });
    expect(code.startsWith(MOBILE_PAIRING_INVITE_PREFIX)).toBe(true);
    expect(decodeMobilePairingInvite(code, { now: NOW })).toMatchObject({
      ...payload(),
      baseUrl: 'http://192.168.1.20:4001',
    });
    const uri = createMobilePairingQrUri(code);
    expect(uri.startsWith('memoflow://pair?code=')).toBe(true);
    expect(parseMobilePairingQrUri(uri)).toBe(code);
  });

  it('accepts https without embedded credentials', () => {
    const code = encodeMobilePairingInvite(
      payload({ baseUrl: 'https://desktop.example.test:4443' }),
      { now: NOW },
    );
    expect(decodeMobilePairingInvite(code, { now: NOW }).baseUrl).toBe(
      'https://desktop.example.test:4443',
    );
  });

  it.each([
    'ftp://192.168.1.20:4001',
    'ws://192.168.1.20:4001',
    'http://user:pass@192.168.1.20:4001',
    'not-a-url',
    '',
  ])('rejects non-http(s) or empty baseUrl %j', (baseUrl) => {
    expect(() => encodeMobilePairingInvite(payload({ baseUrl }), { now: NOW })).toThrow();
  });

  it.each([
    { environmentId: '' },
    { identityId: ' ' },
    { profileId: '' },
    { grantId: '' },
    { credential: '' },
    { label: '' },
  ])('rejects empty required fields %j', (overrides) => {
    expect(() => encodeMobilePairingInvite(payload(overrides), { now: NOW })).toThrow();
  });

  it('rejects expired invites on encode and decode', () => {
    expect(() =>
      encodeMobilePairingInvite(payload({ expiresAt: '2026-12-23T11:59:59.000Z' }), { now: NOW }),
    ).toThrow(/expired/u);
    const code = encodeMobilePairingInvite(payload(), { now: NOW });
    expect(() =>
      decodeMobilePairingInvite(code, { now: Date.parse('2026-12-23T12:05:00.000Z') }),
    ).toThrow(/expired/u);
  });

  it('rejects tampered, truncated and non-JSON codes', () => {
    const code = encodeMobilePairingInvite(payload(), { now: NOW });
    const tampered = `${code.slice(0, -2)}${code.endsWith('AA') ? 'BB' : 'AA'}`;
    expect(() => decodeMobilePairingInvite(tampered, { now: NOW })).toThrow();
    expect(() => decodeMobilePairingInvite(code.slice(0, -4), { now: NOW })).toThrow();
    expect(() => decodeMobilePairingInvite('MFPAIR1:!!!', { now: NOW })).toThrow();
    expect(() => decodeMobilePairingInvite('MFPAIR2:AAAA', { now: NOW })).toThrow();
    expect(() => decodeMobilePairingInvite(btoa('{}'), { now: NOW })).toThrow();
  });

  it('rejects extra payload fields and wrong versions', () => {
    const extra = {
      ...payload(),
      bootstrapCredential: 'desktop-secret',
    };
    expect(() =>
      encodeMobilePairingInvite(extra as unknown as MobilePairingInvitePayload, { now: NOW }),
    ).toThrow();
    expect(() =>
      encodeMobilePairingInvite(
        { ...payload(), version: 2 } as unknown as MobilePairingInvitePayload,
        {
          now: NOW,
        },
      ),
    ).toThrow();
  });

  it('rejects malformed QR URIs', () => {
    expect(() => createMobilePairingQrUri('PAIR1:abc')).toThrow();
    expect(() => parseMobilePairingQrUri('memoflow://other?code=MFPAIR1:abc')).toThrow();
    expect(() => parseMobilePairingQrUri('memoflow://pair?code=bad')).toThrow();
  });
});
