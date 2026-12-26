/**
 * Mobile desktop-pairing handshake service (#1690 B2-b2-2).
 *
 * One service instance coordinates the one-time invite → OAuth exchange →
 * session record → `/api/auth/session` verification flow for the active
 * `PairingScope { serverOrigin, identityId }`.
 *
 * Guarantees:
 * - concurrent calls for the same scope share a single in-flight Promise, so
 *   ten taps produce one OAuth exchange;
 * - account switches, logout and unpairing bump a generation and abort the
 *   previous task; a late network response can never write storage or resolve
 *   ready for the new identity;
 * - the one-time credential is only read from the stored invite and
 *   `exchange-pending` is written successfully before the OAuth POST. If that
 *   write fails the POST is never sent;
 * - once the OAuth POST has been sent, timeouts/disconnects never resend the
 *   grant: the record becomes `invalid { reason: 'exchange-unknown' }` and a
 *   new invite is required. A restart with `exchange-pending` does the same;
 * - a session is stored immediately after OAuth succeeds. Verification GET
 *   timeouts keep the session and are retryable; `authenticated: false` or
 *   rejected verification invalidates it;
 * - no raw credential, access token, ticket or URL query string is placed in
 *   an outcome, error or log.
 */
import type {
  MobilePairingBrowserSessionOutcome,
  MobilePairingSessionStore,
  PairingBinding,
  PairingScope,
  PairingSecretRecord,
} from '@memoflow/app-vue/web-core';
import {
  PAIRING_OAUTH_READ_SCOPE,
  PairingHttpError,
  createPairingLocalNetworkPermissionRequester,
  type PairingEnvironmentDescriptor,
  type PairingHttpTransport,
  type PairingSessionState,
} from './pairing-http';
import {
  assertPairingScope,
  beginPairingExchange,
  isLegacyOAuthSessionRecord,
  pairingScopeKey,
} from './pairing-session';

export const PAIRING_ORCHESTRATION_PROTOCOL_VERSION = 2;

export type PairingFailureReason = 'expired' | 'rejected' | 'exchange-unknown';

export type PairingHandshakeCode =
  | 'native-unavailable'
  | 'permission-denied'
  | 'environment-unreachable'
  | 'environment-mismatch'
  | 'protocol-mismatch'
  | 'invalid-target'
  | 'redirect-rejected'
  | 'environment-rejected'
  | 'environment-invalid'
  | 'expired-invite'
  | 'expired-session'
  | 'invalid-record'
  | 'pending-restart'
  | 'pending-storage-failed'
  | 'exchange-uncertain'
  | 'exchange-rejected'
  | 'session-save-failed'
  | 'session-verify-retryable'
  | 'session-verify-rejected'
  | 'storage-error'
  | 'transport-error';

export interface PairingSessionSummary {
  readonly baseUrl: string;
  readonly environmentId: string;
  readonly identityId: string;
  readonly profileId: string;
  readonly grantId: string;
  readonly label?: string;
  readonly scopes: readonly string[];
  readonly sessionExpiresAt: string;
}

export type PairingHandshakeOutcome =
  | { readonly status: 'ready'; readonly session: PairingSessionSummary }
  | MobilePairingBrowserSessionOutcome
  | { readonly status: 'cancelled' }
  | { readonly status: 'unpaired' }
  | { readonly status: 'identity-unresolved' }
  | { readonly status: 'unavailable'; readonly code: 'native-unavailable' }
  | { readonly status: 'permission-required'; readonly code: 'permission-denied' }
  | { readonly status: 'retryable'; readonly code: PairingHandshakeCode }
  | {
      readonly status: 'invalid';
      readonly reason: PairingFailureReason;
      readonly code: PairingHandshakeCode;
    }
  | {
      readonly status: 'new-invite-required';
      readonly reason: PairingFailureReason;
      readonly code: PairingHandshakeCode;
    };

export class PairingHandshakeError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'PairingHandshakeError';
    this.code = code;
  }
}

