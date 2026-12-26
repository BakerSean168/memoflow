import { describe, expect, it } from 'vitest';
import type {
  MobilePairingSessionStore,
  PairingScope,
  PairingSecretRecord,
} from '@memoflow/app-vue/web-core';
import {
  PairingHttpError,
  type PairingAccessToken,
  type PairingEnvironmentDescriptor,
  type PairingHttpTransport,
  type PairingRpcTicket,
  type PairingSessionState,
} from './pairing-http';
import { MobilePairingHandshake, type PairingHandshakeOutcome } from './pairing-handshake';
import {
  beginPairingExchange,
  pairingSecretFromInvite,
  serializePairingSecretRecord,
} from './pairing-session';
import { createMemoryPairingSessionStore } from './pairing-credential-store';

const NOW = Date.parse('2026-12-23T00:00:00.000Z');
const SERVER_A = 'https://memoflow-a.example.test';
const SERVER_B = 'https://memoflow-b.example.test';
const DESKTOP_A = 'http://192.168.1.20:4001';
const DESKTOP_B = 'http://192.168.10.20:4001';

const SCOPE_A: PairingScope = { serverOrigin: SERVER_A, identityId: 'account-1' };
const SCOPE_B: PairingScope = { serverOrigin: SERVER_A, identityId: 'account-2' };

const INVITE_A = {
  baseUrl: DESKTOP_A,
  environmentId: 'environment-a',
  identityId: 'desktop-identity-a',
  profileId: 'profile-a',
  grantId: 'grant-a',
  credential: 'pairing-credential-secret-a',
  label: 'Desktop A',
  expiresAt: '2027-01-01T00:00:00.000Z',
};

const INVITE_B = {
  ...INVITE_A,
  baseUrl: DESKTOP_B,
  grantId: 'grant-b',
  credential: 'pairing-credential-secret-b',
  label: 'Desktop B',
};

const ENVIRONMENT: PairingEnvironmentDescriptor = {
  environmentId: 'environment-a',
  label: 'Desktop A',
  serverVersion: '1.2.3',
  orchestrationProtocolVersion: 2,
  capabilities: {},
};

const ACCESS_TOKEN: PairingAccessToken = {
  accessToken: 'access-token-secret-a',
  tokenType: 'Bearer',
  scopes: ['orchestration:read'],
  expiresInSeconds: 3600,
};

function createGuardedStore(
  options: { failReplace?: (record: PairingSecretRecord) => boolean } = {},
) {
  const base = createMemoryPairingSessionStore();
  const replaceCalls: PairingSecretRecord[] = [];
  const clearCalls: PairingScope[] = [];
  const store: MobilePairingSessionStore = {
    async load(scope) {
      return base.load(scope);
    },
    async replace(scope, record) {
      if (options.failReplace?.(record)) {
        throw new Error('simulated storage failure containing pairing-credential-secret-a');
      }
      replaceCalls.push(record);
      await base.replace(scope, record);
    },
    async clear(scope) {
      clearCalls.push(scope);
      await base.clear(scope);
    },
  };
  return { store, base, replaceCalls, clearCalls };
}

function createTransport(
  overrides: {
    describe?: (baseUrl: string, signal?: AbortSignal) => Promise<PairingEnvironmentDescriptor>;
    exchange?: (
      baseUrl: string,
      credential: string,
      signal?: AbortSignal,
    ) => Promise<PairingAccessToken>;
    session?: (
      baseUrl: string,
      accessToken: string,
      signal?: AbortSignal,
    ) => Promise<PairingSessionState>;
  } = {},
) {
  const calls = { describe: 0, exchange: 0, session: 0, issueRpcTicket: 0 };
  const transport: PairingHttpTransport = {
    async describe(baseUrl, signal) {
      calls.describe += 1;
      return overrides.describe ? overrides.describe(baseUrl, signal) : ENVIRONMENT;
    },
    async exchange(baseUrl, credential, signal) {
      calls.exchange += 1;
      return overrides.exchange ? overrides.exchange(baseUrl, credential, signal) : ACCESS_TOKEN;
    },
    async session(baseUrl, accessToken, signal) {
      calls.session += 1;
      return overrides.session
        ? overrides.session(baseUrl, accessToken, signal)
        : {
            authenticated: true,
            scopes: ['orchestration:read'],
            permissions: ['orchestration:read'],
            sessionId: 'session-a',
          };
    },
    async issueRpcTicket(): Promise<PairingRpcTicket> {
      calls.issueRpcTicket += 1;
      return { ticket: 'rpc-ticket-secret', expiresAt: '2027-01-01T00:00:00.000Z' };
    },
  };
  return { transport, calls };
}

