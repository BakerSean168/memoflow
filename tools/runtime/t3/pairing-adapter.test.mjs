import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import {
  BROWSER_SESSION_METHOD,
  DESKTOP_BOOTSTRAP_SUBJECT,
  MOBILE_PAIRING_SCOPES,
  PAIRING_LINK_SUBJECT,
  PairingAdapterError,
  T3_STANDARD_CLIENT_SCOPES,
  assertMobilePairingScopes,
  createLockedUpstreamPairingTransport,
  createPairingAdapter,
  isRemoteBrowserClientSession,
  resolveDesktopT3Network,
  validateRestrictedPairingScopes,
} from './pairing-adapter.mjs';
import { evaluateServiceActivity } from './service-activity.mjs';

function createFakeGrantStore({ now = () => 1_700_000_000_000, ttlMs = 5 * 60 * 1000 } = {}) {
  let sequence = 0;
  const grants = new Map();
  const calls = { issue: [], list: 0, revoke: [], close: 0 };

  const store = {
    now,
    ttlMs,
    calls,
    advances(ms) {
      const initial = now() + ms;
      store.now = () => initial;
    },
    setNow(value) {
      store.now = () => value;
    },
    activeRows() {
      return [...grants.values()]
        .filter((grant) => !grant.consumed && !grant.revoked && grant.expiresAtMs > store.now())
        .map((grant) => ({
          id: grant.id,
          scopes: grant.scopes,
          permissions: grant.scopes,
          subject: 'one-time-token',
          ...(grant.label ? { label: grant.label } : {}),
          createdAt: new Date(grant.createdAtMs).toISOString(),
          expiresAt: new Date(grant.expiresAtMs).toISOString(),
        }))
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    },
    consume(credential) {
      const grant = [...grants.values()].find((entry) => entry.credential === credential);
      if (!grant || grant.consumed) {
        throw new PairingAdapterError(
          'UNKNOWN_BOOTSTRAP_CREDENTIAL',
          'Unknown bootstrap credential',
        );
      }
      if (grant.revoked) {
        throw new PairingAdapterError(
          'UNAVAILABLE_BOOTSTRAP_CREDENTIAL',
          'Bootstrap credential is no longer available',
        );
      }
      if (grant.expiresAtMs <= store.now()) {
        throw new PairingAdapterError(
          'EXPIRED_BOOTSTRAP_CREDENTIAL',
          'Bootstrap credential expired',
        );
      }
      grant.consumed = true;
      return {
        method: 'one-time-token',
        scopes: grant.scopes,
        subject: 'one-time-token',
        ...(grant.label ? { label: grant.label } : {}),
        expiresAt: new Date(grant.expiresAtMs).toISOString(),
      };
    },
    upstream: {
      async issueOneTimeToken(input) {
        calls.issue.push(input);
        sequence += 1;
        const id = `grant-${sequence}`;
        const credential = `ABCDEFGHJKLM${String(sequence).padStart(2, '0')}`;
        const createdAtMs = store.now();
        const expiresAtMs = createdAtMs + store.ttlMs;
        grants.set(id, {
          id,
          credential,
          scopes: [...input.scopes],
          label: input.label,
          createdAtMs,
          expiresAtMs,
          consumed: false,
          revoked: false,
        });
        return {
          id,
          credential,
          ...(input.label ? { label: input.label } : {}),
          expiresAt: new Date(expiresAtMs).toISOString(),
        };
      },
      async listActive() {
        calls.list += 1;
        return store.activeRows();
      },
      async revoke(id) {
        calls.revoke.push(id);
        const grant = grants.get(id);
        if (!grant || grant.consumed || grant.revoked) return false;
        grant.revoked = true;
        return true;
      },
      async close() {
        calls.close += 1;
      },
    },
  };
  return store;
}

const binding = Object.freeze({
  profileId: 'profile-a',
  identityId: 'identity-a',
  environmentId: 'environment-a',
});

test('defaults to loopback listening and requires an explicit opt-in for remote reachability', () => {
  assert.deepEqual(resolveDesktopT3Network(), {
    listenHost: '127.0.0.1',
    baseUrlHost: '127.0.0.1',
    remoteReachable: false,
  });
  assert.deepEqual(resolveDesktopT3Network({ remoteAccessEnabled: false }), {
    listenHost: '127.0.0.1',
    baseUrlHost: '127.0.0.1',
    remoteReachable: false,
  });
  assert.deepEqual(resolveDesktopT3Network({ remoteAccessEnabled: true }), {
    listenHost: '0.0.0.0',
    baseUrlHost: '127.0.0.1',
    remoteReachable: true,
  });
});

test('refuses missing, management and full-standard pairing scopes', () => {
  assert.throws(() => validateRestrictedPairingScopes(undefined), /explicit restricted/);
  assert.throws(() => validateRestrictedPairingScopes([]), /explicit restricted/);
  assert.throws(
    () => validateRestrictedPairingScopes([...T3_STANDARD_CLIENT_SCOPES]),
    /full T3 standard/,
  );
  assert.throws(() => validateRestrictedPairingScopes(['access:write']), /management scope/);
  assert.throws(() => validateRestrictedPairingScopes(['relay:configure']), /management scope/);
  assert.throws(() => validateRestrictedPairingScopes(['not-a-scope']), /known T3/);
  assert.throws(
    () => validateRestrictedPairingScopes(['orchestration:read', 'orchestration:read']),
    /unique/,
  );
  assert.deepEqual(validateRestrictedPairingScopes(['orchestration:read']), ['orchestration:read']);
});

