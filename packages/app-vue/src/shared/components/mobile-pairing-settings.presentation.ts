import type { MobilePairingInviteDTO, MobilePairingStatusDTO } from '@memoflow/desktop-contracts';

export type MobilePairingSettingsPhase =
  | 'loading'
  | 'error'
  | 'disabled'
  | 'enabled-idle'
  | 'invite';

export interface MobilePairingInviteView {
  readonly code: string;
  readonly qrUri: string;
  readonly baseUrl: string;
  readonly expiresAt: string;
  readonly label?: string;
  readonly remainingSeconds: number;
}

export interface MobilePairingSettingsView {
  readonly phase: MobilePairingSettingsPhase;
  readonly status: MobilePairingStatusDTO | null;
  readonly invite: MobilePairingInviteView | null;
  readonly lanBaseUrls: readonly string[];
  readonly inviteExpired: boolean;
}

export interface DeriveMobilePairingSettingsViewInput {
  readonly status: MobilePairingStatusDTO | null;
  readonly invite: MobilePairingInviteDTO | null;
  readonly now: number;
  readonly loading?: boolean;
  readonly hasLoadError?: boolean;
  readonly inviteExpiredNotice?: boolean;
}

/**
 * Derive the visible settings state from the authoritative status, the
 * in-memory invite credential and the current clock. An expired invite always
 * falls back to the enabled-without-invite state while keeping the expired
 * notice visible until the user generates a new code or disables the switch.
 */
export function deriveMobilePairingSettingsView(
  input: DeriveMobilePairingSettingsViewInput,
): MobilePairingSettingsView {
  const { status, invite, now } = input;

  if (!status) {
    const phase: MobilePairingSettingsPhase = input.loading
      ? 'loading'
      : input.hasLoadError
        ? 'error'
        : 'loading';
    return {
      phase,
      status: null,
      invite: null,
      lanBaseUrls: [],
      inviteExpired: false,
    };
  }

  if (!status.remoteAccessEnabled) {
    return {
      phase: 'disabled',
      status,
      invite: null,
      lanBaseUrls: [],
      inviteExpired: false,
    };
  }

  const lanBaseUrls = [...status.lanBaseUrls];
  if (invite) {
    const expiresAtMs = Date.parse(invite.expiresAt);
    if (Number.isFinite(expiresAtMs) && expiresAtMs > now) {
      return {
        phase: 'invite',
        status,
        invite: {
          code: invite.code,
          qrUri: invite.qrUri,
          baseUrl: invite.baseUrl,
          expiresAt: invite.expiresAt,
          ...(invite.label ? { label: invite.label } : {}),
          remainingSeconds: Math.max(1, Math.ceil((expiresAtMs - now) / 1000)),
        },
        lanBaseUrls,
        inviteExpired: false,
      };
    }
    return {
      phase: 'enabled-idle',
      status,
      invite: null,
      lanBaseUrls,
      inviteExpired: true,
    };
  }

  return {
    phase: 'enabled-idle',
    status,
    invite: null,
    lanBaseUrls,
    inviteExpired: Boolean(input.inviteExpiredNotice),
  };
}

export function formatMobilePairingRemaining(seconds: number): string {
  const total = Math.max(0, Math.ceil(seconds));
  const minutes = Math.floor(total / 60);
  const remaining = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(remaining).padStart(2, '0')}`;
}

export interface MobilePairingErrorInfo {
  readonly code: string;
  readonly message: string;
}

export interface MobilePairingErrorPresentation {
  readonly key: string;
  readonly reason: string;
  readonly code: string;
}

const MOBILE_PAIRING_ERROR_KEYS: Record<string, string> = {
  PROFILE_UNAVAILABLE: 'setting.mobilePairing.errors.profileUnavailable',
  INVALID_REQUEST: 'setting.mobilePairing.errors.invalidRequest',
  REMOTE_ACCESS_DISABLED: 'setting.mobilePairing.errors.remoteAccessDisabled',
  PAIRING_UNAVAILABLE: 'setting.mobilePairing.errors.pairingUnavailable',
  LAN_ADDRESS_UNAVAILABLE: 'setting.mobilePairing.errors.lanUnavailable',
};

export function normalizeMobilePairingError(error: unknown): MobilePairingErrorInfo {
  if (error && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown };
    const code =
      typeof record.code === 'string' && record.code.trim().length > 0
        ? record.code.trim()
        : 'MOBILE_PAIRING_FAILED';
    const message = typeof record.message === 'string' ? record.message.trim() : '';
    return { code, message };
  }
  if (typeof error === 'string') {
    return { code: 'MOBILE_PAIRING_FAILED', message: error.trim() };
  }
  return { code: 'MOBILE_PAIRING_FAILED', message: '' };
}

/**
 * Map an IPC or backend failure to a localized title key while preserving the
 * backend-provided reason verbatim for the user-facing description.
 */
export function presentMobilePairingError(
  error: unknown,
  fallbackReason: string,
): MobilePairingErrorPresentation {
  const info = normalizeMobilePairingError(error);
  return {
    key: MOBILE_PAIRING_ERROR_KEYS[info.code] ?? 'setting.mobilePairing.errors.operationFailed',
    reason: info.message || fallbackReason,
    code: info.code,
  };
}