function createHandshake(
  transport: PairingHttpTransport,
  store: MobilePairingSessionStore,
  options: {
    requestLocalNetworkPermission?: () => Promise<{ readonly granted: boolean }>;
    now?: () => number;
    nativeAvailable?: boolean;
  } = {},
) {
  return new MobilePairingHandshake({
    store,
    transport,
    now: options.now ?? (() => NOW),
    requestLocalNetworkPermission:
      options.requestLocalNetworkPermission ?? (async () => ({ granted: true })),
    ...(options.nativeAvailable !== undefined ? { nativeAvailable: options.nativeAvailable } : {}),
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function expectNoSecrets(outcome: PairingHandshakeOutcome, secrets: readonly string[]) {
  const serialized = JSON.stringify(outcome);
  for (const secret of secrets) {
    expect(serialized).not.toContain(secret);
  }
}

describe('pairing handshake happy path and ordering', () => {
  it('writes exchange-pending before OAuth, stores session, then verifies to ready', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    guarded.replaceCalls.length = 0;
    let pendingKind: string | undefined;
    let pendingHasCredential = false;
    const { transport, calls } = createTransport({
      exchange: async () => {
        const during = await guarded.store.load(SCOPE_A);
        pendingKind = during?.kind;
        pendingHasCredential = Boolean(during && 'credential' in during);
        return ACCESS_TOKEN;
      },
    });
    const handshake = createHandshake(transport, guarded.store);

    const outcome = await handshake.connect(SCOPE_A);
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') throw new Error('expected ready');
    expect(outcome.session).toMatchObject({
      baseUrl: DESKTOP_A,
      environmentId: 'environment-a',
      profileId: 'profile-a',
      grantId: 'grant-a',
      label: 'Desktop A',
      scopes: ['orchestration:read'],
    });
    expect('accessToken' in outcome.session).toBe(false);
    expect(pendingKind).toBe('exchange-pending');
    expect(pendingHasCredential).toBe(false);
    expect(guarded.replaceCalls.map((record) => record.kind)).toEqual([
      'exchange-pending',
      'session',
    ]);
    expect(calls.describe).toBe(1);
    expect(calls.exchange).toBe(1);
    expect(calls.session).toBe(1);
    expect(calls.issueRpcTicket).toBe(0);

    const stored = await guarded.base.load(SCOPE_A);
    expect(stored).toMatchObject({
      kind: 'session',
      accessToken: 'access-token-secret-a',
      tokenType: 'Bearer',
      scopes: ['orchestration:read'],
    });
    expect(serializePairingSecretRecord(stored!)).not.toContain(INVITE_A.credential);
  });

  it('coalesces ten concurrent connect calls into one exchange and one verification', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const { transport, calls } = createTransport({
      exchange: async () => {
        await Promise.resolve();
        return ACCESS_TOKEN;
      },
    });
    const handshake = createHandshake(transport, guarded.store);

    const outcomes = await Promise.all(
      Array.from({ length: 10 }, () => handshake.connect(SCOPE_A)),
    );
    expect(outcomes.every((outcome) => outcome.status === 'ready')).toBe(true);
    expect(calls.describe).toBe(1);
    expect(calls.exchange).toBe(1);
    expect(calls.session).toBe(1);
  });
});

describe('preconditions and terminal failures', () => {
  it('refuses unresolved default identities without touching storage or network', async () => {
    const guarded = createGuardedStore();
    const { transport, calls } = createTransport();
    const handshake = createHandshake(transport, guarded.store);
    const outcome = await handshake.connect({ serverOrigin: SERVER_A, identityId: 'default' });
    expect(outcome).toEqual({ status: 'identity-unresolved' });
    expect(guarded.replaceCalls).toHaveLength(0);
    expect(calls.describe).toBe(0);
    expect(calls.exchange).toBe(0);
  });

  it('marks an expired invite invalid without any network call', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const { transport, calls } = createTransport();
    const handshake = createHandshake(transport, guarded.store, {
      now: () => Date.parse('2028-01-01T00:00:00.000Z'),
    });
    const outcome = await handshake.connect(SCOPE_A);
    expect(outcome).toEqual({
      status: 'invalid',
      reason: 'expired',
      code: 'expired-invite',
    });
    expect(calls.describe).toBe(0);
    expect(calls.exchange).toBe(0);
    const stored = await guarded.base.load(SCOPE_A);
    expect(stored).toMatchObject({ kind: 'invalid', reason: 'expired' });
    expect(serializePairingSecretRecord(stored!)).not.toContain(INVITE_A.credential);
  });

  it('performs zero exchanges when the environment or protocol mismatches', async () => {
    for (const scenario of [
      {
        descriptor: { ...ENVIRONMENT, environmentId: 'environment-other' },
        code: 'environment-mismatch',
      },
      {
        descriptor: { ...ENVIRONMENT, orchestrationProtocolVersion: 1 },
        code: 'protocol-mismatch',
      },
    ]) {
      const guarded = createGuardedStore();
      await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
      const { transport, calls } = createTransport({
        describe: async () => scenario.descriptor,
      });
      const handshake = createHandshake(transport, guarded.store);
      const outcome = await handshake.connect(SCOPE_A);
      expect(outcome).toEqual({
        status: 'invalid',
        reason: 'rejected',
        code: scenario.code,
      });
      expect(calls.exchange).toBe(0);
      expect(calls.session).toBe(0);
      expect(await guarded.base.load(SCOPE_A)).toMatchObject({
        kind: 'invalid',
        reason: 'rejected',
      });
    }
  });

  it('requests local network permission on pairing and blocks exchange until granted', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const { transport, calls } = createTransport();
    let granted = false;
    const handshake = createHandshake(transport, guarded.store, {
      requestLocalNetworkPermission: async () => ({ granted }),
    });

    const denied = await handshake.connect(SCOPE_A);
    expect(denied).toEqual({ status: 'permission-required', code: 'permission-denied' });
    expect(calls.describe).toBe(0);
    expect(calls.exchange).toBe(0);
    expect(calls.session).toBe(0);
    expect(await guarded.base.load(SCOPE_A)).toMatchObject({ kind: 'invite' });

    granted = true;
    const retried = await handshake.retry(SCOPE_A);
    expect(retried.status).toBe('ready');
    expect(calls.exchange).toBe(1);
  });

  it('keeps the invite retryable when the environment GET times out', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    let attempts = 0;
    const { transport, calls } = createTransport({
      describe: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new PairingHttpError('timeout', 'Pairing request timed out');
        }
        return ENVIRONMENT;
      },
    });
    const handshake = createHandshake(transport, guarded.store);

    const first = await handshake.connect(SCOPE_A);
    expect(first).toEqual({ status: 'retryable', code: 'environment-unreachable' });
    expect(calls.exchange).toBe(0);
    expect(await guarded.base.load(SCOPE_A)).toMatchObject({ kind: 'invite' });

    const second = await handshake.retry(SCOPE_A);
    expect(second.status).toBe('ready');
    expect(calls.describe).toBe(2);
    expect(calls.exchange).toBe(1);
  });

  it('does not POST when writing exchange-pending fails', async () => {
    let failPending = true;
    const guarded = createGuardedStore({
      failReplace: (record) => failPending && record.kind === 'exchange-pending',
    });
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const { transport, calls } = createTransport();
    const handshake = createHandshake(transport, guarded.store);

    const outcome = await handshake.connect(SCOPE_A);
    expect(outcome).toEqual({ status: 'retryable', code: 'pending-storage-failed' });
    expect(calls.exchange).toBe(0);
    expect(await guarded.base.load(SCOPE_A)).toMatchObject({ kind: 'invite' });

    failPending = false;
    const retried = await handshake.retry(SCOPE_A);
    expect(retried.status).toBe('ready');
    expect(calls.exchange).toBe(1);
  });

  it('rejects redirects without retrying the one-time exchange', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const { transport, calls } = createTransport({
      exchange: async () => {
        throw new PairingHttpError('redirect-rejected', 'Pairing request redirect was rejected');
      },
    });
    const handshake = createHandshake(transport, guarded.store);

    const outcome = await handshake.connect(SCOPE_A);
    expect(outcome).toEqual({
      status: 'new-invite-required',
      reason: 'exchange-unknown',
      code: 'redirect-rejected',
    });
    expect(calls.exchange).toBe(1);
    expect(await guarded.base.load(SCOPE_A)).toMatchObject({
      kind: 'invalid',
      reason: 'exchange-unknown',
    });

    const retried = await handshake.retry(SCOPE_A);
    expect(retried.status).toBe('invalid');
    expect(calls.exchange).toBe(1);
  });
});

