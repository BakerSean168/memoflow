import { describe, expect, it, vi } from 'vitest';
import type { PairingScope } from '@memoflow/app-vue/web-core';
import type { T3BrowserSessionSummary } from './browser-session';
import {
  buildT3ThreadPath,
  buildT3ThreadUrl,
  createT3ApprovalNotificationTargetRegistry,
  extractT3ApprovalNotificationTargetFromNotification,
  isT3ApprovalTargetExpired,
  isValidT3ApprovalIdentifier,
  parseT3ApprovalNotificationTarget,
  validateT3ApprovalTargetBinding,
  type T3ApprovalNotificationTarget,
  type T3ApprovalTargetStorageAdapter,
} from './notification-target';

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const FUTURE = '2026-12-26T13:00:00.000Z';
const PAST = '2026-12-26T11:00:00.000Z';

const SCOPE_A: PairingScope = {
  serverOrigin: 'https://memoflow.example.test',
  identityId: 'IdentityId_account-1',
};

const SESSION_A: T3BrowserSessionSummary = {
  mode: 'browser-session',
  baseUrl: 'http://192.168.1.20:4001',
  environmentId: 'env-a',
  identityId: 'desktop-id-a',
  profileId: 'b-profile-a',
  grantId: 'grant-a',
  profileName: 'memoflow_t3_b-profile-a',
  canRecover: true,
};

const TARGET_A: T3ApprovalNotificationTarget = {
  kind: 't3-approval',
  notificationId: 'notif-1',
  identityId: SCOPE_A.identityId,
  environmentId: 'env-a',
  threadId: 'thread-42',
  requestId: 'req-99',
  grantId: 'grant-a',
  serverOrigin: SCOPE_A.serverOrigin,
  baseUrl: SESSION_A.baseUrl,
  profileId: SESSION_A.profileId,
  expiresAt: FUTURE,
};