test('mobile pairing scopes are exactly read + operate and reject extra, missing or forged scopes', () => {
  assert.deepEqual(MOBILE_PAIRING_SCOPES, ['orchestration:read', 'orchestration:operate']);
  assert.deepEqual(assertMobilePairingScopes(['orchestration:read', 'orchestration:operate']), [
    'orchestration:read',
    'orchestration:operate',
  ]);
  const rejected = [
    [],
    ['orchestration:read'],
    ['orchestration:operate'],
    ['orchestration:read', 'orchestration:operate', 'access:write'],
    ['orchestration:read', 'orchestration:operate', 'access:read'],
    ['orchestration:read', 'orchestration:operate', 'providers:manage'],
    ['orchestration:read', 'orchestration:operate', 'settings:write'],
    ['orchestration:read', 'orchestration:operate', 'filesystem:read'],
    ['orchestration:read', 'orchestration:operate', 'orchestration:operate'],
    ['orchestration:read', 'orchestration:read'],
    ['orchestration:read', 'orchestration:operate:extra'],
    ['orchestration:read', 'orchestration:operate '],
    ['orchestration:read orchestration:operate'],
    [null],
  ];
  for (const scopes of rejected) {
    assert.throws(
      () => assertMobilePairingScopes(scopes),
      (error) => error instanceof PairingAdapterError && error.code === 'PAIRING_SCOPE_REJECTED',
      JSON.stringify(scopes),
    );
  }
  assert.throws(
    () => assertMobilePairingScopes('orchestration:read orchestration:operate'),
    /exactly/,
  );
  const frozen = assertMobilePairingScopes(['orchestration:operate', 'orchestration:read']);
  assert.equal(Object.isFrozen(frozen), true);
});

test('creates restricted one-time grants bound to the profile, identity and environment', async () => {
  const store = createFakeGrantStore();
  const adapter = createPairingAdapter({
    binding,
    upstream: store.upstream,
    isActive: () => true,
  });

  const grant = await adapter.createGrant({
    scopes: ['orchestration:read', 'orchestration:operate'],
    label: 'phone',
  });
  assert.equal(grant.id, 'grant-1');
  assert.equal(grant.profileId, 'profile-a');
  assert.equal(grant.identityId, 'identity-a');
  assert.equal(grant.environmentId, 'environment-a');
  assert.deepEqual(grant.scopes, ['orchestration:read', 'orchestration:operate']);
  assert.equal(grant.label, 'phone');
  assert.notEqual(grant.credential, 'desktop-bootstrap-credential');
  assert.deepEqual(store.calls.issue[0], {
    scopes: ['orchestration:read', 'orchestration:operate'],
    label: 'phone',
  });

  const listed = await adapter.listGrants();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, grant.id);
  assert.equal('credential' in listed[0], false);
  assert.equal(listed[0].profileId, 'profile-a');
  assert.equal(listed[0].identityId, 'identity-a');
  assert.equal(listed[0].environmentId, 'environment-a');

  await assert.rejects(
    adapter.createGrant({ scopes: [...T3_STANDARD_CLIENT_SCOPES] }),
    /full T3 standard/,
  );
  await assert.rejects(adapter.createGrant({}), /explicit restricted/);
  assert.equal(store.calls.issue.length, 1);
});

test('preserves upstream grant expiry, single consumption and revocation', async () => {
  const store = createFakeGrantStore();
  const adapter = createPairingAdapter({ binding, upstream: store.upstream });

  const expiring = await adapter.createGrant({ scopes: ['orchestration:read'] });
  store.advances(5 * 60 * 1000);
  assert.throws(() => store.consume(expiring.credential), /expired/);
  assert.deepEqual(await adapter.listGrants(), []);

  const singleUse = await adapter.createGrant({ scopes: ['orchestration:read'] });
  assert.equal(store.consume(singleUse.credential).method, 'one-time-token');
  assert.throws(() => store.consume(singleUse.credential), /Unknown bootstrap credential/);
  assert.deepEqual(await adapter.listGrants(), []);

  const revoked = await adapter.createGrant({ scopes: ['orchestration:read'] });
  assert.equal(await adapter.revokeGrant(revoked.id), true);
  assert.throws(() => store.consume(revoked.credential), /no longer available/);
  assert.equal(await adapter.revokeGrant(revoked.id), false);
  assert.deepEqual(await adapter.listGrants(), []);
});

