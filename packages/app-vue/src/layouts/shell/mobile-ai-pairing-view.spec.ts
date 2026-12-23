import { describe, expect, it } from 'vitest';
import type { MobilePairingHandshakeOutcome, PairingSecretRecord } from '../../di/keys';
import {
  applyMobileAiPairingBusy,
  applyMobileAiPairingCancel,
  applyMobileAiPairingDisconnect,
  mobileAiPairingIssueMessageKey,
  mobileAiPairingUnpairErrorKey,
  presentMobileAiPairingRecord,
  resolveMobileAiPairingActionForRecord,
  resolveMobileAiPairingView,
  resolveMobileAiT3ReadonlyView,
} from './mobile-ai-pairing-view';

const NOW = Date.parse('2026-12-23T00:00:00.000Z');
const FUTURE = '2027-01-01T00:00:00.000Z';
const PAST = '2026-12-22T00:00:00.000Z';

const BINDING = {
  baseUrl: 'http://192.168.1.20:4001',
  environmentId: 'environment-a',
  identityId: 'desktop-identity-a',
  profileId: 'profile-a',
  grantId: 'grant-a',
  label: 'Desktop A',
} as const;

const INVITE: PairingSecretRecord = {
  version: 2,
  kind: 'invite',
  ...BINDING,
  credential: 'credential-secret-value',
  expiresAt: FUTURE,
};

const SESSION: PairingSecretRecord = {
  version: 2,
  kind: 'session',
  ...BINDING,
  accessToken: 'access-token-secret-value',
  tokenType: 'Bearer',
  scopes: ['orchestration:read'],
  sessionExpiresAt: FUTURE,
};

const EXCHANGE_PENDING: PairingSecretRecord = {
  version: 2,
  kind: 'exchange-pending',
  ...BINDING,
  startedAt: '2026-12-23T00:00:00.000Z',
};

function readyOutcome(): MobilePairingHandshakeOutcome {
  return {
    status: 'ready',
    session: {
      ...BINDING,
      scopes: ['orchestration:read'],
      sessionExpiresAt: FUTURE,
    },
  };
}