/** Fixed pending-revoke task kept in secure storage until the desktop is reachable. */
export interface PendingPairingRevoke {
  readonly version: 2;
  readonly kind: 'pending-revoke';
  readonly baseUrl: string;
  readonly grantId: string;
  readonly accessToken: string;
  readonly requestedAt: string;
}

/**
 * Pre-consumption invite diversion hook (#1690 C-a-3c-3).
 * Invoked for a valid, non-expired `invite` record BEFORE `exchange-pending`
 * is persisted or `POST /oauth/token` consumes the one-time credential.
 */
export interface PairingInviteDiversionContext {
  readonly scope: PairingScope;
  readonly invite: PairingSecretRecord & { readonly kind: 'invite' };
  readonly generation: number;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
}

export type PairingInviteDiversionDecision =
  | { readonly action: 'oauth' }
  | { readonly action: 'diverted'; readonly outcome: PairingHandshakeOutcome };

export type PairingInviteDiversionHandler = (
  context: PairingInviteDiversionContext,
) => PairingInviteDiversionDecision | Promise<PairingInviteDiversionDecision>;

export interface MobilePairingHandshakeOptions {
  readonly store: MobilePairingSessionStore;
  readonly transport: PairingHttpTransport | null;
  /** Defaults to whether a transport was provided. */
  readonly nativeAvailable?: boolean;
  /** Defaults to the Capacitor `MobileLan` plugin when present. */
  readonly requestLocalNetworkPermission?: () => Promise<{ readonly granted: boolean }>;
  readonly now?: () => number;
  /** Optional hook invoked after a local invalidation (unpair/logout/switch). */
  readonly onInvalidated?: (reason: 'unpair' | 'logout' | 'switch') => void;
  /** Optional pending-revoke store; kept beside the session store in secure storage. */
  readonly pendingRevokeStore?: PendingPairingRevokeStore | null;
  /**
   * Optional pre-consumption router for one-time invites (#1690 C-a-3c-3).
   * When it returns `{ action: 'diverted', outcome }`, the legacy OAuth flow
   * never writes `exchange-pending` and never calls `describe` or `exchange`.
   */
  readonly divertInvite?: PairingInviteDiversionHandler;
}

export interface PairingForgetOutcome {
  readonly remote: 'revoked' | 'pending' | 'not-needed';
  readonly pendingMessage: string | null;
}

/** Fixed secret-free copy shown when the desktop is offline during unpair. */
export const PAIRING_REVOKE_PENDING_MESSAGE = '已从此手机解除连接，桌面端授权将在重新连接后撤销。';

/** Minimal storage used to persist pending revoke tasks (never a session record). */
export interface PendingPairingRevokeStore {
  load(scope: PairingScope): Promise<PendingPairingRevoke | null>;
  save(scope: PairingScope, task: PendingPairingRevoke): Promise<void>;
  clear(scope: PairingScope): Promise<void>;
}

const STALE = { status: 'cancelled' } as const satisfies PairingHandshakeOutcome;
const STORAGE_RETRY = {
  status: 'retryable',
  code: 'storage-error',
} as const satisfies PairingHandshakeOutcome;
const PERMISSION_REQUIRED = {
  status: 'permission-required',
  code: 'permission-denied',
} as const satisfies PairingHandshakeOutcome;

function toBinding(record: PairingBinding): PairingBinding {
  return {
    baseUrl: record.baseUrl,
    environmentId: record.environmentId,
    identityId: record.identityId,
    profileId: record.profileId,
    grantId: record.grantId,
    ...(record.label !== undefined ? { label: record.label } : {}),
  };
}

function invalidRecord(binding: PairingBinding, reason: PairingFailureReason): PairingSecretRecord {
  return { version: 2, kind: 'invalid', ...toBinding(binding), reason };
}

function sessionSummary(record: PairingSecretRecord & { kind: 'session' }): PairingSessionSummary {
  return {
    baseUrl: record.baseUrl,
    environmentId: record.environmentId,
    identityId: record.identityId,
    profileId: record.profileId,
    grantId: record.grantId,
    ...(record.label !== undefined ? { label: record.label } : {}),
    scopes: [...record.scopes],
    sessionExpiresAt: record.sessionExpiresAt,
  };
}

