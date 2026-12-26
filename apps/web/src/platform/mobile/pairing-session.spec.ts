import { describe, expect, it } from 'vitest';
import {
  PAIRING_BROWSER_STORAGE_NAMESPACE,
  PAIRING_STORAGE_NAMESPACE_V1,
  PAIRING_STORAGE_NAMESPACE_V2,
  PairingScopeError,
  assertPairingScope,
  beginBrowserSessionPairing,
  beginPairingExchange,
  classifyPairingRecordMode,
  deserializeBrowserSessionRecord,
  deserializeLegacyPairingCredential,
  deserializePairingSecretRecord,
  isBrowserPairingStorageKey,
  isBrowserSessionBindingRecord,
  isLegacyOAuthSessionRecord,
  isLegacyPairingStorageKey,
  isResolvedPairingIdentity,
  migrateLegacyPairingCredential,
  normalizePairingOrigin,
  pairingBrowserScopeKey,
  pairingScopeKey,
  pairingSecretFromInvite,
  parseLegacyPairingStorageKey,
  resolvePairingScope,
  serializeBrowserSessionRecord,
  serializePairingSecretRecord,
  type BrowserSessionBindingRecord,
  type LegacyPairingCredentialRecord,
} from './pairing-session';

const SERVER_A = 'https://memoflow-a.example.test';
const SERVER_B = 'https://memoflow-b.example.test';
const DESKTOP_A = 'http://192.168.1.20:4001';

const invite = {
  baseUrl: DESKTOP_A,
  environmentId: 'environment-a',
  identityId: 'identity-a',
  profileId: 'profile-a',
  grantId: 'grant-a',
  credential: 'pairing-credential-a',
  label: 'My Desktop',
  expiresAt: '2027-01-01T00:00:00.000Z',
};

describe('pairing scope and key derivation', () => {
  it('locates storage by MemoFlow server origin + resolved identity, not the desktop address', () => {
    const scope = { serverOrigin: SERVER_A, identityId: 'account-1' };
    const key = pairingScopeKey(scope);
    expect(key).toBe(
      `${PAIRING_STORAGE_NAMESPACE_V2}.${encodeURIComponent(SERVER_A)}.${encodeURIComponent('account-1')}`,
    );
    expect(key).not.toContain(encodeURIComponent(DESKTOP_A));
    expect(pairingScopeKey({ serverOrigin: `${SERVER_A}/`, identityId: 'account-1' })).toBe(key);
    expect(pairingScopeKey({ serverOrigin: SERVER_B, identityId: 'account-1' })).not.toBe(key);
    expect(pairingScopeKey({ serverOrigin: SERVER_A, identityId: 'account-2' })).not.toBe(key);
  });

  it('refuses unresolved/default identities for real scopes and keys', () => {
    expect(isResolvedPairingIdentity('default')).toBe(false);
    expect(isResolvedPairingIdentity('')).toBe(false);
    expect(isResolvedPairingIdentity('account-1')).toBe(true);
    expect(resolvePairingScope({ serverOrigin: SERVER_A, identityId: 'default' })).toBeNull();
    expect(resolvePairingScope({ serverOrigin: '', identityId: 'account-1' })).toBeNull();
    expect(() => pairingScopeKey({ serverOrigin: SERVER_A, identityId: 'default' })).toThrow(
      PairingScopeError,
    );
    expect(() => assertPairingScope({ serverOrigin: '', identityId: 'account-1' })).toThrow(
      PairingScopeError,
    );
  });

  it('normalizes origins and recognizes legacy v1 keys separately from v2', () => {
    expect(normalizePairingOrigin(`${DESKTOP_A}/`)).toBe(DESKTOP_A);
    const legacyKey = `${PAIRING_STORAGE_NAMESPACE_V1}.${encodeURIComponent(SERVER_A)}.${encodeURIComponent('account-1')}`;
    expect(isLegacyPairingStorageKey(legacyKey)).toBe(true);
    expect(parseLegacyPairingStorageKey(legacyKey)).toEqual({
      desktopOrigin: SERVER_A,
      profile: 'account-1',
    });
    expect(
      isLegacyPairingStorageKey(
        pairingScopeKey({ serverOrigin: SERVER_A, identityId: 'account-1' }),
      ),
    ).toBe(false);
  });
});