test('rejects management for an unlocked guard and revokes grants on dispose', async () => {
  const store = createFakeGrantStore();
  let unlocked = true;
  const adapter = createPairingAdapter({
    binding,
    upstream: store.upstream,
    isActive: () => unlocked,
  });

  unlocked = false;
  await assert.rejects(
    adapter.createGrant({ scopes: ['orchestration:read'] }),
    (error) => error instanceof PairingAdapterError && error.code === 'PROFILE_UNAVAILABLE',
  );
  await assert.rejects(
    adapter.listGrants(),
    (error) => error instanceof PairingAdapterError && error.code === 'PROFILE_UNAVAILABLE',
  );
  assert.equal(store.calls.issue.length, 0);

  unlocked = true;
  const grant = await adapter.createGrant({ scopes: ['orchestration:read'] });
  assert.equal(store.consume(grant.credential).subject, 'one-time-token');
  const pending = await adapter.createGrant({ scopes: ['orchestration:read'] });

  const report = await adapter.dispose();
  assert.deepEqual(report, { revoked: 1, failed: 0 });
  assert.equal(store.calls.close, 1);
  assert.throws(() => store.consume(pending.credential), /no longer available/);
  await assert.rejects(adapter.createGrant({ scopes: ['orchestration:read'] }), /closed/);
  assert.deepEqual(await adapter.dispose(), { revoked: 1, failed: 0 });
  assert.equal(store.calls.close, 1);
});

test('switching profiles rejects the old adapter and invalidates its grants', async () => {
  const store = createFakeGrantStore();
  let currentProfileId = 'profile-a';
  const isCurrent = () => currentProfileId === 'profile-a';
  const oldAdapter = createPairingAdapter({
    binding,
    upstream: store.upstream,
    isActive: isCurrent,
  });
  const grant = await oldAdapter.createGrant({ scopes: ['orchestration:read'] });

  currentProfileId = 'profile-b';
  const unavailable = (error) =>
    error instanceof PairingAdapterError && error.code === 'PROFILE_UNAVAILABLE';
  await assert.rejects(oldAdapter.createGrant({ scopes: ['orchestration:read'] }), unavailable);
  await assert.rejects(oldAdapter.listGrants(), unavailable);
  await assert.rejects(oldAdapter.revokeGrant(grant.id), unavailable);
  assert.equal(store.calls.issue.length, 1);

  const report = await oldAdapter.dispose();
  assert.deepEqual(report, { revoked: 1, failed: 0 });
  assert.throws(() => store.consume(grant.credential), /no longer available/);

  const nextAdapter = createPairingAdapter({
    binding: {
      profileId: 'profile-b',
      identityId: 'identity-b',
      environmentId: 'environment-a',
    },
    upstream: store.upstream,
    isActive: () => currentProfileId === 'profile-b',
  });
  assert.deepEqual(await nextAdapter.listGrants(), []);
  const nextGrant = await nextAdapter.createGrant({ scopes: ['orchestration:read'] });
  assert.equal(nextGrant.profileId, 'profile-b');
  assert.equal(nextGrant.identityId, 'identity-b');
  assert.equal(nextGrant.credential.length > 0, true);
  await nextAdapter.dispose();
});

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