function errorCode(error: unknown): {
  readonly code: string;
  readonly status?: number;
} {
  if (error instanceof PairingHttpError) {
    return {
      code: error.code,
      ...(error.status !== undefined ? { status: error.status } : {}),
    };
  }
  return { code: 'network-error' };
}

function isTransientStatus(status: number | undefined): boolean {
  return status !== undefined && (status === 408 || status === 429 || status >= 500);
}

/**
 * Upstream `permissions` is the complete set; `scopes` is a legacy
 * compatibility field. Prefer `permissions` when present (an empty array
 * denies and is never bypassed by a stale `scopes` list), fall back to
 * `scopes` only when `permissions` is absent, and deny when both are missing.
 */
function sessionGrantsRequiredScope(state: PairingSessionState): boolean {
  if (state.permissions !== undefined) {
    return state.permissions.includes(PAIRING_OAUTH_READ_SCOPE);
  }
  if (state.scopes !== undefined) return state.scopes.includes(PAIRING_OAUTH_READ_SCOPE);
  return false;
}

interface InFlight {
  readonly key: string;
  readonly generation: number;
  readonly controller: AbortController;
  readonly promise: Promise<PairingHandshakeOutcome>;
}

/**
 * Pairing handshake coordinator. Call `disconnect()` on logout/account change
 * and `forget(scope)` on unpair; both invalidate older in-flight tasks.
 */
export class MobilePairingHandshake {
  private readonly store: MobilePairingSessionStore;
  private readonly transport: PairingHttpTransport | null;
  private readonly nativeAvailable: boolean;
  private readonly requestPermission: (() => Promise<{ readonly granted: boolean }>) | null;
  private readonly now: () => number;
  private readonly pendingStore: PendingPairingRevokeStore | null;
  private readonly onInvalidated: ((reason: 'unpair' | 'logout' | 'switch') => void) | null;
  private readonly divertInvite: PairingInviteDiversionHandler | null;
  private generation = 0;
  private activeScopeKey: string | null = null;
  private inFlight: InFlight | null = null;

  constructor(options: MobilePairingHandshakeOptions) {
    this.store = options.store;
    this.transport = options.transport;
    this.nativeAvailable = options.nativeAvailable ?? options.transport !== null;
    this.requestPermission =
      options.requestLocalNetworkPermission ?? createPairingLocalNetworkPermissionRequester();
    this.now = options.now ?? Date.now;
    this.pendingStore = options.pendingRevokeStore ?? null;
    this.onInvalidated = options.onInvalidated ?? null;
    this.divertInvite = options.divertInvite ?? null;
  }

  connect(scope: PairingScope): Promise<PairingHandshakeOutcome> {
    return this.run(scope);
  }

  retry(scope: PairingScope): Promise<PairingHandshakeOutcome> {
    return this.run(scope);
  }

  /** Logout / account change: abort and invalidate every older task. */
  disconnect(): void {
    this.generation += 1;
    this.activeScopeKey = null;
    this.clearInFlight();
    this.onInvalidated?.('logout');
  }