describe('one-time exchange idempotency and restart safety', () => {
  it('does not resend the grant after an OAuth timeout and a restart requires a new invite', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const { transport, calls } = createTransport({
      exchange: async () => {
        throw new PairingHttpError('timeout', 'Pairing request timed out');
      },
    });
    const first = createHandshake(transport, guarded.store);
    const outcome = await first.connect(SCOPE_A);
    expect(outcome).toEqual({
      status: 'new-invite-required',
      reason: 'exchange-unknown',
      code: 'exchange-uncertain',
    });
    expect(calls.exchange).toBe(1);
    expectNoSecrets(outcome, [INVITE_A.credential, 'access-token-secret-a']);
    const stored = await guarded.base.load(SCOPE_A);
    expect(stored).toMatchObject({ kind: 'invalid', reason: 'exchange-unknown' });
    expect(serializePairingSecretRecord(stored!)).not.toContain(INVITE_A.credential);

    const restarted = createHandshake(transport, guarded.store);
    const afterRestart = await restarted.connect(SCOPE_A);
    expect(afterRestart).toEqual({
      status: 'invalid',
      reason: 'exchange-unknown',
      code: 'invalid-record',
    });
    expect(calls.exchange).toBe(1);
  });

  it('treats a persisted exchange-pending from a killed process as requiring a new invite', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const inviteRecord = await guarded.base.load(SCOPE_A);
    await guarded.base.replace(
      SCOPE_A,
      beginPairingExchange(inviteRecord!, '2026-12-23T00:00:00.000Z'),
    );
    const { transport, calls } = createTransport();
    const handshake = createHandshake(transport, guarded.store);

    const outcome = await handshake.connect(SCOPE_A);
    expect(outcome).toEqual({
      status: 'new-invite-required',
      reason: 'exchange-unknown',
      code: 'pending-restart',
    });
    expect(calls.describe).toBe(0);
    expect(calls.exchange).toBe(0);
    expect(await guarded.base.load(SCOPE_A)).toMatchObject({
      kind: 'invalid',
      reason: 'exchange-unknown',
    });
  });

  it('does not resend when storing the session fails and clears in-memory secrets', async () => {
    let failSession = true;
    const guarded = createGuardedStore({
      failReplace: (record) => failSession && record.kind === 'session',
    });
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const { transport, calls } = createTransport();
    const handshake = createHandshake(transport, guarded.store);

    const outcome = await handshake.connect(SCOPE_A);
    expect(outcome).toEqual({
      status: 'new-invite-required',
      reason: 'exchange-unknown',
      code: 'session-save-failed',
    });
    expectNoSecrets(outcome, [INVITE_A.credential, 'access-token-secret-a']);
    expect(calls.exchange).toBe(1);
    expect(await guarded.base.load(SCOPE_A)).toMatchObject({
      kind: 'invalid',
      reason: 'exchange-unknown',
    });
    expect(serializePairingSecretRecord((await guarded.base.load(SCOPE_A))!)).not.toContain(
      'access-token-secret-a',
    );

    failSession = false;
    const retried = await handshake.retry(SCOPE_A);
    expect(retried.status).toBe('invalid');
    expect(calls.exchange).toBe(1);
  });
});