describe('T3 approval notification target helpers (#1690 C-a-3c-5)', () => {
  it('validates bounded ASCII identifiers and rejects traversal or URL characters', () => {
    expect(isValidT3ApprovalIdentifier('env-a')).toBe(true);
    expect(isValidT3ApprovalIdentifier('thread_123.abc')).toBe(true);
    expect(isValidT3ApprovalIdentifier('')).toBe(false);
    expect(isValidT3ApprovalIdentifier('.')).toBe(false);
    expect(isValidT3ApprovalIdentifier('..')).toBe(false);
    expect(isValidT3ApprovalIdentifier('a/b')).toBe(false);
    expect(isValidT3ApprovalIdentifier('https://evil.test')).toBe(false);
    expect(isValidT3ApprovalIdentifier('thread?x=1')).toBe(false);
    expect(isValidT3ApprovalIdentifier('thread#hash')).toBe(false);
    expect(isValidT3ApprovalIdentifier('x'.repeat(129))).toBe(false);
  });

  it('parses only strict t3-approval target objects and drops invalid payloads', () => {
    expect(parseT3ApprovalNotificationTarget(TARGET_A)).toEqual(TARGET_A);
    expect(
      parseT3ApprovalNotificationTarget({
        ...TARGET_A,
        kind: 'other',
      }),
    ).toBeNull();
    expect(
      parseT3ApprovalNotificationTarget({
        ...TARGET_A,
        threadId: '../etc/passwd',
      }),
    ).toBeNull();
    expect(
      parseT3ApprovalNotificationTarget({
        ...TARGET_A,
        baseUrl: 'http://user:pass@192.168.1.20:4001',
      }),
    ).toBeNull();
    expect(
      parseT3ApprovalNotificationTarget({
        ...TARGET_A,
        baseUrl: 'http://192.168.1.20:4001/pair#token=secret',
      }),
    ).toBeNull();
    expect(
      parseT3ApprovalNotificationTarget({
        ...TARGET_A,
        expiresAt: 'not-a-date',
      }),
    ).toBeNull();
  });

  it('extracts targets only from structured metadata.data or navigationIntent and never from title/body', () => {
    // Ordinary notification mentioning thread ids in title/content must return null.
    expect(
      extractT3ApprovalNotificationTargetFromNotification(
        {
          id: 'notif-plain',
          identityId: SCOPE_A.identityId,
          title: 'Approval for /env-a/thread-42 req-99',
          content: 'Open https://192.168.1.20:4001/env-a/thread-42',
          navigationIntent: {
            route: '/env-a/thread-42',
            params: { grantId: 'grant-a' },
          },
        },
        SCOPE_A.identityId,
      ),
    ).toBeNull();

    // Structured metadata.data target is accepted.
    expect(
      extractT3ApprovalNotificationTargetFromNotification({
        id: 'notif-meta',
        identityId: SCOPE_A.identityId,
        metadata: {
          icon: null,
          image: null,
          color: null,
          sound: null,
          badge: null,
          data: {
            kind: 't3-approval',
            environmentId: 'env-a',
            threadId: 'thread-42',
            requestId: 'req-99',
            grantId: 'grant-a',
          },
        },
      }),
    ).toEqual({
      kind: 't3-approval',
      notificationId: 'notif-meta',
      identityId: SCOPE_A.identityId,
      environmentId: 'env-a',
      threadId: 'thread-42',
      requestId: 'req-99',
      grantId: 'grant-a',
    });

    // Structured navigationIntent target is accepted.
    expect(
      extractT3ApprovalNotificationTargetFromNotification({
        id: 'notif-intent',
        identityId: SCOPE_A.identityId,
        navigationIntent: {
          route: 't3-approval',
          params: {
            environmentId: 'env-a',
            threadId: 'thread-77',
            requestId: 'req-88',
            grantId: 'grant-a',
          },
        },
      }),
    ).toEqual({
      kind: 't3-approval',
      notificationId: 'notif-intent',
      identityId: SCOPE_A.identityId,
      environmentId: 'env-a',
      threadId: 'thread-77',
      requestId: 'req-88',
      grantId: 'grant-a',
    });
  });

  it('constructs the frozen upstream thread path and origin-bound URL', () => {
    expect(buildT3ThreadPath('env-a', 'thread-42')).toBe('/env-a/thread-42');
    expect(buildT3ThreadPath('../evil', 'thread-42')).toBeNull();
    expect(
      buildT3ThreadUrl('http://192.168.1.20:4001', {
        environmentId: 'env-a',
        threadId: 'thread-42',
      }),
    ).toBe('http://192.168.1.20:4001/env-a/thread-42');
    expect(
      buildT3ThreadUrl('http://192.168.1.20:4001/pair#token=x', {
        environmentId: 'env-a',
        threadId: 'thread-42',
      }),
    ).toBeNull();
  });

  it('validates expiry and full binding equality against scope and session summary', () => {
    expect(isT3ApprovalTargetExpired({ expiresAt: PAST }, NOW)).toBe(true);
    expect(isT3ApprovalTargetExpired({ expiresAt: FUTURE }, NOW)).toBe(false);
    expect(isT3ApprovalTargetExpired({}, NOW)).toBe(false);

    expect(
      validateT3ApprovalTargetBinding(TARGET_A, { scope: SCOPE_A, session: SESSION_A }, NOW),
    ).toEqual({ ok: true });
    expect(
      validateT3ApprovalTargetBinding(
        { ...TARGET_A, expiresAt: PAST },
        { scope: SCOPE_A, session: SESSION_A },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'expired' });
    expect(
      validateT3ApprovalTargetBinding(TARGET_A, { scope: null, session: SESSION_A }, NOW),
    ).toEqual({ ok: false, reason: 'missing-identity' });
    expect(
      validateT3ApprovalTargetBinding(
        TARGET_A,
        { scope: { ...SCOPE_A, identityId: 'other' }, session: SESSION_A },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'identity-mismatch' });
    expect(
      validateT3ApprovalTargetBinding(
        TARGET_A,
        { scope: { ...SCOPE_A, serverOrigin: 'https://other.example.test' }, session: SESSION_A },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'origin-mismatch' });
    expect(
      validateT3ApprovalTargetBinding(TARGET_A, { scope: SCOPE_A, session: null }, NOW),
    ).toEqual({ ok: false, reason: 'unpaired' });
    expect(
      validateT3ApprovalTargetBinding(
        TARGET_A,
        { scope: SCOPE_A, session: { ...SESSION_A, canRecover: false } },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'session-unrecoverable' });
    expect(
      validateT3ApprovalTargetBinding(
        TARGET_A,
        { scope: SCOPE_A, session: { ...SESSION_A, baseUrl: 'http://192.168.1.99:4001' } },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'origin-mismatch' });
    expect(
      validateT3ApprovalTargetBinding(
        TARGET_A,
        { scope: SCOPE_A, session: { ...SESSION_A, environmentId: 'env-other' } },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'environment-mismatch' });
    expect(
      validateT3ApprovalTargetBinding(
        TARGET_A,
        { scope: SCOPE_A, session: { ...SESSION_A, profileId: 'b-other' } },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'profile-mismatch' });
    expect(
      validateT3ApprovalTargetBinding(
        TARGET_A,
        { scope: SCOPE_A, session: { ...SESSION_A, grantId: 'grant-other' } },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'grant-mismatch' });
  });

  it('registers, persists, hydrates, evicts and clears targets by identity', async () => {
    let persisted: readonly T3ApprovalNotificationTarget[] = [];
    const storage: T3ApprovalTargetStorageAdapter = {
      load: vi.fn(async () => persisted),
      save: vi.fn(async (targets) => {
        persisted = targets;
      }),
    };

    const registry = createT3ApprovalNotificationTargetRegistry({
      storage,
      maxEntries: 2,
      now: () => NOW,
    });
    registry.register(TARGET_A);
    registry.register({ ...TARGET_A, notificationId: 'notif-2', expiresAt: PAST });
    expect(registry.size()).toBe(1);
    registry.register({ ...TARGET_A, notificationId: 'notif-3', identityId: 'account-2' });
    registry.register({ ...TARGET_A, notificationId: 'notif-4' });
    expect(registry.size()).toBe(2);
    // notif-1 evicted by maxEntries=2
    expect(registry.get(SCOPE_A.identityId, 'notif-1')).toBeNull();
    expect(registry.get('account-2', 'notif-3')).not.toBeNull();
    expect(registry.get(SCOPE_A.identityId, 'notif-4')).not.toBeNull();

    // Cold-start hydration restores persisted sanitized targets.
    const restored = createT3ApprovalNotificationTargetRegistry({
      storage,
      now: () => NOW,
    });
    await restored.hydrate();
    expect(restored.get(SCOPE_A.identityId, 'notif-4')).toEqual({
      ...TARGET_A,
      notificationId: 'notif-4',
    });

    restored.clearForIdentity(SCOPE_A.identityId);
    expect(restored.get(SCOPE_A.identityId, 'notif-4')).toBeNull();
    expect(restored.get('account-2', 'notif-3')).not.toBeNull();
  });
});