  /**
   * Unpair: bump generation, abort in-flight work, then attempt the remote
   * revoke while the original account scope is still readable and only after
   * that clear the stored session. When the desktop is unreachable the old
   * session is rejected locally at once and a pending-revoke task stays in
   * secure storage for the reconnect flush; the outcome never claims the
   * remote grant was revoked.
   */
  async forget(scope: PairingScope): Promise<PairingForgetOutcome> {
    const valid = assertPairingScope(scope);
    const key = pairingScopeKey(valid);
    const originalScope = valid;
    this.generation += 1;
    if (this.activeScopeKey === key || this.activeScopeKey === null) {
      this.activeScopeKey = null;
    }
    this.clearInFlight();
    this.onInvalidated?.('unpair');

    let record: PairingSecretRecord | null = null;
    try {
      record = await this.store.load(originalScope);
    } catch {
      record = null;
    }
    let remote: 'revoked' | 'pending' | 'not-needed' = 'not-needed';
    if (record !== null && record.kind === 'session') {
      remote = await this.tryRevokeSelf(originalScope, record.baseUrl, record.accessToken);
      if (remote === 'pending') {
        try {
          await this.pendingStore?.save(originalScope, {
            version: 2,
            kind: 'pending-revoke',
            baseUrl: record.baseUrl,
            grantId: record.grantId,
            accessToken: record.accessToken,
            requestedAt: new Date(this.now()).toISOString(),
          });
        } catch {
          // A failed pending-task write must not leave the old grant usable on
          // this phone: the local session clear below is still attempted.
        }
      }
    }
    try {
      await this.store.clear(originalScope);
    } catch {
      throw new PairingHandshakeError('storage-error', 'Failed to clear pairing session');
    }
    return { remote, pendingMessage: remote === 'pending' ? PAIRING_REVOKE_PENDING_MESSAGE : null };
  }

  /**
   * Flush a pending-revoke task once the desktop is reachable again: revoke
   * the stored access token, never name another client, and clear the task
   * only after the desktop confirmed the revoke.
   */
  async flushPendingRevoke(scope: PairingScope): Promise<'cleared' | 'pending' | 'none'> {
    const valid = assertPairingScope(scope);
    const pending = await this.pendingStore?.load(valid).catch(() => null);
    if (!pending) return 'none';
    if (!this.transport?.revokeSelf) return 'pending';
    try {
      const revoked = await this.transport.revokeSelf(pending.baseUrl, pending.accessToken);
      if (!revoked) return 'pending';
      await this.pendingStore?.clear(valid);
      return 'cleared';
    } catch {
      return 'pending';
    }
  }

  private async tryRevokeSelf(
    scope: PairingScope,
    baseUrl: string,
    accessToken: string,
  ): Promise<'revoked' | 'pending'> {
    if (!this.transport?.revokeSelf) return 'pending';
    const generationAtStart = this.generation;
    try {
      const revoked = await this.transport.revokeSelf(baseUrl, accessToken);
      if (generationAtStart !== this.generation) return 'pending';
      return revoked ? 'revoked' : 'pending';
    } catch {
      return 'pending';
    }
  }

  private clearInFlight(): void {
    if (this.inFlight) {
      try {
        this.inFlight.controller.abort();
      } catch {
        // Abort is best effort.
      }
      this.inFlight = null;
    }
  }

  private isCurrent(generation: number, key: string): boolean {
    return generation === this.generation && this.activeScopeKey === key;
  }

  private async markInvalid(
    scope: PairingScope,
    key: string,
    generation: number,
    binding: PairingBinding,
    reason: PairingFailureReason,
  ): Promise<void> {
    if (!this.isCurrent(generation, key)) return;
    try {
      await this.store.replace(scope, invalidRecord(binding, reason));
    } catch {
      // Best effort; the caller still fails closed without returning secrets.
    }
  }

  private run(scope: PairingScope): Promise<PairingHandshakeOutcome> {
    let valid: PairingScope;
    try {
      valid = assertPairingScope(scope);
    } catch {
      return Promise.resolve({ status: 'identity-unresolved' });
    }
    const key = pairingScopeKey(valid);

    if (this.inFlight && this.inFlight.key === key) {
      return this.inFlight.promise;
    }
    if (this.activeScopeKey !== null && this.activeScopeKey !== key) {
      this.generation += 1;
      this.clearInFlight();
      this.onInvalidated?.('switch');
    }
    this.activeScopeKey = key;
    const generation = this.generation;
    const controller = new AbortController();
    const promise = this.execute(valid, key, generation, controller.signal).catch(
      (): PairingHandshakeOutcome => STORAGE_RETRY,
    );
    const entry: InFlight = { key, generation, controller, promise };
    this.inFlight = entry;
    void promise.finally(() => {
      if (this.inFlight?.promise === promise) this.inFlight = null;
    });
    return promise;
  }