describe('session verification and retry behavior', () => {
  it('keeps the session and retries only the verification GET after a timeout', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    let verifyAttempts = 0;
    const { transport, calls } = createTransport({
      session: async () => {
        verifyAttempts += 1;
        if (verifyAttempts === 1) {
          throw new PairingHttpError('timeout', 'Pairing request timed out');
        }
        return {
          authenticated: true,
          scopes: ['orchestration:read'],
          permissions: ['orchestration:read'],
          sessionId: 'session-a',
        };
      },
    });
    const handshake = createHandshake(transport, guarded.store);

    const first = await handshake.connect(SCOPE_A);
    expect(first).toEqual({ status: 'retryable', code: 'session-verify-retryable' });
    expect(calls.exchange).toBe(1);
    expect(calls.session).toBe(1);
    expect(await guarded.base.load(SCOPE_A)).toMatchObject({
      kind: 'session',
      accessToken: 'access-token-secret-a',
    });

    const retried = await handshake.retry(SCOPE_A);
    expect(retried.status).toBe('ready');
    expect(calls.describe).toBe(2);
    expect(calls.exchange).toBe(1);
    expect(calls.session).toBe(2);
  });

  it('invalidates on authenticated:false and HTTP 401 session verification failures', async () => {
    for (const sessionImpl of [
      async () => ({ authenticated: false }),
      async () => {
        throw new PairingHttpError('http-status', 'Pairing request failed', 401);
      },
    ]) {
      const guarded = createGuardedStore();
      await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
      const { transport, calls } = createTransport({ session: sessionImpl });
      const handshake = createHandshake(transport, guarded.store);

      const outcome = await handshake.connect(SCOPE_A);
      expect(outcome).toEqual({
        status: 'invalid',
        reason: 'rejected',
        code: 'session-verify-rejected',
      });
      expectNoSecrets(outcome, [INVITE_A.credential, 'access-token-secret-a']);
      expect(calls.exchange).toBe(1);
      const stored = await guarded.base.load(SCOPE_A);
      expect(stored).toMatchObject({ kind: 'invalid', reason: 'rejected' });
      expect(serializePairingSecretRecord(stored!)).not.toContain('access-token-secret-a');
    }
  });
});