describe('mobile AI pairing page state mapping', () => {
  it('maps every session record kind to an explicit page state', () => {
    expect(resolveMobileAiPairingView({ now: NOW })).toMatchObject({
      state: 'unpaired',
      canRepair: true,
      canConnect: false,
      issue: null,
    });
    expect(resolveMobileAiPairingView({ record: INVITE, now: NOW })).toMatchObject({
      state: 'exchange-pending',
      label: 'Desktop A',
      baseUrl: BINDING.baseUrl,
      environmentId: 'environment-a',
      expiresAt: FUTURE,
      canCancel: true,
      canConnect: false,
    });
    expect(resolveMobileAiPairingView({ record: EXCHANGE_PENDING, now: NOW })).toMatchObject({
      state: 'exchange-pending',
      canCancel: true,
      canConnect: false,
    });
    expect(resolveMobileAiPairingView({ record: SESSION, now: NOW })).toMatchObject({
      state: 'ready',
      connectionStatus: 'connected',
      canDisconnect: true,
      canForget: true,
      canConnect: false,
    });
    expect(
      resolveMobileAiPairingView({
        record: { ...SESSION, sessionExpiresAt: PAST },
        now: NOW,
      }),
    ).toMatchObject({ state: 'invalid', issue: 'expired', canRepair: true });
    expect(
      resolveMobileAiPairingView({
        record: { ...INVITE, expiresAt: PAST },
        now: NOW,
      }),
    ).toMatchObject({ state: 'invalid', issue: 'expired', canRepair: true });
    expect(
      resolveMobileAiPairingView({
        record: { version: 2, kind: 'invalid', ...BINDING, reason: 'expired' },
        now: NOW,
      }),
    ).toMatchObject({ state: 'invalid', issue: 'expired', canRepair: true, canConnect: false });
    expect(
      resolveMobileAiPairingView({
        record: { version: 2, kind: 'invalid', ...BINDING, reason: 'rejected' },
        now: NOW,
      }),
    ).toMatchObject({ state: 'invalid', issue: 'desktop-rejected', canRepair: true });
    expect(
      resolveMobileAiPairingView({
        record: { version: 2, kind: 'invalid', ...BINDING, reason: 'exchange-unknown' },
        now: NOW,
      }),
    ).toMatchObject({
      state: 'uncertain',
      issue: 'exchange-unknown',
      canRepair: true,
      canConnect: false,
      canResend: false,
    });
  });

  it('projects display-safe fields only and never copies credentials or access tokens', () => {
    expect(presentMobileAiPairingRecord(INVITE)).toEqual({
      kind: 'invite',
      label: 'Desktop A',
      baseUrl: BINDING.baseUrl,
      environmentId: 'environment-a',
      expiresAt: FUTURE,
    });
    for (const view of [
      resolveMobileAiPairingView({ record: INVITE, now: NOW }),
      resolveMobileAiPairingView({ record: SESSION, now: NOW }),
      resolveMobileAiPairingView({
        previous: resolveMobileAiPairingView({ record: INVITE, now: NOW }),
        outcome: readyOutcome(),
        now: NOW,
      }),
    ]) {
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain('credential-secret-value');
      expect(serialized).not.toContain('access-token-secret-value');
      expect('credential' in view).toBe(false);
      expect('accessToken' in view).toBe(false);
    }

    const withQuery = resolveMobileAiPairingView({
      record: { ...INVITE, baseUrl: 'http://192.168.1.20:4001/path?token=query-secret' },
      now: NOW,
    });
    expect(withQuery.baseUrl).toBe('http://192.168.1.20:4001');
    expect(JSON.stringify(withQuery)).not.toContain('query-secret');
  });

  it('maps handshake outcomes to explicit state, issue and next-step copy', () => {
    const cases: readonly [MobilePairingHandshakeOutcome, string, string, boolean][] = [
      [
        { status: 'permission-required', code: 'permission-denied' },
        'permission-required',
        'permission-denied',
        true,
      ],
      [
        { status: 'invalid', reason: 'rejected', code: 'environment-mismatch' },
        'invalid',
        'environment-mismatch',
        false,
      ],
      [
        { status: 'invalid', reason: 'expired', code: 'expired-invite' },
        'invalid',
        'expired',
        false,
      ],
      [
        { status: 'retryable', code: 'environment-unreachable' },
        'retryable',
        'network-unreachable',
        true,
      ],
      [
        { status: 'invalid', reason: 'rejected', code: 'exchange-rejected' },
        'invalid',
        'desktop-rejected',
        false,
      ],
      [
        { status: 'new-invite-required', reason: 'exchange-unknown', code: 'exchange-uncertain' },
        'uncertain',
        'exchange-unknown',
        false,
      ],
    ];
    const keys = new Set<string>();
    for (const [outcome, state, issue, canConnect] of cases) {
      const view = resolveMobileAiPairingView({ outcome, now: NOW });
      expect(view.state).toBe(state);
      expect(view.issue).toBe(issue);
      expect(view.canConnect).toBe(canConnect);
      expect(view.canResend).toBe(false);
      const key = mobileAiPairingIssueMessageKey(view.issue);
      expect(key).toBeTruthy();
      expect(key).not.toContain('Error');
      keys.add(key!);
    }
    // Every failure class has its own reason/next-step copy, never one generic message.
    expect(keys.size).toBe(cases.length);
    expect(mobileAiPairingIssueMessageKey(null)).toBeNull();
  });

  it('maps unpair failure classes to distinct fixed secret-free copy keys', () => {
    const storageKey = mobileAiPairingUnpairErrorKey('storage-error');
    const nativeKey = mobileAiPairingUnpairErrorKey('native-unavailable');
    expect(storageKey).toBe('shell.mobile.ai.pairingUnpairErrorStorage');
    expect(nativeKey).toBe('shell.mobile.ai.pairingUnpairErrorNativeUnavailable');
    expect(new Set([storageKey, nativeKey]).size).toBe(2);
    for (const key of [storageKey, nativeKey]) {
      expect(key).not.toMatch(/credential|accessToken|ticket|\?/i);
    }
  });

  it('disables duplicate actions while pending and keeps only cancel available during exchange', () => {
    const pending = resolveMobileAiPairingView({ record: EXCHANGE_PENDING, now: NOW });
    const busyPending = applyMobileAiPairingBusy(pending, true);
    expect(busyPending.pending).toBe(true);
    expect(busyPending.canConnect).toBe(false);
    expect(busyPending.canCancel).toBe(true);
    expect(busyPending.canRepair).toBe(false);

    const ready = resolveMobileAiPairingView({ record: SESSION, now: NOW });
    const busyReady = applyMobileAiPairingBusy(ready, true);
    expect(busyReady.canConnect).toBe(false);
    expect(busyReady.canDisconnect).toBe(false);
    expect(busyReady.canForget).toBe(false);
    expect(busyReady.connectionStatus).toBe('verifying');
  });

  it('never offers a resend action for the uncertain state', () => {
    const uncertain = resolveMobileAiPairingView({
      outcome: {
        status: 'new-invite-required',
        reason: 'exchange-unknown',
        code: 'exchange-uncertain',
      },
      now: NOW,
    });
    expect(uncertain.state).toBe('uncertain');
    expect(uncertain.canResend).toBe(false);
    expect(uncertain.canConnect).toBe(false);
    expect(uncertain.canCancel).toBe(false);
    expect(applyMobileAiPairingBusy(uncertain, true).canResend).toBe(false);
    // A new invite can still be entered, but there is no resend button.
    expect(uncertain.canRepair).toBe(true);
  });

  it('cancels only the local wait and disconnects while keeping the paired record', () => {
    const pending = resolveMobileAiPairingView({ record: EXCHANGE_PENDING, now: NOW });
    const cancelled = applyMobileAiPairingCancel(pending);
    expect(cancelled.state).toBe('uncertain');
    expect(cancelled.issue).toBe('exchange-unknown');
    expect(cancelled.canResend).toBe(false);
    expect(cancelled.canRepair).toBe(true);

    const ready = resolveMobileAiPairingView({ record: SESSION, now: NOW });
    const disconnected = applyMobileAiPairingDisconnect(ready);
    expect(disconnected.state).toBe('ready');
    expect(disconnected.connectionStatus).toBe('disconnected');
    expect(disconnected.canConnect).toBe(true);
    expect(disconnected.canForget).toBe(true);
    expect(disconnected.canDisconnect).toBe(false);
  });

  it('resolves the auto-handshake action for stored records', () => {
    expect(resolveMobileAiPairingActionForRecord(null, NOW)).toBeNull();
    expect(resolveMobileAiPairingActionForRecord(INVITE, NOW)).toBe('connect');
    expect(resolveMobileAiPairingActionForRecord(EXCHANGE_PENDING, NOW)).toBe('connect');
    expect(resolveMobileAiPairingActionForRecord(SESSION, NOW)).toBe('retry');
    expect(resolveMobileAiPairingActionForRecord({ ...INVITE, expiresAt: PAST }, NOW)).toBeNull();
    expect(
      resolveMobileAiPairingActionForRecord({ ...SESSION, sessionExpiresAt: PAST }, NOW),
    ).toBeNull();
    expect(
      resolveMobileAiPairingActionForRecord(
        { version: 2, kind: 'invalid', ...BINDING, reason: 'exchange-unknown' },
        NOW,
      ),
    ).toBeNull();
  });
});