  private async checkPermission(): Promise<boolean> {
    if (!this.requestPermission) return true;
    try {
      const result = await this.requestPermission();
      return result?.granted === true;
    } catch {
      return false;
    }
  }

  private async execute(
    scope: PairingScope,
    key: string,
    generation: number,
    signal: AbortSignal,
  ): Promise<PairingHandshakeOutcome> {
    if (!this.isCurrent(generation, key) || signal.aborted) return STALE;
    if (!this.divertInvite && (!this.transport || !this.nativeAvailable)) {
      return { status: 'unavailable', code: 'native-unavailable' };
    }

    let record: PairingSecretRecord | null;
    try {
      record = await this.store.load(scope);
    } catch {
      return STORAGE_RETRY;
    }
    if (!this.isCurrent(generation, key) || signal.aborted) return STALE;
    if (!record) {
      if (!this.transport || !this.nativeAvailable) {
        return { status: 'unavailable', code: 'native-unavailable' };
      }
      return { status: 'unpaired' };
    }

    if (record.kind === 'exchange-pending') {
      await this.markInvalid(scope, key, generation, record, 'exchange-unknown');
      if (!this.isCurrent(generation, key)) return STALE;
      return {
        status: 'new-invite-required',
        reason: 'exchange-unknown',
        code: 'pending-restart',
      };
    }
    if (record.kind === 'invalid') {
      const code: PairingHandshakeCode =
        record.reason === 'expired'
          ? 'expired-invite'
          : record.reason === 'rejected'
            ? 'environment-rejected'
            : 'invalid-record';
      return { status: 'invalid', reason: record.reason, code };
    }

    if (record.kind === 'invite') {
      const expiresAt = Date.parse(record.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) {
        await this.markInvalid(scope, key, generation, record, 'expired');
        if (!this.isCurrent(generation, key)) return STALE;
        return { status: 'invalid', reason: 'expired', code: 'expired-invite' };
      }
      // Divert before persisting `exchange-pending` or calling `describe`/`exchange`
      // so the one-time credential is never consumed by the legacy OAuth flow.
      if (this.divertInvite) {
        let decision: PairingInviteDiversionDecision;
        try {
          decision = await this.divertInvite({
            scope,
            invite: record,
            generation,
            signal,
            isCurrent: () => this.isCurrent(generation, key) && !signal.aborted,
          });
        } catch {
          if (!this.isCurrent(generation, key) || signal.aborted) return STALE;
          return STORAGE_RETRY;
        }
        if (!this.isCurrent(generation, key) || signal.aborted) return STALE;
        if (decision.action === 'diverted') {
          return decision.outcome;
        }
      }
      if (!this.transport || !this.nativeAvailable) {
        return { status: 'unavailable', code: 'native-unavailable' };
      }
    } else if (isLegacyOAuthSessionRecord(record)) {
      if (!this.transport || !this.nativeAvailable) {
        return { status: 'unavailable', code: 'native-unavailable' };
      }
      const expiresAt = Date.parse(record.sessionExpiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= this.now()) {
        await this.markInvalid(scope, key, generation, record, 'expired');
        if (!this.isCurrent(generation, key)) return STALE;
        return { status: 'invalid', reason: 'expired', code: 'expired-session' };
      }
    } else {
      return { status: 'invalid', reason: 'rejected', code: 'invalid-record' };
    }

    if (!(await this.checkPermission())) {
      if (!this.isCurrent(generation, key) || signal.aborted) return STALE;
      return PERMISSION_REQUIRED;
    }
    if (!this.isCurrent(generation, key) || signal.aborted) return STALE;

    let descriptor: PairingEnvironmentDescriptor;
    try {
      descriptor = await this.transport.describe(record.baseUrl, signal);
    } catch (error) {
      return this.handleDescribeError(scope, key, generation, record, error, signal);
    }
    if (!this.isCurrent(generation, key) || signal.aborted) return STALE;
    if (descriptor.environmentId !== record.environmentId) {
      await this.markInvalid(scope, key, generation, record, 'rejected');
      if (!this.isCurrent(generation, key)) return STALE;
      return {
        status: 'invalid',
        reason: 'rejected',
        code: 'environment-mismatch',
      };
    }
    if (descriptor.orchestrationProtocolVersion !== PAIRING_ORCHESTRATION_PROTOCOL_VERSION) {
      await this.markInvalid(scope, key, generation, record, 'rejected');
      if (!this.isCurrent(generation, key)) return STALE;
      return {
        status: 'invalid',
        reason: 'rejected',
        code: 'protocol-mismatch',
      };
    }

    if (record.kind === 'session') {
      return this.verifySession(scope, key, generation, record, signal);
    }
    return this.exchangeInvite(scope, key, generation, record, signal);
  }