describe('generation isolation and late responses', () => {
  it('cancels an old account task and never overwrites the new identity storage or result', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    await guarded.store.replace(SCOPE_B, pairingSecretFromInvite(INVITE_B));
    const exchangeAStarted = deferred<void>();
    const exchangeADeferred = deferred<PairingAccessToken>();
    const tokenB: PairingAccessToken = {
      accessToken: 'access-token-secret-b',
      tokenType: 'Bearer',
      scopes: ['orchestration:read'],
      expiresInSeconds: 3600,
    };
    const { transport, calls } = createTransport({
      exchange: async (_baseUrl, credential) => {
        if (credential === INVITE_A.credential) {
          exchangeAStarted.resolve();
          return exchangeADeferred.promise;
        }
        return tokenB;
      },
    });
    const handshake = createHandshake(transport, guarded.store);

    const promiseA = handshake.connect(SCOPE_A);
    await exchangeAStarted.promise;
    const outcomeB = await handshake.connect(SCOPE_B);
    expect(outcomeB.status).toBe('ready');
    expect(calls.exchange).toBe(2);

    exchangeADeferred.resolve(ACCESS_TOKEN);
    const outcomeA = await promiseA;
    expect(outcomeA).toEqual({ status: 'cancelled' });

    const storedB = await guarded.base.load(SCOPE_B);
    expect(storedB).toMatchObject({
      kind: 'session',
      accessToken: 'access-token-secret-b',
    });
    const storedA = await guarded.base.load(SCOPE_A);
    expect(storedA?.kind).not.toBe('session');
  });

  it('cancels a late verification response after an account switch', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    await guarded.store.replace(SCOPE_B, pairingSecretFromInvite(INVITE_B));
    const verifyAStarted = deferred<void>();
    const verifyADeferred = deferred<PairingSessionState>();
    let exchangedA = false;
    const tokenB: PairingAccessToken = {
      accessToken: 'access-token-secret-b',
      tokenType: 'Bearer',
      scopes: ['orchestration:read'],
      expiresInSeconds: 3600,
    };
    const { transport } = createTransport({
      exchange: async (_baseUrl, credential) => {
        if (credential === INVITE_A.credential) {
          exchangedA = true;
          return ACCESS_TOKEN;
        }
        return tokenB;
      },
      session: async (_baseUrl, accessToken) => {
        if (exchangedA && accessToken === ACCESS_TOKEN.accessToken) {
          verifyAStarted.resolve();
          return verifyADeferred.promise;
        }
        return {
          authenticated: true,
          scopes: ['orchestration:read'],
          permissions: ['orchestration:read'],
        };
      },
    });
    const handshake = createHandshake(transport, guarded.store);

    const promiseA = handshake.connect(SCOPE_A);
    await verifyAStarted.promise;
    const outcomeB = await handshake.connect(SCOPE_B);
    expect(outcomeB.status).toBe('ready');

    verifyADeferred.resolve({ authenticated: true, permissions: ['orchestration:read'] });
    expect(await promiseA).toEqual({ status: 'cancelled' });
    expect(await guarded.base.load(SCOPE_B)).toMatchObject({
      kind: 'session',
      accessToken: 'access-token-secret-b',
    });
  });

  it('disconnect and forget invalidate in-flight work; forget clears the stored record', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const started = deferred<void>();
    const exchangeDeferred = deferred<PairingAccessToken>();
    const { transport, calls } = createTransport({
      exchange: async () => {
        started.resolve();
        return exchangeDeferred.promise;
      },
    });
    const handshake = createHandshake(transport, guarded.store);

    const promise = handshake.connect(SCOPE_A);
    await started.promise;
    handshake.disconnect();
    exchangeDeferred.resolve(ACCESS_TOKEN);
    expect(await promise).toEqual({ status: 'cancelled' });
    expect((await guarded.base.load(SCOPE_A))?.kind).toBe('exchange-pending');

    const restarted = createHandshake(transport, guarded.store);
    const restartOutcome = await restarted.connect(SCOPE_A);
    expect(restartOutcome).toEqual({
      status: 'new-invite-required',
      reason: 'exchange-unknown',
      code: 'pending-restart',
    });
    expect(calls.exchange).toBe(1);

    // forget() clears the record and cancels a new in-flight attempt.
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const startedAgain = deferred<void>();
    const exchangeAgain = deferred<PairingAccessToken>();
    const secondTransport = createTransport({
      exchange: async () => {
        startedAgain.resolve();
        return exchangeAgain.promise;
      },
    });
    const secondHandshake = createHandshake(secondTransport.transport, guarded.store);
    const promiseAgain = secondHandshake.connect(SCOPE_A);
    await startedAgain.promise;
    await secondHandshake.forget(SCOPE_A);
    exchangeAgain.resolve(ACCESS_TOKEN);
    expect(await promiseAgain).toEqual({ status: 'cancelled' });
    expect(await guarded.base.load(SCOPE_A)).toBeNull();
    expect(guarded.clearCalls).toContainEqual(SCOPE_A);
  });
});

