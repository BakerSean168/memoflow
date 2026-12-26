import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bindBusinessHost } from './business-host.mjs';
import {
  BROWSER_SESSION_METHOD,
  DESKTOP_BOOTSTRAP_SUBJECT,
  MOBILE_PAIRING_SCOPES,
  PAIRING_LINK_SUBJECT,
  PairingAdapterError,
  createLockedUpstreamPairingTransport,
  createPairingAdapter,
} from './pairing-adapter.mjs';
import {
  DESKTOP_SERVER_MODE,
  MOBILE_WEB_ACCESS_MODES,
  NATIVE_REMOTE_AUTH_POLICIES,
  buildDesktopBootstrapPayload,
  buildNativePairingUrl,
  collectReachableLanIpv4Addresses,
  isRemoteBrowserClientSession,
  publishNativeRemoteOrigin,
  resolveMobileWebAccess,
} from './mobile-web-access.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const DIST_T3_ROOT = path.join(REPO_ROOT, 'dist/t3');
const NODE_BINARY = path.join(DIST_T3_ROOT, process.platform === 'win32' ? 'node.exe' : 'node');
const SERVER_ENTRY = path.join(DIST_T3_ROOT, 'server/bin.mjs');
const CLIENT_INDEX = path.join(DIST_T3_ROOT, 'server/client/index.html');
const hasDistT3 = existsSync(NODE_BINARY) && existsSync(SERVER_ENTRY) && existsSync(CLIENT_INDEX);

test('defaults to loopback local-only mode and requires strict boolean opt-in for native remote access', () => {
  for (const input of [
    undefined,
    {},
    { remoteAccessEnabled: false },
    { remoteAccessEnabled: 'true' },
    { remoteAccessEnabled: 1 },
    { remoteAccessEnabled: null },
  ]) {
    assert.deepEqual(resolveMobileWebAccess(input), {
      mode: MOBILE_WEB_ACCESS_MODES.LOCAL_ONLY,
      serverMode: DESKTOP_SERVER_MODE,
      listenHost: '127.0.0.1',
      baseUrlHost: '127.0.0.1',
      remoteReachable: false,
      authPolicy: NATIVE_REMOTE_AUTH_POLICIES.LOCAL,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    });
  }

  assert.deepEqual(resolveMobileWebAccess({ remoteAccessEnabled: true }), {
    mode: MOBILE_WEB_ACCESS_MODES.NETWORK_ACCESSIBLE,
    serverMode: DESKTOP_SERVER_MODE,
    listenHost: '0.0.0.0',
    baseUrlHost: '127.0.0.1',
    remoteReachable: true,
    authPolicy: NATIVE_REMOTE_AUTH_POLICIES.REMOTE,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  });
});

test('builds upstream desktop bootstrap payload from resolved access mode', () => {
  const local = resolveMobileWebAccess({ remoteAccessEnabled: false });
  assert.deepEqual(
    buildDesktopBootstrapPayload({
      access: local,
      port: 4123,
      t3Home: '/isolated/t3',
      shellEnvironmentPrepared: true,
      desktopBootstrapToken: 'tok-1',
      desktopBootstrapSecret: 'sec-1',
      desktopReadinessSecret: 'rdy-1',
    }),
    {
      mode: 'desktop',
      shellEnvironmentPrepared: true,
      noBrowser: true,
      port: 4123,
      t3Home: '/isolated/t3',
      host: '127.0.0.1',
      desktopBootstrapToken: 'tok-1',
      desktopBootstrapSecret: 'sec-1',
      desktopReadinessSecret: 'rdy-1',
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    },
  );

  const remote = resolveMobileWebAccess({ remoteAccessEnabled: true });
  assert.equal(
    buildDesktopBootstrapPayload({
      access: remote,
      port: 4123,
      t3Home: '/isolated/t3',
      desktopBootstrapToken: 'tok-2',
      desktopBootstrapSecret: 'sec-2',
      desktopReadinessSecret: 'rdy-2',
    }).host,
    '0.0.0.0',
  );
  assert.throws(() => buildDesktopBootstrapPayload({ access: remote, port: 0 }), RangeError);
});