  private async handleDescribeError(
    scope: PairingScope,
    key: string,
    generation: number,
    record: PairingSecretRecord,
    error: unknown,
    signal: AbortSignal,
  ): Promise<PairingHandshakeOutcome> {
    if (signal.aborted || !this.isCurrent(generation, key)) return STALE;
    const { code, status } = errorCode(error);
    if (code === 'aborted') return STALE;
    if (code === 'permission-denied') return PERMISSION_REQUIRED;
    if (
      code === 'timeout' ||
      code === 'network-error' ||
      (code === 'http-status' && isTransientStatus(status))
    ) {
      return {
        status: 'retryable',
        code: 'environment-unreachable',
      };
    }
    await this.markInvalid(scope, key, generation, record, 'rejected');
    if (!this.isCurrent(generation, key)) return STALE;
    if (code === 'redirect-rejected') {
      return {
        status: 'invalid',
        reason: 'rejected',
        code: 'redirect-rejected',
      };
    }
    if (code === 'invalid-target') {
      return {
        status: 'invalid',
        reason: 'rejected',
        code: 'invalid-target',
      };
    }
    return {
      status: 'invalid',
      reason: 'rejected',
      code: code === 'invalid-response' ? 'environment-invalid' : 'environment-rejected',
    };
  }

  private async exchangeInvite(
    scope: PairingScope,
    key: string,
    generation: number,
    record: PairingSecretRecord & { kind: 'invite' },
    signal: AbortSignal,
  ): Promise<PairingHandshakeOutcome> {
    const binding = toBinding(record);
    const baseUrl = record.baseUrl;
    const pending = beginPairingExchange(record, new Date(this.now()).toISOString());

    if (!this.isCurrent(generation, key) || signal.aborted) return STALE;
    try {
      await this.store.replace(scope, pending);
    } catch {
      if (!this.isCurrent(generation, key) || signal.aborted) return STALE;
      return { status: 'retryable', code: 'pending-storage-failed' };
    }
    if (!this.isCurrent(generation, key) || signal.aborted) return STALE;

    let token: {
      readonly accessToken: string;
      readonly scopes: readonly string[];
      readonly expiresInSeconds: number;
    };
    try {
      token = await this.transport!.exchange(baseUrl, record.credential, signal);
    } catch (error) {
      return this.handleExchangeError(scope, key, generation, binding, error, signal);
    }
    if (!this.isCurrent(generation, key) || signal.aborted) return STALE;

    const accessToken = token.accessToken;
    const scopes = [...token.scopes];
    const sessionExpiresAt = new Date(
      this.now() + Math.max(0, token.expiresInSeconds) * 1000,
    ).toISOString();
    const sessionRecord: PairingSecretRecord & { kind: 'session' } = {
      version: 2,
      kind: 'session',
      ...binding,
      accessToken,
      tokenType: 'Bearer',
      scopes,
      sessionExpiresAt,
    };

    if (!this.isCurrent(generation, key) || signal.aborted) {
      return STALE;
    }
    try {
      await this.store.replace(scope, sessionRecord);
    } catch {
      // Never resend the one-time credential: drop the in-memory token, mark
      // the pairing uncertain and require a new invite.
      await this.markInvalid(scope, key, generation, binding, 'exchange-unknown');
      if (!this.isCurrent(generation, key)) return STALE;
      return {
        status: 'new-invite-required',
        reason: 'exchange-unknown',
        code: 'session-save-failed',
      };
    }
    if (!this.isCurrent(generation, key) || signal.aborted) return STALE;

    return this.verifySession(scope, key, generation, sessionRecord, signal);
  }