describe('secret redaction', () => {
  it('never surfaces raw credentials, access tokens, tickets or URL query strings in outcomes', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const { transport } = createTransport({
      exchange: async () => {
        throw new Error(
          `${DESKTOP_A}/oauth/token?credential=pairing-credential-secret-a failed for access-token-secret-a`,
        );
      },
    });
    const handshake = createHandshake(transport, guarded.store);
    const outcome = await handshake.connect(SCOPE_A);
    const serialized = JSON.stringify(outcome);
    expect(serialized).not.toContain('pairing-credential-secret-a');
    expect(serialized).not.toContain('access-token-secret-a');
    expect(serialized).not.toContain('oauth/token');
    expect(serialized).not.toContain('?credential=');
    expect(serialized).not.toContain('rpc-ticket-secret');
    expect(serialized).not.toContain(DESKTOP_A);
  });
});

describe('C-a-3a write/revoke closure', () => {
  it('carries operate scope from the exchanged token into the stored session', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const { transport } = createTransport({
      exchange: async () => ({
        ...ACCESS_TOKEN,
        scopes: ['orchestration:read', 'orchestration:operate'],
      }),
      session: async () => ({
        authenticated: true,
        scopes: ['orchestration:read', 'orchestration:operate'],
        permissions: ['orchestration:read', 'orchestration:operate'],
        sessionId: 'session-a',
      }),
    });
    const handshake = createHandshake(transport, guarded.store);
    const outcome = await handshake.connect(SCOPE_A);
    expect(outcome.status).toBe('ready');
    if (outcome.status !== 'ready') throw new Error('expected ready');
    expect(outcome.session.scopes).toEqual(['orchestration:read', 'orchestration:operate']);
  });

  it('refuses a permissions: [] session even when legacy scopes still lists read', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const { transport } = createTransport({
      session: async () => ({
        authenticated: true,
        scopes: ['orchestration:read', 'orchestration:operate'],
        permissions: [],
      }),
    });
    const handshake = createHandshake(transport, guarded.store);
    const outcome = await handshake.connect(SCOPE_A);
    expect(outcome).toEqual({
      status: 'invalid',
      reason: 'rejected',
      code: 'session-verify-rejected',
    });
    expect(await guarded.base.load(SCOPE_A)).toMatchObject({ kind: 'invalid', reason: 'rejected' });
  });

  it('falls back to scopes only when permissions is absent and denies when both are missing', async () => {
    for (const sessionImpl of [
      async () => ({ authenticated: true, scopes: ['orchestration:read'] }),
      async () => ({ authenticated: true, permissions: ['orchestration:read'] }),
    ]) {
      const guarded = createGuardedStore();
      await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
      const { transport } = createTransport({ session: sessionImpl });
      const handshake = createHandshake(transport, guarded.store);
      expect((await handshake.connect(SCOPE_A)).status).toBe('ready');
    }
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const { transport } = createTransport({
      session: async () => ({ authenticated: true }),
    });
    const handshake = createHandshake(transport, guarded.store);
    expect(await handshake.connect(SCOPE_A)).toEqual({
      status: 'invalid',
      reason: 'rejected',
      code: 'session-verify-rejected',
    });
  });

  it('tells the truth when the desktop is offline during unpair and keeps the revoke pending', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, {
      version: 2,
      kind: 'session',
      baseUrl: DESKTOP_A,
      environmentId: 'environment-a',
      identityId: 'desktop-identity-a',
      profileId: 'profile-a',
      grantId: 'grant-a',
      accessToken: 'access-token-secret-a',
      tokenType: 'Bearer',
      scopes: ['orchestration:read', 'orchestration:operate'],
      sessionExpiresAt: '2027-01-01T00:00:00.000Z',
      sessionId: 'session-a',
    });
    const { transport } = createTransport({
      revokeSelf: async () => {
        throw new PairingHttpError('timeout', 'Pairing request timed out');
      },
    });
    const handshake = createHandshake(transport, guarded.store);
    const outcome = await handshake.forget(SCOPE_A);
    expect(outcome.remote).toBe('pending');
    expect(outcome.pendingMessage).toBe('已从此手机解除连接，桌面端授权将在重新连接后撤销。');
    expect(await guarded.base.load(SCOPE_A)).toBeNull();
  });
});