describe('versioned pairing secret records', () => {
  it('round-trips each mutually exclusive kind and rejects mixed/invalid shapes', () => {
    const inviteRecord = pairingSecretFromInvite(invite);
    expect(inviteRecord.kind).toBe('invite');
    expect(deserializePairingSecretRecord(serializePairingSecretRecord(inviteRecord))).toEqual(
      inviteRecord,
    );

    const pending = beginPairingExchange(inviteRecord, '2026-12-23T00:00:00.000Z');
    expect(pending.kind).toBe('exchange-pending');
    expect(serializePairingSecretRecord(pending)).not.toContain('pairing-credential-a');
    expect(deserializePairingSecretRecord(serializePairingSecretRecord(pending))).toEqual(pending);

    const session = {
      version: 2 as const,
      kind: 'session' as const,
      baseUrl: DESKTOP_A,
      environmentId: 'environment-a',
      identityId: 'identity-a',
      profileId: 'profile-a',
      grantId: 'grant-a',
      label: 'My Desktop',
      accessToken: 'access-token-a',
      tokenType: 'Bearer' as const,
      scopes: ['desktop:pair'],
      sessionExpiresAt: '2027-01-02T00:00:00.000Z',
      sessionId: 'session-a',
    };
    expect(deserializePairingSecretRecord(serializePairingSecretRecord(session))).toEqual(session);

    const invalid = {
      version: 2 as const,
      kind: 'invalid' as const,
      baseUrl: DESKTOP_A,
      environmentId: 'environment-a',
      identityId: 'identity-a',
      profileId: 'profile-a',
      grantId: 'grant-a',
      reason: 'exchange-unknown' as const,
    };
    expect(deserializePairingSecretRecord(serializePairingSecretRecord(invalid))).toEqual(invalid);

    // Corrupt / mixed-kind / unknown-version / missing fields fail closed.
    expect(deserializePairingSecretRecord('not-json')).toBeNull();
    expect(deserializePairingSecretRecord('{"version":1}')).toBeNull();
    expect(
      deserializePairingSecretRecord(
        JSON.stringify({ ...inviteRecord, kind: 'invite', accessToken: 'leak' }),
      ),
    ).toBeNull();
    expect(
      deserializePairingSecretRecord(JSON.stringify({ ...inviteRecord, kind: 'session' })),
    ).toBeNull();
    expect(
      deserializePairingSecretRecord(JSON.stringify({ ...session, tokenType: 'Basic' })),
    ).toBeNull();
    expect(
      deserializePairingSecretRecord(JSON.stringify({ ...invalid, reason: 'other' })),
    ).toBeNull();
  });

  it('drops credentials when moving from invite to exchange-pending or session', () => {
    const inviteRecord = pairingSecretFromInvite(invite);
    const pending = beginPairingExchange(inviteRecord);
    expect('credential' in pending).toBe(false);
    const serialized = serializePairingSecretRecord(pending);
    expect(serialized).not.toContain('credential');
    expect(serialized).not.toContain('pairing-credential-a');
  });
});

describe('legacy v1 deserialization and migration', () => {
  const legacy: LegacyPairingCredentialRecord = {
    version: 1,
    baseUrl: SERVER_A,
    environmentId: 'environment-a',
    identityId: 'identity-a',
    profileId: 'profile-a',
    grantId: 'grant-a',
    credential: 'pairing-credential-a',
    label: 'My Desktop',
    expiresAt: '2027-01-01T00:00:00.000Z',
  };

  it('keeps deserializing legacy v1 records and rejects corrupt ones', () => {
    expect(deserializeLegacyPairingCredential(JSON.stringify(legacy))).toEqual(legacy);
    expect(deserializeLegacyPairingCredential('{"version":1}')).toBeNull();
    expect(deserializeLegacyPairingCredential('bad-json')).toBeNull();
    expect(
      deserializeLegacyPairingCredential(JSON.stringify({ ...legacy, version: 2 })),
    ).toBeNull();
  });

  it('migrates only when the legacy origin explicitly matches the current MemoFlow server and identity', () => {
    const legacyKey = `${PAIRING_STORAGE_NAMESPACE_V1}.${encodeURIComponent(SERVER_A)}.${encodeURIComponent('account-1')}`;
    const migrated = migrateLegacyPairingCredential({
      legacyKey,
      legacy,
      scope: { serverOrigin: SERVER_A, identityId: 'account-1' },
      now: Date.parse('2026-12-23T00:00:00.000Z'),
    });
    expect(migrated.status).toBe('migrated');
    if (migrated.status === 'migrated') {
      expect(migrated.legacyKey).toBe(legacyKey);
      expect(migrated.record).toMatchObject({
        version: 2,
        kind: 'invite',
        credential: 'pairing-credential-a',
        baseUrl: SERVER_A,
      });
    }
  });

  it('refuses to migrate an ambiguous legacy record whose desktop address is a different server', () => {
    const legacyKey = `${PAIRING_STORAGE_NAMESPACE_V1}.${encodeURIComponent(DESKTOP_A)}.${encodeURIComponent('account-1')}`;
    const outcome = migrateLegacyPairingCredential({
      legacyKey,
      legacy: { ...legacy, baseUrl: DESKTOP_A },
      scope: { serverOrigin: SERVER_A, identityId: 'account-1' },
    });
    expect(outcome).toEqual({ status: 'needs-repair', legacyKey });
  });

  it('ignores legacy records belonging to another account identity', () => {
    const legacyKey = `${PAIRING_STORAGE_NAMESPACE_V1}.${encodeURIComponent(SERVER_A)}.${encodeURIComponent('account-2')}`;
    expect(
      migrateLegacyPairingCredential({
        legacyKey,
        legacy,
        scope: { serverOrigin: SERVER_A, identityId: 'account-1' },
      }),
    ).toEqual({ status: 'none' });
  });

  it('turns an expired matched legacy invite into an invalid marker without the credential', () => {
    const legacyKey = `${PAIRING_STORAGE_NAMESPACE_V1}.${encodeURIComponent(SERVER_A)}.${encodeURIComponent('account-1')}`;
    const outcome = migrateLegacyPairingCredential({
      legacyKey,
      legacy,
      scope: { serverOrigin: SERVER_A, identityId: 'account-1' },
      now: Date.parse('2028-01-01T00:00:00.000Z'),
    });
    expect(outcome.status).toBe('migrated');
    if (outcome.status === 'migrated') {
      expect(outcome.record).toMatchObject({ kind: 'invalid', reason: 'expired' });
      expect(serializePairingSecretRecord(outcome.record)).not.toContain('pairing-credential-a');
    }
  });
});