  private async handleExchangeError(
    scope: PairingScope,
    key: string,
    generation: number,
    binding: PairingBinding,
    error: unknown,
    signal: AbortSignal,
  ): Promise<PairingHandshakeOutcome> {
    if (signal.aborted || !this.isCurrent(generation, key)) return STALE;
    const { code, status } = errorCode(error);
    if (code === 'aborted') return STALE;
    if (code === 'permission-denied') return PERMISSION_REQUIRED;
    if (
      code === 'http-status' &&
      status !== undefined &&
      status >= 400 &&
      status < 500 &&
      !isTransientStatus(status)
    ) {
      await this.markInvalid(scope, key, generation, binding, 'rejected');
      if (!this.isCurrent(generation, key)) return STALE;
      return {
        status: 'invalid',
        reason: 'rejected',
        code: 'exchange-rejected',
      };
    }
    // Timeout, disconnect, redirect, malformed 2xx or 5xx after the POST was
    // sent: the one-time credential may already be consumed. Never resend it.
    await this.markInvalid(scope, key, generation, binding, 'exchange-unknown');
    if (!this.isCurrent(generation, key)) return STALE;
    return {
      status: 'new-invite-required',
      reason: 'exchange-unknown',
      code: code === 'redirect-rejected' ? 'redirect-rejected' : 'exchange-uncertain',
    };
  }

  private async verifySession(
    scope: PairingScope,
    key: string,
    generation: number,
    record: PairingSecretRecord & { kind: 'session' },
    signal: AbortSignal,
  ): Promise<PairingHandshakeOutcome> {
    let verified: PairingSessionState;
    try {
      verified = await this.transport!.session(record.baseUrl, record.accessToken, signal);
    } catch (error) {
      return this.handleVerifyError(scope, key, generation, record, error, signal);
    }
    if (signal.aborted || !this.isCurrent(generation, key)) return STALE;
    if (!verified.authenticated || !sessionGrantsRequiredScope(verified)) {
      await this.markInvalid(scope, key, generation, record, 'rejected');
      if (!this.isCurrent(generation, key)) return STALE;
      return {
        status: 'invalid',
        reason: 'rejected',
        code: 'session-verify-rejected',
      };
    }
    return { status: 'ready', session: sessionSummary(record) };
  }

  private async handleVerifyError(
    scope: PairingScope,
    key: string,
    generation: number,
    record: PairingSecretRecord & { kind: 'session' },
    error: unknown,
    signal: AbortSignal,
  ): Promise<PairingHandshakeOutcome> {
    if (signal.aborted || !this.isCurrent(generation, key)) return STALE;
    const { code, status } = errorCode(error);
    if (code === 'aborted') return STALE;
    if (code === 'permission-denied') return PERMISSION_REQUIRED;
    if (
      code === 'timeout' ||
      code === 'network-error' ||
      (code === 'http-status' && isTransientStatus(status))
    ) {
      // Keep the saved session; retry only performs the verification GET.
      return {
        status: 'retryable',
        code: 'session-verify-retryable',
      };
    }
    await this.markInvalid(scope, key, generation, record, 'rejected');
    if (!this.isCurrent(generation, key)) return STALE;
    return {
      status: 'invalid',
      reason: 'rejected',
      code: 'session-verify-rejected',
    };
  }
}

export function createMobilePairingHandshake(
  options: MobilePairingHandshakeOptions,
): MobilePairingHandshake {
  return new MobilePairingHandshake(options);
}