describe('C-a-3c-3 pre-consumption invite diversion and identity switch', () => {
  it('diverts a valid one-time invite before writing exchange-pending or calling OAuth exchange', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    guarded.replaceCalls.length = 0;
    const { transport, calls } = createTransport();
    let seenCredential = '';
    let isCurrentAtCall = false;

    const handshake = new MobilePairingHandshake({
      store: guarded.store,
      transport,
      now: () => NOW,
      divertInvite: async ({ invite, isCurrent }) => {
        seenCredential = invite.credential;
        isCurrentAtCall = isCurrent();
        return {
          action: 'diverted',
          outcome: {
            status: 'new-invite-required',
            reason: 'exchange-unknown',
            code: 'exchange-uncertain',
          },
        };
      },
    });

    const outcome = await handshake.connect(SCOPE_A);
    expect(outcome).toEqual({
      status: 'new-invite-required',
      reason: 'exchange-unknown',
      code: 'exchange-uncertain',
    });
    expect(seenCredential).toBe(INVITE_A.credential);
    expect(isCurrentAtCall).toBe(true);
    expect(guarded.replaceCalls).toHaveLength(0);
    expect(calls.describe).toBe(0);
    expect(calls.exchange).toBe(0);
    expect(calls.session).toBe(0);
    // The one-time invite remains untouched in storage for the diverted owner.
    expect((await guarded.base.load(SCOPE_A))?.kind).toBe('invite');
  });

  it('allows diverting a one-time invite even when the legacy OAuth transport is null', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    let diverted = false;

    const handshake = new MobilePairingHandshake({
      store: guarded.store,
      transport: null,
      now: () => NOW,
      divertInvite: async () => {
        diverted = true;
        return { action: 'diverted', outcome: { status: 'cancelled' } };
      },
    });

    expect(await handshake.connect(SCOPE_A)).toEqual({ status: 'cancelled' });
    expect(diverted).toBe(true);
  });

  it('cancels an in-flight diverted invite and fires onInvalidated(switch) on account switch', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    await guarded.store.replace(SCOPE_B, pairingSecretFromInvite(INVITE_B));
    const startedA = deferred<void>();
    const releaseA = deferred<void>();
    const invalidatedReasons: string[] = [];
    let isCurrentAfterSwitch = true;

    const handshake = new MobilePairingHandshake({
      store: guarded.store,
      transport: null,
      now: () => NOW,
      onInvalidated: (reason) => invalidatedReasons.push(reason),
      divertInvite: async ({ scope, isCurrent }) => {
        if (scope.identityId === SCOPE_A.identityId) {
          startedA.resolve();
          await releaseA.promise;
          isCurrentAfterSwitch = isCurrent();
        }
        return {
          action: 'diverted',
          outcome: {
            status: 'ready',
            session: {
              baseUrl: DESKTOP_B,
              environmentId: 'environment-a',
              identityId: 'desktop-identity-a',
              profileId: 'profile-a',
              grantId: 'grant-b',
              scopes: [],
              sessionExpiresAt: '2027-01-01T00:00:00.000Z',
            },
          },
        };
      },
    });

    const promiseA = handshake.connect(SCOPE_A);
    await startedA.promise;
    const outcomeB = await handshake.connect(SCOPE_B);
    expect(outcomeB.status).toBe('ready');
    expect(invalidatedReasons).toEqual(['switch']);

    releaseA.resolve();
    expect(await promiseA).toEqual({ status: 'cancelled' });
    expect(isCurrentAfterSwitch).toBe(false);
  });

  it('never falls back to OAuth exchange if divertInvite throws', async () => {
    const guarded = createGuardedStore();
    await guarded.store.replace(SCOPE_A, pairingSecretFromInvite(INVITE_A));
    const { transport, calls } = createTransport();

    const handshake = new MobilePairingHandshake({
      store: guarded.store,
      transport,
      now: () => NOW,
      divertInvite: async () => {
        throw new Error('diversion failure');
      },
    });

    expect(await handshake.connect(SCOPE_A)).toEqual({
      status: 'retryable',
      code: 'storage-error',
    });
    expect(calls.describe).toBe(0);
    expect(calls.exchange).toBe(0);
  });
});