test('locked upstream transport uses token exchange, restricted payloads and never returns bootstrap credentials', async () => {
  const requests = [];
  let pairingCredential = 'PAIR12345678';
  const server = createServer(async (request, response) => {
    const body = await readBody(request);
    requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      contentType: request.headers['content-type'],
      body,
    });
    response.setHeader('content-type', 'application/json');
    if (request.method === 'POST' && request.url === '/oauth/token') {
      response.end(
        JSON.stringify({
          access_token: 'admin-bearer-token',
          issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'orchestration:read access:write',
        }),
      );
      return;
    }
    if (request.method === 'POST' && request.url === '/api/auth/pairing-token') {
      response.end(
        JSON.stringify({
          id: 'grant-http-1',
          credential: pairingCredential,
          expiresAt: '2026-12-23T12:05:00.000Z',
        }),
      );
      return;
    }
    if (request.method === 'POST' && request.url === '/api/auth/pairing-links/revoke') {
      response.end(JSON.stringify({ revoked: true }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const httpBaseUrl = `http://127.0.0.1:${port}`;
  let listCalls = 0;
  let transport;
  try {
    transport = createLockedUpstreamPairingTransport({
      httpBaseUrl,
      credential: 'desktop-bootstrap-secret',
      expectedEnvironmentId: 'environment-a',
      listActiveImpl: async ({ expectedEnvironmentId }) => {
        listCalls += 1;
        assert.equal(expectedEnvironmentId, 'environment-a');
        return [
          {
            id: 'grant-http-1',
            permissions: ['orchestration:read'],
            scopes: ['orchestration:read'],
            subject: 'one-time-token',
            label: 'phone',
            createdAt: 1_700_000_000_000,
            expiresAt: { epochMillis: 1_700_000_300_000 },
            credential: 'must-not-leak',
          },
        ];
      },
    });
    const adapter = createPairingAdapter({
      binding,
      upstream: transport,
      isActive: () => true,
    });

    const grant = await adapter.createGrant({
      scopes: ['orchestration:read'],
      label: 'phone',
    });
    assert.equal(grant.id, 'grant-http-1');
    assert.equal(grant.credential, 'PAIR12345678');
    assert.notEqual(grant.credential, 'desktop-bootstrap-secret');
    assert.notEqual(grant.credential, 'admin-bearer-token');

    const tokenRequest = requests.find((entry) => entry.url === '/oauth/token');
    const form = new URLSearchParams(tokenRequest.body);
    assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:token-exchange');
    assert.equal(form.get('subject_token'), 'desktop-bootstrap-secret');
    assert.equal(
      form.get('subject_token_type'),
      'urn:t3:params:oauth:token-type:environment-bootstrap',
    );
    assert.equal(form.get('requested_token_type'), 'urn:ietf:params:oauth:token-type:access_token');

    const issueRequest = requests.find((entry) => entry.url === '/api/auth/pairing-token');
    assert.equal(issueRequest.authorization, 'Bearer admin-bearer-token');
    assert.deepEqual(JSON.parse(issueRequest.body), {
      scopes: ['orchestration:read'],
      label: 'phone',
    });

    const listed = await adapter.listGrants();
    assert.equal(listCalls, 1);
    assert.equal(listed[0].id, 'grant-http-1');
    assert.equal(listed[0].createdAt, '2023-11-14T22:13:20.000Z');
    assert.equal(listed[0].expiresAt, '2023-11-14T22:18:20.000Z');
    assert.equal('credential' in listed[0], false);

    assert.equal(await adapter.revokeGrant('grant-http-1'), true);
    const revokeRequest = requests.find((entry) => entry.url === '/api/auth/pairing-links/revoke');
    assert.deepEqual(JSON.parse(revokeRequest.body), { id: 'grant-http-1' });
    assert.equal(requests.filter((entry) => entry.url === '/oauth/token').length, 1);

    const beforeRejected = requests.length;
    await assert.rejects(
      transport.issueOneTimeToken({ scopes: [...T3_STANDARD_CLIENT_SCOPES] }),
      /full T3 standard/,
    );
    assert.equal(requests.length, beforeRejected);
    await adapter.dispose();
    await assert.rejects(transport.listActive(), /closed/);
  } finally {
    await transport?.close?.().catch(() => undefined);
    server.close();
    await once(server, 'close');
  }
});

test('locked upstream transport refuses a response replaying the desktop bootstrap credential', async () => {
  const server = createServer(async (request, response) => {
    await readBody(request);
    response.setHeader('content-type', 'application/json');
    if (request.url === '/oauth/token') {
      response.end(
        JSON.stringify({
          access_token: 'admin-bearer-token',
          issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'access:write',
        }),
      );
      return;
    }
    response.end(
      JSON.stringify({
        id: 'grant-leak',
        credential: 'desktop-bootstrap-secret',
        expiresAt: '2026-12-23T12:05:00.000Z',
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const transport = createLockedUpstreamPairingTransport({
    httpBaseUrl: `http://127.0.0.1:${port}`,
    credential: 'desktop-bootstrap-secret',
    expectedEnvironmentId: 'environment-a',
  });
  try {
    await assert.rejects(
      transport.issueOneTimeToken({ scopes: ['orchestration:read'] }),
      /returned a desktop credential/,
    );
  } finally {
    await transport.close();
    server.close();
    await once(server, 'close');
  }
});

test('locked upstream transport rejects an unexpected issued token type without minting a pairing credential', async () => {
  const requests = [];
  let issuedTokenType = 'urn:t3:params:oauth:token-type:access_token';
  const server = createServer(async (request, response) => {
    const body = await readBody(request);
    requests.push({ url: request.url, authorization: request.headers.authorization, body });
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        access_token: 'admin-bearer-token',
        ...(issuedTokenType === undefined ? {} : { issued_token_type: issuedTokenType }),
        token_type: 'Bearer',
        expires_in: 3600,
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const transport = createLockedUpstreamPairingTransport({
    httpBaseUrl: `http://127.0.0.1:${port}`,
    credential: 'desktop-bootstrap-secret',
    expectedEnvironmentId: 'environment-a',
  });
  const rejectsUnexpected = (error) =>
    error instanceof PairingAdapterError &&
    error.code === 'PAIRING_UPSTREAM_INVALID' &&
    /unexpected token type/.test(error.message) &&
    !error.message.includes('desktop-bootstrap-secret') &&
    !error.message.includes('admin-bearer-token');
  try {
    await assert.rejects(
      transport.issueOneTimeToken({ scopes: ['orchestration:read'] }),
      rejectsUnexpected,
    );
    issuedTokenType = undefined;
    await assert.rejects(
      transport.issueOneTimeToken({ scopes: ['orchestration:read'] }),
      rejectsUnexpected,
    );
    assert.equal(
      requests.some((entry) => entry.url === '/api/auth/pairing-token'),
      false,
    );
  } finally {
    await transport.close();
    server.close();
    await once(server, 'close');
  }
});

test('locked upstream transport re-exchanges with a time-windowed bootstrap credential after the bearer expires', async () => {
  const requests = [];
  let clock = 1_700_000_000_000;
  let bootstrapSequence = 0;
  let grantSequence = 0;
  const usedBootstrapTokens = new Set();
  const server = createServer(async (request, response) => {
    const body = await readBody(request);
    requests.push({ url: request.url, authorization: request.headers.authorization, body });
    response.setHeader('content-type', 'application/json');
    if (request.url === '/oauth/token') {
      const subjectToken = new URLSearchParams(body).get('subject_token');
      if (usedBootstrapTokens.has(subjectToken)) {
        response.statusCode = 401;
        response.end(JSON.stringify({ error: 'bootstrap_expired' }));
        return;
      }
      usedBootstrapTokens.add(subjectToken);
      response.end(
        JSON.stringify({
          access_token: `admin-bearer-${usedBootstrapTokens.size}`,
          issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
      );
      return;
    }
    grantSequence += 1;
    response.end(
      JSON.stringify({
        id: `grant-rotating-${grantSequence}`,
        credential: `PAIR${String(grantSequence).padStart(8, '0')}`,
        expiresAt: '2026-12-23T12:05:00.000Z',
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const transport = createLockedUpstreamPairingTransport({
    httpBaseUrl: `http://127.0.0.1:${port}`,
    credential: async () => {
      bootstrapSequence += 1;
      return `bootstrap-${bootstrapSequence}`;
    },
    expectedEnvironmentId: 'environment-a',
    now: () => clock,
  });
  try {
    const first = await transport.issueOneTimeToken({ scopes: ['orchestration:read'] });
    const second = await transport.issueOneTimeToken({ scopes: ['orchestration:read'] });
    assert.equal(first.id, 'grant-rotating-1');
    assert.equal(second.id, 'grant-rotating-2');
    assert.equal(requests.filter((entry) => entry.url === '/oauth/token').length, 1);
    assert.equal(bootstrapSequence, 1);

    clock += 3600 * 1000;
    const third = await transport.issueOneTimeToken({ scopes: ['orchestration:read'] });
    assert.equal(third.id, 'grant-rotating-3');

    const tokenRequests = requests.filter((entry) => entry.url === '/oauth/token');
    assert.equal(tokenRequests.length, 2);
    assert.deepEqual(
      tokenRequests.map((entry) => new URLSearchParams(entry.body).get('subject_token')),
      ['bootstrap-1', 'bootstrap-2'],
    );
    assert.deepEqual(
      requests
        .filter((entry) => entry.url === '/api/auth/pairing-token')
        .map((entry) => entry.authorization),
      ['Bearer admin-bearer-1', 'Bearer admin-bearer-1', 'Bearer admin-bearer-2'],
    );
  } finally {
    await transport.close();
    server.close();
    await once(server, 'close');
  }
});

test('C-a-3a revoke closure revokes both the pairing link and the exchanged client session', async () => {
  const store = createFakeGrantStore();
  const revokedSessions = [];
  const upstream = {
    ...store.upstream,
    async revokeClientSession(sessionId) {
      revokedSessions.push(sessionId);
      return true;
    },
  };
  const adapter = createPairingAdapter({ binding, upstream, isActive: () => true });
  const grant = await adapter.createGrant({
    scopes: ['orchestration:read', 'orchestration:operate'],
  });
  // The phone exchanged the grant for a client session; the desktop records
  // the mapping when the session is confirmed.
  store.consume(grant.credential);
  assert.equal(adapter.registerExchangedSession(grant.id, 'session-1'), true);
  assert.equal(adapter.sessionIdForGrant(grant.id), 'session-1');
  assert.equal(await adapter.revokeGrant(grant.id), true);
  assert.deepEqual(revokedSessions, ['session-1']);
  assert.equal(adapter.sessionIdForGrant(grant.id), null);

  // Self revoke only targets the session resolved from the phone's own token.
  const self = await adapter.createGrant({
    scopes: ['orchestration:read', 'orchestration:operate'],
  });
  store.consume(self.credential);
  adapter.registerExchangedSession(self.id, 'session-2');
  const selfRevoked = [];
  const selfUpstream = {
    ...upstream,
    async revokeSelf(token) {
      selfRevoked.push(token);
      return true;
    },
    sessionIdForToken: () => 'session-2',
  };
  const selfAdapter = createPairingAdapter({
    binding,
    upstream: selfUpstream,
    isActive: () => true,
  });
  selfAdapter.registerExchangedSession(self.id, 'session-2');
  assert.equal(await selfAdapter.revokeOwnSession('phone-access-token'), true);
  assert.deepEqual(selfRevoked, ['phone-access-token']);
  await assert.rejects(selfAdapter.revokeOwnSession(''), /accessToken is required/);
});

test('C-a-3c-1 identifies remote browser sessions and revokes them without touching desktop local login', async () => {
  const store = createFakeGrantStore();
  const sessions = new Map([
    [
      'desktop-local-1',
      {
        sessionId: 'desktop-local-1',
        subject: DESKTOP_BOOTSTRAP_SUBJECT,
        method: BROWSER_SESSION_METHOD,
        permissions: [...T3_STANDARD_CLIENT_SCOPES],
        client: { label: 'Desktop', deviceType: 'desktop' },
        issuedAt: 1_700_000_000_000,
        expiresAt: 1_702_592_000_000,
        lastConnectedAt: 1_700_000_050_000,
        connected: true,
        current: false,
      },
    ],
    [
      'admin-bearer-1',
      {
        sessionId: 'admin-bearer-1',
        subject: DESKTOP_BOOTSTRAP_SUBJECT,
        method: 'bearer-access-token',
        permissions: [...T3_STANDARD_CLIENT_SCOPES],
        client: { label: 'MemoFlow desktop pairing', deviceType: 'desktop' },
        issuedAt: 1_700_000_000_000,
        expiresAt: 1_700_003_600_000,
        lastConnectedAt: null,
        connected: false,
        current: true,
      },
    ],
    [
      'phone-browser-1',
      {
        sessionId: 'phone-browser-1',
        subject: PAIRING_LINK_SUBJECT,
        method: BROWSER_SESSION_METHOD,
        permissions: ['orchestration:read', 'orchestration:operate'],
        client: { label: 'Pixel', deviceType: 'mobile', os: 'Android', browser: 'Chrome' },
        issuedAt: 1_700_000_010_000,
        expiresAt: 1_702_592_010_000,
        lastConnectedAt: { epochMillis: 1_700_000_060_000 },
        connected: true,
        current: false,
      },
    ],
    [
      'phone-browser-2',
      {
        sessionId: 'phone-browser-2',
        subject: PAIRING_LINK_SUBJECT,
        method: BROWSER_SESSION_METHOD,
        permissions: ['orchestration:read', 'orchestration:operate'],
        client: { label: 'Tablet', deviceType: 'tablet' },
        issuedAt: 1_700_000_020_000,
        expiresAt: 1_702_592_020_000,
        lastConnectedAt: null,
        connected: false,
        current: false,
      },
    ],
  ]);
  const revokedIds = [];
  let unlocked = true;
  const adapter = createPairingAdapter({
    binding,
    isActive: () => unlocked,
    upstream: {
      ...store.upstream,
      async listClientSessions() {
        return [...sessions.values()];
      },
      async revokeClientSession(sessionId) {
        revokedIds.push(sessionId);
        return sessions.delete(sessionId);
      },
    },
  });

  assert.equal(isRemoteBrowserClientSession(sessions.get('phone-browser-1')), true);
  assert.equal(isRemoteBrowserClientSession(sessions.get('desktop-local-1')), false);
  assert.equal(isRemoteBrowserClientSession(sessions.get('admin-bearer-1')), false);
  assert.equal(
    isRemoteBrowserClientSession({ ...sessions.get('phone-browser-1'), current: true }),
    false,
  );

  const listed = await adapter.listClientSessions();
  assert.equal(listed.length, 4);
  assert.equal(listed.find((s) => s.sessionId === 'desktop-local-1').isBrowserSession, true);
  assert.equal(listed.find((s) => s.sessionId === 'desktop-local-1').isRemoteBrowserSession, false);
  assert.equal(listed.find((s) => s.sessionId === 'phone-browser-1').isRemoteBrowserSession, true);
  assert.equal(listed.find((s) => s.sessionId === 'phone-browser-1').profileId, 'profile-a');
  assert.equal(
    listed.find((s) => s.sessionId === 'phone-browser-1').lastConnectedAt,
    '2023-11-14T22:14:20.000Z',
  );

  // Cross-profile / locked rejection.
  unlocked = false;
  await assert.rejects(
    adapter.listClientSessions(),
    (error) => error instanceof PairingAdapterError && error.code === 'PROFILE_UNAVAILABLE',
  );
  await assert.rejects(
    adapter.revokeClientSession('phone-browser-1'),
    (error) => error instanceof PairingAdapterError && error.code === 'PROFILE_UNAVAILABLE',
  );
  await assert.rejects(
    adapter.revokeRemoteBrowserSessions(),
    (error) => error instanceof PairingAdapterError && error.code === 'PROFILE_UNAVAILABLE',
  );

  // Re-unlock, register phone-browser-1 as exchanged to verify no double revoke.
  unlocked = true;
  const pending = await adapter.createGrant({
    scopes: ['orchestration:read', 'orchestration:operate'],
  });
  adapter.registerExchangedSession('consumed-grant', 'phone-browser-1');
  const report = await adapter.dispose();
  assert.deepEqual(report, { revoked: 3, failed: 0 });
  assert.deepEqual(revokedIds, ['phone-browser-1', 'phone-browser-2']);
  assert.equal(sessions.has('desktop-local-1'), true);
  assert.equal(sessions.has('admin-bearer-1'), true);
  assert.throws(() => store.consume(pending.credential), /no longer available/);
});

test('C-a-3c-1 locked upstream transport lists access snapshot client sessions and revokes via /api/auth/clients/revoke', async () => {
  const requests = [];
  const server = createServer(async (request, response) => {
    const body = await readBody(request);
    requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      body,
    });
    response.setHeader('content-type', 'application/json');
    if (request.url === '/oauth/token') {
      response.end(
        JSON.stringify({
          access_token: 'admin-bearer-token',
          issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
      );
      return;
    }
    if (request.url === '/api/auth/clients/revoke') {
      const parsed = JSON.parse(body);
      response.end(JSON.stringify({ revoked: parsed.sessionId === 'phone-session-1' }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const transport = createLockedUpstreamPairingTransport({
    httpBaseUrl: `http://127.0.0.1:${port}`,
    credential: 'desktop-bootstrap-secret',
    expectedEnvironmentId: 'environment-a',
    listAccessSnapshotImpl: async ({ expectedEnvironmentId }) => {
      assert.equal(expectedEnvironmentId, 'environment-a');
      return {
        pairingLinks: [
          {
            id: 'grant-1',
            permissions: ['orchestration:read', 'orchestration:operate'],
            subject: PAIRING_LINK_SUBJECT,
            createdAt: 1_700_000_000_000,
            expiresAt: 1_700_000_300_000,
          },
        ],
        clientSessions: [
          {
            sessionId: 'phone-session-1',
            subject: PAIRING_LINK_SUBJECT,
            method: BROWSER_SESSION_METHOD,
            permissions: ['orchestration:read', 'orchestration:operate'],
            client: { label: 'Phone', deviceType: 'mobile' },
            issuedAt: 1_700_000_000_000,
            expiresAt: 1_702_592_000_000,
            lastConnectedAt: null,
            connected: true,
            current: false,
          },
        ],
      };
    },
  });
  try {
    const links = await transport.listActive();
    assert.equal(links.length, 1);
    assert.equal(links[0].id, 'grant-1');

    const sessions = await transport.listClientSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].sessionId, 'phone-session-1');
    assert.equal(sessions[0].subject, PAIRING_LINK_SUBJECT);
    assert.equal(sessions[0].method, BROWSER_SESSION_METHOD);

    assert.equal(await transport.revokeClientSession('phone-session-1'), true);
    assert.equal(await transport.revokeClientSession('missing-session'), false);
    const revokeCalls = requests.filter((entry) => entry.url === '/api/auth/clients/revoke');
    assert.equal(revokeCalls.length, 2);
    assert.equal(revokeCalls[0].authorization, 'Bearer admin-bearer-token');
    assert.deepEqual(JSON.parse(revokeCalls[0].body), { sessionId: 'phone-session-1' });
  } finally {
    await transport.close();
    server.close();
    await once(server, 'close');
  }
});

test('detach closes the local transport without revoking persistent pairing grants', async () => {
  let revoked = 0;
  let closed = 0;
  const adapter = createPairingAdapter({
    binding: { profileId: 'p_A', identityId: 'owner', environmentId: 'environment-a' },
    upstream: {
      async issueOneTimeToken() {
        return {
          id: 'grant-1',
          credential: 'ONE_TIME_SECRET',
          expiresAt: '2099-01-01T00:00:00.000Z',
        };
      },
      async listActive() {
        return [{ id: 'grant-1', scopes: MOBILE_PAIRING_SCOPES, subject: 'one-time-token' }];
      },
      async revoke() {
        revoked += 1;
        return true;
      },
      async close() {
        closed += 1;
      },
    },
  });
  assert.deepEqual(await adapter.detach(), { revoked: 0, failed: 0 });
  assert.equal(revoked, 0);
  assert.equal(closed, 1);
  assert.deepEqual(await adapter.dispose(), { revoked: 0, failed: 0 });
  assert.equal(revoked, 0);
  assert.equal(closed, 1);
});

function idleActivity(overrides = {}) {
  return {
    auth: { pairingLinks: [], clientSessions: [], connectDevices: [] },
    terminals: [],
    threads: [],
    inFlightBusinessCalls: 0,
    ...overrides,
  };
}

test('service activity requires every surface to be present and idle', () => {
  const now = Date.parse('2026-12-29T12:00:00.000Z');
  assert.deepEqual(evaluateServiceActivity(idleActivity(), { now }), {
    safe: true,
    reasons: [],
    details: {
      remoteAccessEnabled: false,
      connectedClients: 0,
      pairingLinks: 0,
      connectDevices: 0,
      terminals: 0,
      activeTerminals: 0,
      threads: 0,
      activeThreads: 0,
      inFlightBusinessCalls: 0,
    },
  });
  assert.equal(
    evaluateServiceActivity(idleActivity(), { now, remoteAccessEnabled: true }).safe,
    false,
  );
  assert.ok(
    evaluateServiceActivity(idleActivity(), { now, remoteAccessEnabled: true }).reasons.includes(
      'remote-access',
    ),
  );
  for (const snapshot of [
    { ...idleActivity(), auth: undefined },
    { ...idleActivity(), terminals: undefined },
    { ...idleActivity(), threads: undefined },
    { ...idleActivity(), inFlightBusinessCalls: undefined },
    { ...idleActivity(), inFlightBusinessCalls: 1 },
  ]) {
    assert.equal(evaluateServiceActivity(snapshot, { now }).safe, false);
  }
});

test('service activity protects external clients, pairing, terminals and background work', () => {
  const now = Date.parse('2026-12-29T12:00:00.000Z');
  const cases = [
    [
      idleActivity({
        auth: {
          pairingLinks: [],
          connectDevices: [],
          clientSessions: [
            {
              sessionId: 'probe',
              subject: DESKTOP_BOOTSTRAP_SUBJECT,
              method: BROWSER_SESSION_METHOD,
              connected: true,
              current: true,
              expiresAt: '2099-01-01T00:00:00.000Z',
            },
            {
              sessionId: 'external',
              subject: PAIRING_LINK_SUBJECT,
              method: BROWSER_SESSION_METHOD,
              connected: true,
              current: false,
              expiresAt: '2099-01-01T00:00:00.000Z',
            },
          ],
        },
      }),
      'connected-client',
    ],
    [
      idleActivity({
        auth: {
          pairingLinks: [
            {
              id: 'pair-1',
              subject: 'one-time-token',
              expiresAt: '2099-01-01T00:00:00.000Z',
            },
          ],
          clientSessions: [],
          connectDevices: [],
        },
      }),
      'pairing-link',
    ],
    [
      idleActivity({
        auth: {
          pairingLinks: [
            {
              id: 'pair-2',
              subject: 'one-time-token',
              connectDeviceRequest: { verificationCode: '1234' },
              expiresAt: '2099-01-01T00:00:00.000Z',
            },
          ],
          clientSessions: [],
          connectDevices: [],
        },
      }),
      'pairing-approval',
    ],
    [
      idleActivity({
        auth: {
          pairingLinks: [],
          clientSessions: [],
          connectDevices: [{ proofKeyThumbprint: 'thumb', verificationCode: '1234' }],
        },
      }),
      'connect-device',
    ],
    [
      idleActivity({
        auth: {
          pairingLinks: [],
          connectDevices: [],
          clientSessions: [
            {
              sessionId: 'mcp',
              subject: 'mcp-client',
              method: 'bearer-access-token',
              connected: false,
              current: false,
              expiresAt: '2099-01-01T00:00:00.000Z',
            },
          ],
        },
      }),
      'mcp-client-session',
    ],
    [
      idleActivity({ terminals: [{ status: 'running', hasRunningSubprocess: false }] }),
      'terminal-active',
    ],
    [
      idleActivity({ terminals: [{ status: 'exited', hasRunningSubprocess: true }] }),
      'terminal-active',
    ],
    [idleActivity({ threads: [{ id: 't', activeRunId: 'run-1' }] }), 'active-run'],
    [idleActivity({ threads: [{ id: 't', activityRunStatus: 'waiting' }] }), 'active-run'],
    [
      idleActivity({
        threads: [{ id: 't', pendingRuntimeRequest: { id: 'req-1', kind: 'approval' } }],
      }),
      'pending-approval',
    ],
    [
      idleActivity({
        threads: [{ id: 't', pendingBackgroundTasks: [{ taskId: 'task-1', kind: 'command' }] }],
      }),
      'background-task',
    ],
    [idleActivity({ threads: [{ id: 't', runningSubagentCount: 1 }] }), 'running-subagent'],
    [idleActivity({ threads: [{ id: 't', blockedOnThreadWait: true }] }), 'blocked-thread'],
    [idleActivity({ threads: [{ id: 't', handoffBlocked: true }] }), 'handoff-blocked'],
    [
      idleActivity({ threads: [{ id: 't', titleRegeneration: { requestId: 'r-1' } }] }),
      'background-write',
    ],
    [
      idleActivity({
        threads: [
          {
            id: 't',
            pullRequests: [{ source: 'manual', watch: { passed: false } }],
          },
        ],
      }),
      'pull-request-watch',
    ],
    [idleActivity({ inFlightBusinessCalls: 1 }), 'mcp-request'],
  ];
  for (const [snapshot, reason] of cases) {
    const result = evaluateServiceActivity(snapshot, { now });
    assert.equal(result.safe, false, reason);
    assert.ok(result.reasons.includes(reason), `${reason}: ${result.reasons.join(',')}`);
  }
  // An exited terminal with no running subprocess and a deleted active-looking thread are idle.
  const idle = evaluateServiceActivity(
    idleActivity({
      terminals: [{ status: 'exited', hasRunningSubprocess: false }],
      threads: [{ id: 't', activeRunId: 'stale', deletedAt: '2026-12-29T11:00:00.000Z' }],
    }),
    { now },
  );
  assert.equal(idle.safe, true);
  assert.deepEqual(idle.reasons, []);
});

test('locked upstream transport reads service activity through the locked bearer', async () => {
  const requests = [];
  const server = createServer(async (request, response) => {
    const body = await readBody(request);
    requests.push({ url: request.url, authorization: request.headers.authorization, body });
    response.setHeader('content-type', 'application/json');
    if (request.url === '/oauth/token') {
      response.end(
        JSON.stringify({
          access_token: 'admin-bearer-token',
          issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const transport = createLockedUpstreamPairingTransport({
    httpBaseUrl: `http://127.0.0.1:${port}`,
    credential: 'desktop-bootstrap-secret',
    expectedEnvironmentId: 'environment-a',
    activitySnapshotImpl: async ({ bearerToken, expectedEnvironmentId, httpBaseUrl }) => {
      assert.equal(bearerToken, 'admin-bearer-token');
      assert.equal(expectedEnvironmentId, 'environment-a');
      assert.equal(httpBaseUrl, `http://127.0.0.1:${port}`);
      return idleActivity();
    },
  });
  try {
    const snapshot = await transport.inspectServiceActivity();
    assert.equal(snapshot.inFlightBusinessCalls, 0);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/oauth/token');
  } finally {
    await transport.close();
    server.close();
    await once(server, 'close');
  }
});