describe('mobile AI read-only T3 session availability view', () => {
  const READY_BINDING = {
    binding: BINDING,
    generation: 3,
  } as const;

  it('maps the five read-only states with concrete reason and next-step copy', () => {
    const cases = [
      [
        { binding: READY_BINDING, unavailable: null },
        'ready',
        null,
        true,
        'shell.mobile.ai.t3ReadonlyReadyLabel',
      ],
      [
        { binding: null, unavailable: 'unpaired' },
        'unpaired',
        'unpaired',
        false,
        'shell.mobile.ai.t3ReadonlyUnpairedLabel',
      ],
      [
        { binding: null, unavailable: 'pending' },
        'pending',
        'pending',
        false,
        'shell.mobile.ai.t3ReadonlyPendingLabel',
      ],
      [
        { binding: null, unavailable: 'expired' },
        'expired',
        'expired',
        false,
        'shell.mobile.ai.t3ReadonlyExpiredLabel',
      ],
      [
        { binding: null, unavailable: 'invalid' },
        'invalid',
        'invalid',
        false,
        'shell.mobile.ai.t3ReadonlyInvalidLabel',
      ],
      [
        { binding: null, unavailable: 'scope-missing' },
        'permission-required',
        'scope-missing',
        false,
        'shell.mobile.ai.t3ReadonlyScopeMissingLabel',
      ],
      [
        { binding: null, unavailable: 'account-mismatch' },
        'permission-required',
        'account-mismatch',
        false,
        'shell.mobile.ai.t3ReadonlyAccountMismatchLabel',
      ],
    ] as const;

    const messageKeys = new Set<string>();
    for (const [availability, state, reason, connectable, labelKey] of cases) {
      const view = resolveMobileAiT3ReadonlyView(availability);
      expect(view.state).toBe(state);
      expect(view.reason).toBe(reason);
      expect(view.connectable).toBe(connectable);
      expect(view.readOnly).toBe(true);
      expect(view.labelKey).toBe(labelKey);
      expect(view.reasonKey).not.toBe(view.labelKey);
      expect(view.nextStepKey).not.toBe(view.labelKey);
      expect(view.nextStepKey).not.toBe(view.reasonKey);
      messageKeys.add(view.reasonKey);
      messageKeys.add(view.nextStepKey);
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain('credential-secret-value');
      expect(serialized).not.toContain('access-token-secret-value');
      expect(serialized).not.toContain('ticket');
      expect(serialized).not.toContain('?');
      expect('dispatchCommand' in view).toBe(false);
      expect('send' in view).toBe(false);
      expect('approve' in view).toBe(false);
    }
    // Every state/issue pair carries its own explicit reason and next step.
    expect(messageKeys.size).toBe(cases.length * 2);
  });

  it('reports host absence, adapter errors and malformed results as explicit unavailable', () => {
    const host = resolveMobileAiT3ReadonlyView(null);
    expect(host).toMatchObject({
      state: 'unavailable',
      reason: 'host-unavailable',
      connectable: false,
      labelKey: 'shell.mobile.ai.t3ReadonlyHostUnavailableLabel',
    });

    const errored = resolveMobileAiT3ReadonlyView(null, { portError: true });
    expect(errored).toMatchObject({
      state: 'unavailable',
      reason: 'port-error',
      connectable: false,
    });
    expect(errored.reason).not.toBe(host.reason);

    const malformed = resolveMobileAiT3ReadonlyView({
      binding: null,
      unavailable: 'unexpected-secret-value',
    } as unknown as Parameters<typeof resolveMobileAiT3ReadonlyView>[0]);
    expect(malformed.state).toBe('unavailable');
    expect(malformed.reason).toBe('port-error');
    expect(JSON.stringify(malformed)).not.toContain('unexpected-secret-value');
  });
});