describe('browser-session binding separation (C-a-3c-3)', () => {
  const scope = { serverOrigin: SERVER_A, identityId: 'account-1' };
  const binding = {
    baseUrl: DESKTOP_A,
    environmentId: 'environment-a',
    identityId: 'identity-a',
    profileId: 'profile-a',
    grantId: 'grant-a',
    label: 'My Desktop',
  };

  it('stores browser session bindings under an isolated namespace distinct from v1 and v2', () => {
    const browserKey = pairingBrowserScopeKey(scope);
    expect(browserKey).toBe(
      `${PAIRING_BROWSER_STORAGE_NAMESPACE}.${encodeURIComponent(SERVER_A)}.${encodeURIComponent('account-1')}`,
    );
    expect(isBrowserPairingStorageKey(browserKey)).toBe(true);
    expect(isLegacyPairingStorageKey(browserKey)).toBe(false);
    expect(browserKey).not.toBe(pairingScopeKey(scope));
  });

  it('distinguishes legacy OAuth Bearer sessions from browser-session bindings and invites', () => {
    const inviteRecord = pairingSecretFromInvite(invite);
    const oauthSession = {
      version: 2 as const,
      kind: 'session' as const,
      ...binding,
      accessToken: 'access-token-a',
      tokenType: 'Bearer' as const,
      scopes: ['orchestration:read'],
      sessionExpiresAt: '2027-01-02T00:00:00.000Z',
    };
    const browserPending = beginBrowserSessionPairing(
      { ...binding, profileName: 'memoflow_t3_abc' },
      '2026-12-26T00:00:00.000Z',
    );

    expect(isLegacyOAuthSessionRecord(oauthSession)).toBe(true);
    expect(isLegacyOAuthSessionRecord(browserPending)).toBe(false);
    expect(isBrowserSessionBindingRecord(browserPending)).toBe(true);
    expect(isBrowserSessionBindingRecord(oauthSession)).toBe(false);
    expect(classifyPairingRecordMode(oauthSession)).toBe('oauth-relay');
    expect(classifyPairingRecordMode(browserPending)).toBe('browser-session');
    expect(classifyPairingRecordMode(inviteRecord)).toBe('invite');
  });

  it('round-trips every browser-session record kind and rejects secret-bearing fields', () => {
    const records: BrowserSessionBindingRecord[] = [
      beginBrowserSessionPairing(
        { ...binding, profileName: 'memoflow_t3_abc' },
        '2026-12-26T00:00:00.000Z',
      ),
      {
        version: 1,
        mode: 'browser-session',
        kind: 'connected',
        ...binding,
        profileName: 'memoflow_t3_abc',
        pairedAt: '2026-12-26T00:00:00.000Z',
        expiresAt: '2027-01-02T00:00:00.000Z',
        sessionId: 'sess-1',
        authPolicy: 'remote-reachable',
        lastConnectedAt: '2026-12-26T01:00:00.000Z',
      },
      {
        version: 1,
        mode: 'browser-session',
        kind: 'expired',
        ...binding,
        reason: 'session-expired',
        expiredAt: '2026-12-26T02:00:00.000Z',
        profileName: 'memoflow_t3_abc',
      },
      {
        version: 1,
        mode: 'browser-session',
        kind: 'revoked',
        ...binding,
        reason: 'user-revoked',
        revokedAt: '2026-12-26T03:00:00.000Z',
        profileName: 'memoflow_t3_abc',
      },
      {
        version: 1,
        mode: 'browser-session',
        kind: 'pending-revoke',
        ...binding,
        requestedAt: '2026-12-26T04:00:00.000Z',
        profileName: 'memoflow_t3_abc',
        sessionId: 'sess-1',
      },
    ];
    for (const record of records) {
      expect(deserializeBrowserSessionRecord(serializeBrowserSessionRecord(record))).toEqual(
        record,
      );
    }

    // Secret fields and legacy OAuth shapes are strictly rejected.
    expect(
      deserializeBrowserSessionRecord(JSON.stringify({ ...records[0], credential: 'leak-secret' })),
    ).toBeNull();
    expect(
      deserializeBrowserSessionRecord(
        JSON.stringify({ ...records[1], accessToken: 'leak-token', tokenType: 'Bearer' }),
      ),
    ).toBeNull();
    expect(
      deserializeBrowserSessionRecord(
        serializePairingSecretRecord(pairingSecretFromInvite(invite)),
      ),
    ).toBeNull();
  });
});