test('publishes reachable native T3 origins only when remote access is enabled', () => {
  const interfaces = {
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    eth0: [
      { address: '192.168.50.20', family: 'IPv4', internal: false },
      { address: 'fe80::1', family: 'IPv6', internal: false },
    ],
    wlan0: [
      { address: '10.0.0.15', family: 4, internal: false },
      { address: '169.254.1.2', family: 'IPv4', internal: false },
      { address: '0.0.0.0', family: 'IPv4', internal: false },
      { address: '192.168.50.20', family: 'IPv4', internal: false },
    ],
  };

  assert.deepEqual(collectReachableLanIpv4Addresses(interfaces), ['10.0.0.15', '192.168.50.20']);

  const localAccess = resolveMobileWebAccess({ remoteAccessEnabled: false });
  assert.deepEqual(publishNativeRemoteOrigin({ access: localAccess, port: 4001, interfaces }), {
    enabled: false,
    mode: 'local-only',
    authPolicy: 'desktop-managed-local',
    port: 4001,
    localOrigin: 'http://127.0.0.1:4001',
    bindOrigin: undefined,
    reachableOrigins: [],
  });

  const remoteAccess = resolveMobileWebAccess({ remoteAccessEnabled: true });
  assert.deepEqual(publishNativeRemoteOrigin({ access: remoteAccess, port: 4001, interfaces }), {
    enabled: true,
    mode: 'network-accessible',
    authPolicy: 'remote-reachable',
    port: 4001,
    localOrigin: 'http://127.0.0.1:4001',
    bindOrigin: 'http://0.0.0.0:4001',
    reachableOrigins: ['http://10.0.0.15:4001', 'http://192.168.50.20:4001'],
  });

  assert.throws(
    () => publishNativeRemoteOrigin({ access: remoteAccess, port: 70000, interfaces }),
    RangeError,
  );
  assert.throws(
    () => publishNativeRemoteOrigin({ access: remoteAccess, port: 1.5, interfaces }),
    RangeError,
  );
});

test('formats upstream native /pair#token=<credential> URLs and rejects unsafe inputs', () => {
  assert.equal(
    buildNativePairingUrl('http://192.168.50.20:4001/some/path?x=1', 'PAIR+123/='),
    'http://192.168.50.20:4001/pair#token=PAIR%2B123%2F%3D',
  );
  assert.equal(
    buildNativePairingUrl('https://desktop.ts.net:8443', 'TOKEN'),
    'https://desktop.ts.net:8443/pair#token=TOKEN',
  );
  assert.throws(() => buildNativePairingUrl('ftp://192.168.50.20:4001', 'TOKEN'), TypeError);
  assert.throws(
    () => buildNativePairingUrl('http://user:pass@192.168.50.20:4001', 'TOKEN'),
    TypeError,
  );
  assert.throws(() => buildNativePairingUrl('http://192.168.50.20:4001', '   '), TypeError);
});

test('classifies only paired one-time-token browser sessions as remote browser sessions', () => {
  assert.equal(
    isRemoteBrowserClientSession({
      method: BROWSER_SESSION_METHOD,
      subject: PAIRING_LINK_SUBJECT,
      current: false,
    }),
    true,
  );
  assert.equal(
    isRemoteBrowserClientSession({
      method: BROWSER_SESSION_METHOD,
      subject: DESKTOP_BOOTSTRAP_SUBJECT,
      current: false,
    }),
    false,
  );
  assert.equal(
    isRemoteBrowserClientSession({
      method: 'bearer-access-token',
      subject: PAIRING_LINK_SUBJECT,
      current: false,
    }),
    false,
  );
  assert.equal(
    isRemoteBrowserClientSession({
      method: BROWSER_SESSION_METHOD,
      subject: PAIRING_LINK_SUBJECT,
      current: true,
    }),
    false,
  );
});

const DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS = 12 * 60 * 60 * 1000;
const DESKTOP_READINESS_PROOF_PATH = '/.well-known/t3/desktop-readiness';

function computeDesktopBootstrapToken(secret, nowMs = Date.now()) {
  const windowIndex = Math.floor(nowMs / DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS);
  return createHmac('sha256', secret).update(`t3-desktop-bootstrap:${windowIndex}`).digest('hex');
}

