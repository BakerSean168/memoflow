import { describe, expect, it } from 'vitest';
import type { MobilePairingInviteDTO, MobilePairingStatusDTO } from '@memoflow/desktop-contracts';
import {
  deriveMobilePairingSettingsView,
  formatMobilePairingRemaining,
  presentMobilePairingError,
} from './mobile-pairing-settings.presentation';

const NOW = Date.parse('2026-12-23T12:00:00.000Z');

const disabledStatus = (): MobilePairingStatusDTO => ({
  profileId: 'profile-a',
  remoteAccessEnabled: false,
  lanBaseUrls: [],
});

const enabledStatus = (): MobilePairingStatusDTO => ({
  profileId: 'profile-a',
  remoteAccessEnabled: true,
  lanBaseUrls: ['http://192.168.1.20:4001', 'http://10.0.0.8:4001'],
});

const invite = (overrides: Partial<MobilePairingInviteDTO> = {}): MobilePairingInviteDTO => ({
  code: 'MFPAIR1:pairing-code',
  qrUri: 'memoflow://pair?code=MFPAIR1%3Apairing-code',
  baseUrl: 'http://192.168.1.20:4001',
  expiresAt: '2026-12-23T12:10:05.000Z',
  label: 'Phone',
  ...overrides,
});

describe('deriveMobilePairingSettingsView', () => {
  it('reports loading or error before an authoritative status exists', () => {
    expect(
      deriveMobilePairingSettingsView({
        status: null,
        invite: null,
        now: NOW,
        loading: true,
      }).phase,
    ).toBe('loading');

    expect(
      deriveMobilePairingSettingsView({
        status: null,
        invite: null,
        now: NOW,
        loading: false,
        hasLoadError: true,
      }).phase,
    ).toBe('error');
  });

  it('hides invite and LAN data while remote access is off', () => {
    const view = deriveMobilePairingSettingsView({
      status: disabledStatus(),
      invite: invite(),
      now: NOW,
    });
    expect(view).toEqual({
      phase: 'disabled',
      status: disabledStatus(),
      invite: null,
      lanBaseUrls: [],
      inviteExpired: false,
    });
  });

  it('shows LAN addresses in the enabled idle state', () => {
    const view = deriveMobilePairingSettingsView({
      status: enabledStatus(),
      invite: null,
      now: NOW,
    });
    expect(view.phase).toBe('enabled-idle');
    expect(view.lanBaseUrls).toEqual(['http://192.168.1.20:4001', 'http://10.0.0.8:4001']);
    expect(view.inviteExpired).toBe(false);
  });

  it('derives remaining duration for an active invite', () => {
    const view = deriveMobilePairingSettingsView({
      status: enabledStatus(),
      invite: invite(),
      now: NOW + 1_000,
    });
    expect(view.phase).toBe('invite');
    expect(view.invite).toEqual({
      code: 'MFPAIR1:pairing-code',
      qrUri: 'memoflow://pair?code=MFPAIR1%3Apairing-code',
      baseUrl: 'http://192.168.1.20:4001',
      expiresAt: '2026-12-23T12:10:05.000Z',
      label: 'Phone',
      remainingSeconds: 604,
    });
    expect(view.inviteExpired).toBe(false);
  });

  it('falls back to enabled idle with an expired notice once the invite expires', () => {
    const atExpiry = deriveMobilePairingSettingsView({
      status: enabledStatus(),
      invite: invite(),
      now: Date.parse('2026-12-23T12:10:05.000Z'),
    });
    expect(atExpiry.phase).toBe('enabled-idle');
    expect(atExpiry.invite).toBeNull();
    expect(atExpiry.inviteExpired).toBe(true);

    const afterClear = deriveMobilePairingSettingsView({
      status: enabledStatus(),
      invite: null,
      now: Date.parse('2026-12-23T12:10:06.000Z'),
      inviteExpiredNotice: true,
    });
    expect(afterClear.phase).toBe('enabled-idle');
    expect(afterClear.inviteExpired).toBe(true);
  });

  it('treats an unparseable expiry as expired and formats remaining time', () => {
    const view = deriveMobilePairingSettingsView({
      status: enabledStatus(),
      invite: invite({ expiresAt: 'not-a-date' }),
      now: NOW,
    });
    expect(view.inviteExpired).toBe(true);
    expect(formatMobilePairingRemaining(605)).toBe('10:05');
    expect(formatMobilePairingRemaining(9)).toBe('00:09');
    expect(formatMobilePairingRemaining(-2)).toBe('00:00');
  });
});

describe('presentMobilePairingError', () => {
  it('maps known failure codes while preserving the backend reason', () => {
    expect(
      presentMobilePairingError(
        { code: 'PROFILE_UNAVAILABLE', message: '当前账户不可用' },
        'fallback',
      ),
    ).toEqual({
      key: 'setting.mobilePairing.errors.profileUnavailable',
      reason: '当前账户不可用',
      code: 'PROFILE_UNAVAILABLE',
    });
    expect(
      presentMobilePairingError(
        { code: 'LAN_ADDRESS_UNAVAILABLE', message: '未找到可用的局域网地址' },
        'fallback',
      ),
    ).toEqual({
      key: 'setting.mobilePairing.errors.lanUnavailable',
      reason: '未找到可用的局域网地址',
      code: 'LAN_ADDRESS_UNAVAILABLE',
    });
    expect(
      presentMobilePairingError(
        { code: 'REMOTE_ACCESS_DISABLED', message: '请先开启局域网远程访问' },
        'fallback',
      ).key,
    ).toBe('setting.mobilePairing.errors.remoteAccessDisabled');
  });

  it('falls back for unknown or empty error details', () => {
    expect(presentMobilePairingError(new Error('socket closed'), 'unknown reason')).toEqual({
      key: 'setting.mobilePairing.errors.operationFailed',
      reason: 'socket closed',
      code: 'MOBILE_PAIRING_FAILED',
    });
    expect(presentMobilePairingError({ code: 'CUSTOM', message: '  ' }, 'fallback')).toEqual({
      key: 'setting.mobilePairing.errors.operationFailed',
      reason: 'fallback',
      code: 'CUSTOM',
    });
  });
});