function isValidReadinessProof(secret, challenge, proof) {
  const expected = Buffer.from(
    createHmac('sha256', secret).update(`t3-desktop-readiness:${challenge}`).digest('hex'),
    'utf8',
  );
  const actual = Buffer.from(String(proof ?? '').trim(), 'utf8');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function allocatePort(listenHost) {
  const server = createServer();
  server.listen(0, listenHost);
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForReadiness(httpBaseUrl, secret, signal) {
  const challenge = randomBytes(32).toString('hex');
  const url = `${httpBaseUrl}${DESKTOP_READINESS_PROOF_PATH}?challenge=${challenge}`;
  const deadline = Date.now() + 55_000;
  for (;;) {
    signal.throwIfAborted();
    try {
      const response = await fetch(url, { redirect: 'error', signal });
      if (response.ok && isValidReadinessProof(secret, challenge, await response.text())) {
        return;
      }
    } catch {
      // Server still starting.
    }
    if (Date.now() >= deadline) throw new Error('T3 readiness timed out');
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

async function startIsolatedServer({ profileDir, remoteAccessEnabled }) {
  const access = resolveMobileWebAccess({ remoteAccessEnabled });
  const port = await allocatePort(access.listenHost);
  const origin = publishNativeRemoteOrigin({ access, port });
  const t3Home = path.join(profileDir, 't3code');
  await mkdir(t3Home, { recursive: true, mode: 0o700 });
  const desktopReadinessSecret = randomBytes(32).toString('hex');
  const desktopBootstrapSecret = randomBytes(32).toString('hex');
  const desktopBootstrapToken = computeDesktopBootstrapToken(desktopBootstrapSecret);
  const child = spawn(NODE_BINARY, [SERVER_ENTRY, '--bootstrap-fd', '3'], {
    cwd: t3Home,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'ipc'],
    env: {
      HOME: profileDir,
      USERPROFILE: profileDir,
      APPDATA: profileDir,
      LOCALAPPDATA: profileDir,
      XDG_CONFIG_HOME: profileDir,
      XDG_DATA_HOME: profileDir,
      XDG_CACHE_HOME: profileDir,
      TEMP: profileDir,
      TMP: profileDir,
      TMPDIR: profileDir,
      PATH:
        process.platform === 'win32'
          ? [DIST_T3_ROOT, path.join(process.env.SystemRoot ?? '', 'System32')].join(path.delimiter)
          : DIST_T3_ROOT,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      T3CODE_HOME: t3Home,
      T3CODE_TELEMETRY_ENABLED: 'false',
      T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: 'false',
    },
  });
  const controller = new AbortController();
  const exited = new Promise((resolve) => child.once('close', resolve));
  child.once('error', (error) => controller.abort(error));
  const drainBusiness = bindBusinessHost(child, undefined, controller.signal);
  const stop = async () => {
    controller.abort();
    if (child.pid && child.exitCode === null && !child.signalCode) {
      if (process.platform !== 'win32') {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      } else {
        child.kill();
      }
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
      await exited;
      await drainBusiness();
    } finally {
      clearTimeout(timer);
    }
  };
  child.stdio[3].end(
    JSON.stringify(
      buildDesktopBootstrapPayload({
        access,
        port,
        t3Home,
        shellEnvironmentPrepared: true,
        desktopBootstrapToken,
        desktopBootstrapSecret,
        desktopReadinessSecret,
      }),
    ) + '\n',
  );
  const startup = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
  try {
    await waitForReadiness(origin.localOrigin, desktopReadinessSecret, startup);
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    access,
    origin,
    currentBootstrapToken: () => computeDesktopBootstrapToken(desktopBootstrapSecret),
    stop,
  };
}

async function fetchLiveAccessSnapshot(httpBaseUrl, bootstrapToken) {
  const { WebSocket } = await import('ws');
  const form = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token: bootstrapToken,
    subject_token_type: 'urn:t3:params:oauth:token-type:environment-bootstrap',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    client_label: 'MemoFlow test admin',
    client_device_type: 'desktop',
  });
  const tokenRes = await fetch(`${httpBaseUrl}/oauth/token`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: form,
  });
  assert.equal(tokenRes.status, 200);
  const { access_token: adminBearer } = await tokenRes.json();
  const ticketRes = await fetch(`${httpBaseUrl}/api/auth/websocket-ticket/rpc`, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminBearer}` },
  });
  assert.equal(ticketRes.status, 200);
  const { ticket } = await ticketRes.json();
  const wsUrl = `${httpBaseUrl.replace(/^http:/, 'ws:')}/ws?wsTicket=${encodeURIComponent(ticket)}&orchestrationProtocol=2`;
  const socket = new WebSocket(wsUrl);
  try {
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    const payload = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('subscribeAuthAccess timed out')), 10_000);
      socket.on('message', (data) => {
        const decoded = JSON.parse(data.toString('utf8'));
        const frames = Array.isArray(decoded) ? decoded : [decoded];
        for (const frame of frames) {
          if (frame?._tag === 'Ping') {
            socket.send(JSON.stringify({ _tag: 'Pong' }));
            continue;
          }
          if (frame?._tag === 'Chunk' && Array.isArray(frame.values)) {
            const event = frame.values.find((entry) => entry?.type === 'snapshot');
            if (event?.payload) {
              clearTimeout(timer);
              resolve(event.payload);
              return;
            }
          }
          if (frame?._tag === 'Exit') {
            clearTimeout(timer);
            reject(new Error(`subscribeAuthAccess exited: ${JSON.stringify(frame)}`));
            return;
          }
        }
      });
      socket.send(
        JSON.stringify({
          _tag: 'Request',
          id: '1',
          tag: 'subscribeAuthAccess',
          payload: {},
          headers: [],
        }),
      );
    });
    return payload;
  } finally {
    socket.close();
  }
}

function cookieHeaderFromResponse(response) {
  const raw = response.headers.getSetCookie?.() ?? [];
  return raw.map((entry) => entry.split(';', 1)[0]).join('; ');
}

test(
  'isolated T3 server preserves desktop local login and revokes paired remote browser sessions on close',
  { skip: hasDistT3 ? false : 'dist/t3 not built in this environment' },
  async () => {
    const profileDir = await mkdtemp(path.join(tmpdir(), 'mf-native-remote-'));
    let localServer;
    let remoteServer;
    let transport;
    try {
      // 1. Default loopback-only server stays desktop-managed-local and desktop login works.
      localServer = await startIsolatedServer({ profileDir, remoteAccessEnabled: false });
      const localSession = await (
        await fetch(`${localServer.origin.localOrigin}/api/auth/session`)
      ).json();
      assert.equal(localSession.auth.policy, 'desktop-managed-local');
      assert.deepEqual(localSession.auth.bootstrapMethods, ['desktop-bootstrap']);
      const localLogin = await fetch(`${localServer.origin.localOrigin}/api/auth/browser-session`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: localServer.origin.localOrigin,
        },
        body: JSON.stringify({ credential: localServer.currentBootstrapToken() }),
      });
      assert.equal(localLogin.status, 200);
      assert.equal((await localLogin.json()).authenticated, true);
      await localServer.stop();
      localServer = undefined;

      // 2. Opt-in native remote server activates remote-reachable, serves /pair,
      //    keeps desktop local login working, and revokes paired browser session
      //    without invalidating desktop local session.
      remoteServer = await startIsolatedServer({ profileDir, remoteAccessEnabled: true });
      const remoteDescriptor = await (
        await fetch(`${remoteServer.origin.localOrigin}/.well-known/t3/environment`)
      ).json();
      const remoteSession = await (
        await fetch(`${remoteServer.origin.localOrigin}/api/auth/session`)
      ).json();
      assert.equal(remoteSession.auth.policy, 'remote-reachable');
      assert.deepEqual(remoteSession.auth.bootstrapMethods, [
        'desktop-bootstrap',
        'one-time-token',
      ]);

      const pairPage = await fetch(`${remoteServer.origin.localOrigin}/pair`);
      assert.equal(pairPage.status, 200);

      const desktopLogin = await fetch(
        `${remoteServer.origin.localOrigin}/api/auth/browser-session`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: remoteServer.origin.localOrigin,
          },
          body: JSON.stringify({ credential: remoteServer.currentBootstrapToken() }),
        },
      );
      assert.equal(desktopLogin.status, 200);
      const desktopCookie = cookieHeaderFromResponse(desktopLogin);
      assert.equal((await desktopLogin.json()).authenticated, true);

      transport = createLockedUpstreamPairingTransport({
        httpBaseUrl: remoteServer.origin.localOrigin,
        credential: () => remoteServer.currentBootstrapToken(),
        expectedEnvironmentId: remoteDescriptor.environmentId,
      });
      let activeProfile = 'profile-a';
      const adapter = createPairingAdapter({
        binding: {
          profileId: 'profile-a',
          identityId: 'identity-a',
          environmentId: remoteDescriptor.environmentId,
        },
        upstream: transport,
        isActive: () => activeProfile === 'profile-a',
      });

      const grant = await adapter.createGrant({
        scopes: [...MOBILE_PAIRING_SCOPES],
        label: 'Phone',
      });
      const pairingUrl = buildNativePairingUrl(remoteServer.origin.localOrigin, grant.credential);
      assert.equal(pairingUrl.includes('/pair#token='), true);

      // Simulate native browser pairing via POST /api/auth/browser-session.
      const phoneLogin = await fetch(
        `${remoteServer.origin.localOrigin}/api/auth/browser-session`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: remoteServer.origin.localOrigin,
          },
          body: JSON.stringify({ credential: grant.credential }),
        },
      );
      assert.equal(phoneLogin.status, 200);
      const phoneCookie = cookieHeaderFromResponse(phoneLogin);
      assert.equal((await phoneLogin.json()).authenticated, true);

      // Both sessions start authenticated.
      const phoneBefore = await (
        await fetch(`${remoteServer.origin.localOrigin}/api/auth/session`, {
          headers: { cookie: phoneCookie },
        })
      ).json();
      assert.equal(phoneBefore.authenticated, true);
      const desktopBefore = await (
        await fetch(`${remoteServer.origin.localOrigin}/api/auth/session`, {
          headers: { cookie: desktopCookie },
        })
      ).json();
      assert.equal(desktopBefore.authenticated, true);

      // Cross-profile guard blocks management before revoke.
      activeProfile = 'profile-b';
      await assert.rejects(
        adapter.listClientSessions(),
        (error) => error instanceof PairingAdapterError && error.code === 'PROFILE_UNAVAILABLE',
      );
      activeProfile = 'profile-a';

      // Live access snapshot identifies the paired phone browser session separately
      // from the desktop local browser session.
      const pendingGrant = await adapter.createGrant({
        scopes: [...MOBILE_PAIRING_SCOPES],
        label: 'PendingPhone',
      });
      const liveSnapshot = await fetchLiveAccessSnapshot(
        remoteServer.origin.localOrigin,
        remoteServer.currentBootstrapToken(),
      );
      const livePhoneSessions = liveSnapshot.clientSessions.filter(isRemoteBrowserClientSession);
      const liveDesktopSessions = liveSnapshot.clientSessions.filter(
        (session) =>
          session.method === BROWSER_SESSION_METHOD &&
          session.subject === DESKTOP_BOOTSTRAP_SUBJECT,
      );
      assert.equal(livePhoneSessions.length, 1);
      assert.equal(liveDesktopSessions.length >= 1, true);

      // Closing remote access (dispose) revokes BOTH the pending link and the
      // paired remote browser session while preserving the desktop local login.
      const disposeTransport = createLockedUpstreamPairingTransport({
        httpBaseUrl: remoteServer.origin.localOrigin,
        credential: () => remoteServer.currentBootstrapToken(),
        expectedEnvironmentId: remoteDescriptor.environmentId,
        listAccessSnapshotImpl: async () => liveSnapshot,
      });
      const disposeAdapter = createPairingAdapter({
        binding: {
          profileId: 'profile-a',
          identityId: 'identity-a',
          environmentId: remoteDescriptor.environmentId,
        },
        upstream: disposeTransport,
      });
      const listed = await disposeAdapter.listClientSessions();
      assert.equal(listed.filter((s) => s.isRemoteBrowserSession).length, 1);
      assert.equal(
        listed.some((s) => s.subject === DESKTOP_BOOTSTRAP_SUBJECT && s.isRemoteBrowserSession),
        false,
      );
      const report = await disposeAdapter.dispose();
      assert.equal(report.revoked, 2);
      assert.equal(report.failed, 0);

      // Paired remote browser session is immediately invalidated.
      const phoneAfter = await (
        await fetch(`${remoteServer.origin.localOrigin}/api/auth/session`, {
          headers: { cookie: phoneCookie },
        })
      ).json();
      assert.equal(phoneAfter.authenticated, false);
      const revokedTicket = await fetch(
        `${remoteServer.origin.localOrigin}/api/auth/websocket-ticket/rpc`,
        {
          method: 'POST',
          headers: {
            cookie: phoneCookie,
            origin: remoteServer.origin.localOrigin,
          },
        },
      );
      assert.equal(revokedTicket.status, 401);
      assert.equal((await revokedTicket.json()).credentialFailureReason, 'session_revoked');

      // Consumed pending grant cannot be reused.
      const replayPending = await fetch(
        `${remoteServer.origin.localOrigin}/api/auth/browser-session`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: remoteServer.origin.localOrigin,
          },
          body: JSON.stringify({ credential: pendingGrant.credential }),
        },
      );
      assert.equal(replayPending.status, 401);

      // Desktop local login session stays valid throughout.
      const desktopAfter = await (
        await fetch(`${remoteServer.origin.localOrigin}/api/auth/session`, {
          headers: { cookie: desktopCookie },
        })
      ).json();
      assert.equal(desktopAfter.authenticated, true);
      await transport.close();
      transport = undefined;
    } finally {
      await transport?.close?.().catch(() => undefined);
      await remoteServer?.stop?.().catch(() => undefined);
      await localServer?.stop?.().catch(() => undefined);
      await rm(profileDir, { recursive: true, force: true });
    }
  },
);
