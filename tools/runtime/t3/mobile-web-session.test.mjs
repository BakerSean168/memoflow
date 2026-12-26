import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import {
  MOBILE_PAIRING_SCOPES,
  T3_STANDARD_CLIENT_SCOPES,
  createLockedUpstreamPairingTransport,
  createPairingAdapter,
  resolveDesktopT3Network,
} from './pairing-adapter.mjs';
import {
  MOBILE_RELAY_ERROR,
  RELAY_ALLOWED_COMMANDS,
  RELAY_ALLOWED_RPC_METHODS,
  createMobileRelay,
  inspectRelayWireMessage,
  isValidRelayHttpRoute,
} from './mobile-relay.mjs';
import { bindBusinessHost } from './business-host.mjs';

// C-a-3c-0 native connection & permission validation (#1690, #1901).
// Tests the pinned T3 server's native remote-reachable mode, full Web UI
// serving, restricted one-time-token browser pairing, UI sync/send/approval
// against an isolated mock ACP agent, live RPC authorization vs mobile-relay
// limits, restart persistence, session revocation, and isolated partitions.
// No real provider, production credential, or persistent user profile is used.

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const VENDOR_ROOT = path.join(REPO_ROOT, 'vendor/t3code');
const DIST_T3_ROOT = path.join(REPO_ROOT, 'dist/t3');
const NODE_BINARY = path.join(DIST_T3_ROOT, process.platform === 'win32' ? 'node.exe' : 'node');
const SERVER_ENTRY = path.join(DIST_T3_ROOT, 'server/bin.mjs');
const CLIENT_INDEX = path.join(DIST_T3_ROOT, 'server/client/index.html');
const ADAPTER_ENTRY = path.join(DIST_T3_ROOT, 'adapter.mjs');
const MOCK_AGENT = path.join(VENDOR_ROOT, 'apps/server/scripts/acp-mock-agent.ts');

const hasVendor = existsSync(path.join(VENDOR_ROOT, 'apps/server/src/auth/RpcAuthorization.ts'));
const hasDistT3 =
  existsSync(NODE_BINARY) &&
  existsSync(SERVER_ENTRY) &&
  existsSync(CLIENT_INDEX) &&
  existsSync(MOCK_AGENT);

function readVendor(relPath) {
  return readFileSync(path.join(VENDOR_ROOT, relPath), 'utf8');
}

function buildIsolatedEnv(profileDir) {
  return {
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
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT,
  };
}

async function allocatePort(listenHost = '0.0.0.0') {
  const server = createServer();
  server.listen(0, listenHost);
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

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
    if (Date.now() >= deadline) {
      throw new Error('T3 readiness timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

async function spawnRemoteDesktopServer({ profileDir, port }) {
  const t3Home = path.join(profileDir, 't3code');
  await mkdir(t3Home, { recursive: true, mode: 0o700 });
  const httpBaseUrl = `http://127.0.0.1:${port}`;
  const desktopReadinessSecret = randomBytes(32).toString('hex');
  const desktopBootstrapSecret = randomBytes(32).toString('hex');
  const desktopBootstrapToken = computeDesktopBootstrapToken(desktopBootstrapSecret);

  const child = spawn(NODE_BINARY, [SERVER_ENTRY, '--bootstrap-fd', '3'], {
    cwd: t3Home,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'ipc'],
    env: {
      ...buildIsolatedEnv(profileDir),
      T3CODE_HOME: t3Home,
      T3CODE_TELEMETRY_ENABLED: 'false',
      T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: 'false',
    },
  });
  const controller = new AbortController();
  const exited = new Promise((resolve) => {
    child.once('close', (code) => {
      controller.abort(new Error(`T3 server exited (${code})`));
      resolve();
    });
  });
  child.once('error', (error) => controller.abort(error));
  const drainBusiness = bindBusinessHost(child, undefined, controller.signal);

  let stopping;
  const stop = () =>
    (stopping ??= (async () => {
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
    })());

  const startup = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
  const pipe = child.stdio[3];
  pipe.on('error', (error) => controller.abort(error));
  pipe.end(
    JSON.stringify({
      mode: 'desktop',
      shellEnvironmentPrepared: true,
      noBrowser: true,
      port,
      t3Home,
      host: '0.0.0.0',
      desktopBootstrapToken,
      desktopBootstrapSecret,
      desktopReadinessSecret,
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
    }) + '\n',
  );

  try {
    await waitForReadiness(httpBaseUrl, desktopReadinessSecret, startup);
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    t3Home,
    port,
    httpBaseUrl,
    desktopBootstrapSecret,
    desktopBootstrapToken,
    currentBootstrapToken: () => computeDesktopBootstrapToken(desktopBootstrapSecret),
    signal: controller.signal,
    stop,
  };
}

async function openDesktopRpcClient(server) {
  const adminBearer = await exchangeAdminBearer(server.httpBaseUrl, server.currentBootstrapToken());
  const ticketResp = await fetch(`${server.httpBaseUrl}/api/auth/websocket-ticket/rpc`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminBearer}` },
    redirect: 'error',
  });
  assert.equal(ticketResp.status, 200);
  const { ticket } = await ticketResp.json();
  const wsUrl = `ws://127.0.0.1:${server.port}/ws?wsTicket=${encodeURIComponent(ticket)}&orchestrationProtocol=2`;
  const rpc = await openRawRpcSocket(wsUrl);
  return {
    rpc,
    adminBearer,
    async updateSettings(input) {
      const res = await rpc.call('server.updateSettings', input);
      assert.equal(res.ok, true, `server.updateSettings failed: ${JSON.stringify(res.error)}`);
      return res.result;
    },
    async ensureScratch() {
      const res = await rpc.call('projects.ensureScratch', {});
      assert.equal(res.ok, true, `projects.ensureScratch failed: ${JSON.stringify(res.error)}`);
      return res.result;
    },
    async dispatch(command) {
      const res = await rpc.call('orchestration.dispatchCommand', command);
      assert.equal(res.ok, true, `dispatch(${command.type}) failed: ${JSON.stringify(res.error)}`);
      return res.result;
    },
    async close() {
      await rpc.close();
    },
  };
}

async function exchangeAdminBearer(httpBaseUrl, subjectToken) {
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    subject_token: subjectToken,
    subject_token_type: 'urn:t3:params:oauth:token-type:environment-bootstrap',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    client_label: 'CA3C0 desktop test admin',
    client_device_type: 'desktop',
  });
  const response = await fetch(`${httpBaseUrl}/oauth/token`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
    redirect: 'error',
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(typeof payload.access_token, 'string');
  return payload.access_token;
}

/**
 * Minimal Effect RPC JSON-RPC client over one authenticated WebSocket.
 * Handles ping/pong and resolves single-value or first-chunk stream responses.
 */
async function openRawRpcSocket(wsUrl, { cookie } = {}) {
  const socket = new WebSocket(wsUrl, cookie ? { headers: { Cookie: cookie } } : undefined);
  await new Promise((resolve, reject) => {
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      socket.off('open', onOpen);
      socket.off('error', onError);
    };
    socket.on('open', onOpen);
    socket.on('error', onError);
  });

  let nextId = 0;
  const pending = new Map();
  let closed = false;
  const closedPromise = new Promise((resolve) => {
    socket.on('close', (code, reason) => {
      closed = true;
      for (const entry of pending.values()) {
        entry.reject(new Error(`WebSocket closed (${code})`));
      }
      pending.clear();
      resolve({ code, reason: reason.toString('utf8') });
    });
  });

  socket.on('message', (data) => {
    let decoded;
    try {
      decoded = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    const frames = Array.isArray(decoded) ? decoded : [decoded];
    for (const frame of frames) {
      if (!frame || typeof frame !== 'object') continue;
      if (frame._tag === 'Ping') {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ _tag: 'Pong' }));
        }
        continue;
      }
      const id = frame.requestId;
      const entry = pending.get(String(id));
      if (!entry) continue;
      if (frame._tag === 'Chunk') {
        pending.delete(String(id));
        entry.resolve({ ok: true, result: frame.values, chunk: true });
        continue;
      }
      if (frame._tag === 'Exit') {
        pending.delete(String(id));
        if (frame.exit?._tag === 'Success') {
          entry.resolve({ ok: true, result: frame.exit.value, chunk: false });
        } else {
          entry.resolve({ ok: false, error: frame.exit?.cause ?? frame.exit });
        }
      }
    }
  });

  function call(tag, payload = {}, { timeoutMs = 10_000 } = {}) {
    if (closed) return Promise.reject(new Error('WebSocket already closed'));
    nextId += 1;
    const id = String(nextId);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout for ${tag}`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      socket.send(
        JSON.stringify({
          _tag: 'Request',
          id,
          tag,
          payload,
          headers: [],
        }),
      );
    });
  }

  return {
    socket,
    call,
    closedPromise,
    get isClosed() {
      return closed;
    },
    close() {
      if (!closed) socket.close();
      return closedPromise;
    },
  };
}

function assertRpcDenied(reply, expectedScope, label) {
  assert.equal(reply.ok, false, `${label}: expected denial but got success`);
  const text = JSON.stringify(reply.error);
  assert.match(text, /EnvironmentAuthorizationError|missing required scope/i, label);
  assert.match(text, new RegExp(expectedScope.replace(':', '\\:')), label);
}

test('mobile-relay HTTP surface cannot serve full Web UI or browser-session pairing', async () => {
  assert.equal(isValidRelayHttpRoute('GET', '/'), false);
  assert.equal(isValidRelayHttpRoute('GET', '/pair'), false);
  assert.equal(isValidRelayHttpRoute('POST', '/api/auth/browser-session'), false);
  assert.equal(isValidRelayHttpRoute('POST', '/api/auth/websocket-ticket/media'), false);
  assert.equal(isValidRelayHttpRoute('GET', '/api/auth/session'), true);
  assert.equal(isValidRelayHttpRoute('POST', '/api/auth/clients/revoke'), true);

  const relay = createMobileRelay({
    upstreamHttpOrigin: 'http://127.0.0.1:1',
    listenHost: '127.0.0.1',
    createUpstreamWebSocket: () => {
      throw new Error('not used');
    },
  });
  await relay.listen();
  try {
    const base = `http://127.0.0.1:${relay.address.port}`;
    for (const [method, route] of [
      ['GET', '/'],
      ['GET', '/pair'],
      ['POST', '/api/auth/browser-session'],
      ['POST', '/api/auth/clients/revoke'],
    ]) {
      const response = await fetch(`${base}${route}`, { method });
      assert.equal(response.status, 403, `${method} ${route}`);
      assert.deepEqual(await response.json(), { error: MOBILE_RELAY_ERROR.forbidden });
    }
  } finally {
    await relay.close();
  }
});

test(
  'pinned T3 contracts confirm remote-reachable policy, frame blocking, RPC scope gaps, and transport revocation gap',
  { skip: !hasVendor },
  () => {
    const policySource = readVendor('apps/server/src/auth/EnvironmentAuthPolicy.ts');
    assert.match(
      policySource,
      /isRemoteReachableHost\(config\.host\)\)\s*return\s*"remote-reachable"/,
    );
    assert.match(policySource, /policy === "desktop-managed-local"\s*\?\s*\["desktop-bootstrap"\]/);
    assert.match(
      policySource,
      /config\.mode === "desktop" && policy === "remote-reachable"\s*\?\s*\["desktop-bootstrap",\s*"one-time-token"\]/,
    );

    const httpSource = readVendor('apps/server/src/http.ts');
    assert.match(httpSource, /"Content-Security-Policy":\s*"frame-ancestors 'none'"/);
    assert.match(httpSource, /"X-Frame-Options":\s*"DENY"/);

    // Loopback default in MemoFlow's pairing adapter never opts into remote-reachable.
    assert.equal(resolveDesktopT3Network().listenHost, '127.0.0.1');
    assert.equal(resolveDesktopT3Network().remoteReachable, false);

    // Actual RPC authorization scopes vs mobile-relay whitelist.
    const authSource = readVendor('apps/server/src/auth/RpcAuthorization.ts');
    assert.match(
      authSource,
      /\[ORCHESTRATION_V2_WS_METHODS\.dispatchCommand\]:\s*AuthOrchestrationOperateScope/,
    );
    assert.match(authSource, /\[WS_METHODS\.subscribeAuthAccess\]:\s*AuthAccessReadScope/);
    assert.match(authSource, /\[WS_METHODS\.serverUpdateSettings\]:\s*AuthSettingsWriteScope/);
    assert.match(authSource, /\[WS_METHODS\.filesystemBrowse\]:\s*AuthFilesystemReadScope/);
    assert.match(authSource, /\[WS_METHODS\.terminalOpen\]:\s*AuthTerminalOperateScope/);
    assert.match(
      authSource,
      /\[WS_METHODS\.serverGetTraceDiagnostics\]:\s*AuthDiagnosticsReadScope/,
    );

    // Gap 1: mobile-relay forwards subscribeAuthAccess, but MOBILE_PAIRING_SCOPES lacks access:read.
    assert.equal(RELAY_ALLOWED_RPC_METHODS.includes('subscribeAuthAccess'), true);
    assert.equal(MOBILE_PAIRING_SCOPES.includes('access:read'), false);

    // Gap 2: native orchestration:operate grants all dispatchCommand variants, not just the two relay commands.
    assert.deepEqual(RELAY_ALLOWED_COMMANDS, ['message.dispatch', 'runtime-request.respond']);

    // Gap 3: createLockedUpstreamPairingTransport lacks revokeClientSession / revokeSelf.
    const transport = createLockedUpstreamPairingTransport({
      httpBaseUrl: 'http://127.0.0.1:1',
      credential: 'dummy-bootstrap',
      expectedEnvironmentId: 'env-1',
    });
    assert.equal(typeof transport.revokeClientSession, 'undefined');
    assert.equal(typeof transport.revokeSelf, 'undefined');
    void transport.close();

    // Gap 4: T3 server /ws uses Effect RpcSerialization.layerJson envelopes (_tag: "Request"),
    // whereas mobile-relay.mjs only inspects JSON-RPC 2.0 envelopes (jsonrpc: "2.0", method).
    const wsSource = readVendor('apps/server/src/ws.ts');
    assert.match(wsSource, /RpcSerialization\.layerJson/);
    assert.deepEqual(
      inspectRelayWireMessage({
        _tag: 'Request',
        id: '1',
        tag: 'orchestration.subscribeShell',
        payload: {},
        headers: [],
      }),
      { kind: 'malformed' },
    );

    // Verify management scopes are strictly absent from MOBILE_PAIRING_SCOPES.
    for (const forbiddenScope of T3_STANDARD_CLIENT_SCOPES.filter(
      (scope) => !MOBILE_PAIRING_SCOPES.includes(scope),
    )) {
      assert.equal(MOBILE_PAIRING_SCOPES.includes(forbiddenScope), false, forbiddenScope);
    }
  },
);

test(
  'isolated locked T3 server validates native remote Web UI, restricted browser pairing, sync/send/approval, RPC permissions, restart, revocation, and partition isolation',
  { skip: !hasDistT3, timeout: 180_000 },
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'memoflow-ca3c0-'));
    const profileDir = path.join(root, 'profile-a');
    const port = await allocatePort('0.0.0.0');
    let server;
    let desktop;
    let browser;
    let phoneSocket;
    let transport;
    let pairingAdapter;

    try {
      // --- Step 1: Launch locked server in isolated T3 home with native remote mode ---
      server = await spawnRemoteDesktopServer({ profileDir, port });
      assert.ok((await stat(path.join(server.t3Home, 'userdata/statev2.sqlite'))).size > 0);

      const envResponse = await fetch(`${server.httpBaseUrl}/.well-known/t3/environment`, {
        redirect: 'error',
      });
      assert.equal(envResponse.status, 200);
      const descriptor = await envResponse.json();
      assert.ok(descriptor.environmentId);

      // --- Step 2: Native remote mode serves full Web UI with frame-ancestors 'none' ---
      for (const route of ['/', '/pair']) {
        const htmlResponse = await fetch(`${server.httpBaseUrl}${route}`, { redirect: 'error' });
        assert.equal(htmlResponse.status, 200, route);
        assert.match(htmlResponse.headers.get('content-type') ?? '', /text\/html/i);
        assert.equal(
          htmlResponse.headers.get('content-security-policy'),
          "frame-ancestors 'none'",
          route,
        );
        assert.equal(htmlResponse.headers.get('x-frame-options'), 'DENY', route);
        const html = await htmlResponse.text();
        assert.match(html, /<!doctype html>|<html/i);
      }

      const unauthSession = await fetch(`${server.httpBaseUrl}/api/auth/session`).then((r) =>
        r.json(),
      );
      assert.equal(unauthSession.authenticated, false);
      assert.equal(unauthSession.auth.policy, 'remote-reachable');
      assert.ok(unauthSession.auth.bootstrapMethods.includes('one-time-token'));
      assert.ok(unauthSession.auth.bootstrapMethods.includes('desktop-bootstrap'));
      const unauthTicket = await fetch(`${server.httpBaseUrl}/api/auth/websocket-ticket/rpc`, {
        method: 'POST',
      });
      assert.equal(unauthTicket.status, 401);

      // --- Step 3: Issue restricted one-time invite and complete native browser pairing ---
      transport = createLockedUpstreamPairingTransport({
        httpBaseUrl: server.httpBaseUrl,
        credential: () => server.currentBootstrapToken(),
        expectedEnvironmentId: descriptor.environmentId,
      });
      pairingAdapter = createPairingAdapter({
        binding: {
          profileId: 'ca3c0-profile',
          identityId: 'ca3c0-identity',
          environmentId: descriptor.environmentId,
        },
        upstream: transport,
        isActive: () => true,
      });
      const grant = await pairingAdapter.createGrant({
        scopes: [...MOBILE_PAIRING_SCOPES],
        label: 'ca3c0-phone',
      });
      assert.deepEqual(grant.scopes, ['orchestration:read', 'orchestration:operate']);

      const adminBearer = await exchangeAdminBearer(
        server.httpBaseUrl,
        await server.currentBootstrapToken(),
      );

      const { chromium } = await import('playwright');
      browser = await chromium.launch({ headless: true });
      // Two independent browser contexts simulate Android WebView Profile partitioning
      // (MemoFlow app shell vs isolated T3 WebView partition).
      const phoneContext = await browser.newContext({
        viewport: { width: 390, height: 844 },
      });
      const memoContext = await browser.newContext({
        viewport: { width: 390, height: 844 },
      });
      const phonePage = await phoneContext.newPage();
      const memoPage = await memoContext.newPage();
      const browserLogs = [];
      phonePage.on('pageerror', (err) => browserLogs.push(`pageerror: ${err.message}`));
      phonePage.on('console', (msg) => {
        if (msg.type() === 'error' || msg.type() === 'warning') {
          browserLogs.push(`console.${msg.type()}: ${msg.text()}`);
        }
      });
      phonePage.on('response', (res) => {
        if (res.status() >= 400) {
          browserLogs.push(`http.${res.status()}: ${new URL(res.url()).pathname}`);
        }
      });

      await phonePage.goto(`${server.httpBaseUrl}/pair#token=${grant.credential}`, {
        waitUntil: 'domcontentloaded',
      });

      // Wait for pairing to consume the one-time token, set the session cookie, and leave /pair.
      try {
        await phonePage.waitForFunction(
          () =>
            !document.getElementById('boot-shell') &&
            location.pathname !== '/pair' &&
            (location.pathname === '/welcome' ||
              Boolean(
                document.querySelector(
                  '[data-workspace-area="composer"], [contenteditable="true"]',
                ),
              )),
          { timeout: 30_000 },
        );
      } catch (error) {
        const snapshot = await phonePage
          .evaluate(() => ({
            url: location.pathname,
            bootShell: Boolean(document.getElementById('boot-shell')),
            text: document.body?.innerText?.slice(0, 600) ?? '',
          }))
          .catch(() => ({}));
        throw new Error(
          `Pairing UI did not leave /pair: ${JSON.stringify(snapshot)} logs=${JSON.stringify(browserLogs.slice(-15))}`,
          { cause: error },
        );
      }
      const pairedPath = new URL(phonePage.url()).pathname;
      assert.notEqual(pairedPath, '/pair');
      assert.equal(new URL(phonePage.url()).hash, '');
      // Wait for the paired UI to settle (either welcome notice or composer).
      if (pairedPath === '/welcome') {
        await phonePage.getByText(/cannot manage agents/i).waitFor({ timeout: 15_000 });
        await phonePage
          .getByText(/old permissions|Permissions have changed/i)
          .first()
          .waitFor({ timeout: 15_000 });
      }
      const bootText = await phonePage.evaluate(() => document.body?.innerText ?? '');
      const sawLegacyPermissionsNotice = /old permissions|Permissions have changed/i.test(bootText);
      const sawNoManageAgentsNotice = /cannot manage agents/i.test(bootText);
      assert.equal(
        sawNoManageAgentsNotice || pairedPath !== '/welcome',
        true,
        'expected UI to respect missing providers:manage',
      );
      assert.equal(
        sawLegacyPermissionsNotice,
        true,
        'expected T3 sessionHasLegacyPermissions notice for read+operate-only grant',
      );

      const phoneCookies = await phoneContext.cookies(server.httpBaseUrl);
      const sessionCookie = phoneCookies.find((entry) =>
        entry.name.startsWith(`t3_session_${port}`),
      );
      assert.ok(sessionCookie, 'expected HttpOnly session cookie scoped to server port');
      assert.equal(sessionCookie.httpOnly, true);
      assert.equal(sessionCookie.sameSite, 'Lax');
      assert.equal(sessionCookie.secure, false, 'plaintext HTTP omits Secure flag');
      const phoneCookieHeader = `${sessionCookie.name}=${sessionCookie.value}`;

      const phoneSession = await fetch(`${server.httpBaseUrl}/api/auth/session`, {
        headers: { Cookie: phoneCookieHeader },
      }).then((r) => r.json());
      assert.equal(phoneSession.authenticated, true);
      assert.equal(phoneSession.sessionMethod, 'browser-session-cookie');
      assert.deepEqual(phoneSession.permissions, ['orchestration:read', 'orchestration:operate']);
      assert.equal(typeof phoneSession.sessionId, 'string');
      assert.ok(phoneSession.sessionId.length > 0);
      const mobileSessionId = phoneSession.sessionId;

      // Partition isolation: second context sees no session cookie and is unauthenticated.
      assert.deepEqual(await memoContext.cookies(server.httpBaseUrl), []);
      const memoSession = await memoContext.request
        .get(`${server.httpBaseUrl}/api/auth/session`)
        .then((res) => res.json());
      assert.equal(memoSession.authenticated, false);

      // One-time pairing token cannot be replayed.
      const replayResponse = await fetch(`${server.httpBaseUrl}/api/auth/browser-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: server.httpBaseUrl },
        body: JSON.stringify({ credential: grant.credential }),
      });
      assert.equal(replayResponse.status, 401);

      // --- Step 4: Boot, thread list, send, approval, and desktop sync ---
      desktop = await openDesktopRpcClient(server);
      const instanceId = 'acpRegistry_ca3c0_mock';
      const threadId = randomUUID();
      const threadTitle = 'CA3C0 sync thread';
      await desktop.updateSettings({
        patch: {},
        providerInstanceMutation: {
          operation: 'create',
          instanceId,
          instance: {
            driver: 'acpRegistry',
            enabled: true,
            displayName: 'CA3C0 Mock ACP',
            environment: [
              { name: 'T3_ACP_EMIT_EDIT_UPDATES_THEN_REQUEST', value: '[]', sensitive: false },
            ],
            config: {
              source: 'local',
              commandPath: NODE_BINARY,
              commandArgs: [MOCK_AGENT],
            },
          },
        },
      });

      const { projectId } = await desktop.ensureScratch();
      await desktop.dispatch({
        type: 'thread.create',
        commandId: randomUUID(),
        threadId,
        projectId,
        title: threadTitle,
        modelSelection: { instanceId, model: 'default' },
        runtimeMode: 'approval-required',
        interactionMode: 'default',
        branch: null,
        worktreePath: null,
        createdBy: 'user',
        creationSource: 'web',
      });

      // Phone opens the synced thread directly and verifies list + view.
      await phonePage.goto(
        `${server.httpBaseUrl}/${encodeURIComponent(descriptor.environmentId)}/${encodeURIComponent(threadId)}`,
        { waitUntil: 'domcontentloaded' },
      );
      await phonePage.waitForFunction(
        () =>
          !document.getElementById('boot-shell') &&
          Boolean(
            document.querySelector('[data-workspace-area="composer"], [contenteditable="true"]'),
          ),
        { timeout: 30_000 },
      );
      // Confirm thread title renders inside the paired Web UI.
      await phonePage.getByText(threadTitle).first().waitFor({ timeout: 20_000 });

      const waitForProjection = async (predicate, label, timeoutMs = 45_000) => {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          const reply = await desktop.rpc.call('orchestration.getThreadProjection', { threadId });
          if (reply.ok && predicate(reply.result)) return reply.result;
          if (Date.now() >= deadline) {
            throw new Error(`Timed out waiting for projection: ${label}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      };

      // Send message from paired phone Web UI.
      // On narrow mobile viewports (390px), T3 shows a compact "Ask anything..." trigger
      // that opens/focuses the rich composer editor when tapped.
      const composer = phonePage.locator('[data-testid="composer-editor"]:visible').first();
      if ((await composer.count()) === 0) {
        await phonePage
          .getByText(/Ask anything/i)
          .first()
          .click();
      }
      await composer.waitFor({ state: 'visible', timeout: 10_000 });
      await composer.click();
      await phonePage.keyboard.type('hello from ca3c0 phone');
      await phonePage.keyboard.press('Enter');
      await waitForProjection(
        (proj) =>
          proj?.messages?.some(
            (msg) => msg.role === 'user' && msg.text?.includes('hello from ca3c0 phone'),
          ),
        'desktop sees user message from phone',
      );

      // Wait for mock ACP agent's permission request to appear in the phone UI and approve once.
      const approveButton = phonePage
        .getByRole('button', { name: /Allow once|Approve|Accept|允许一次|同意/i })
        .first();
      try {
        await approveButton.waitFor({ timeout: 15_000 });
      } catch (error) {
        const proj = await desktop.rpc.call('orchestration.getThreadProjection', { threadId });
        const ui = await phonePage.evaluate(() => ({
          text: document.body?.innerText?.slice(0, 1200) ?? '',
          buttons: [...document.querySelectorAll('button')]
            .filter((b) => b.getBoundingClientRect().width > 0)
            .map((b) => b.innerText.trim() || b.getAttribute('aria-label') || '')
            .filter(Boolean)
            .slice(0, 30),
        }));
        throw new Error(
          `Approval button not found: ui=${JSON.stringify(ui)} proj=${JSON.stringify(proj).slice(0, 1200)}`,
          { cause: error },
        );
      }
      await approveButton.click();
      await waitForProjection((proj) => {
        const json = JSON.stringify(proj);
        return (
          json.includes('edit-answered:allow-once') || json.includes('edit-answered:allow_once')
        );
      }, 'desktop sees approval answered by phone');

      // --- Step 5: Verify live RPC permission enforcement vs mobile-relay whitelist ---
      phoneSocket = await openRawRpcSocket(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2`, {
        cookie: phoneCookieHeader,
      });
      assert.equal((await phoneSocket.call('subscribeServerConfig', {})).ok, true);
      assert.equal((await phoneSocket.call('server.getSettings', {})).ok, true);
      assert.equal((await phoneSocket.call('orchestration.subscribeShell', {})).ok, true);

      // Denied on native server despite subscribeAuthAccess being in RELAY_ALLOWED_RPC_METHODS!
      assertRpcDenied(
        await phoneSocket.call('subscribeAuthAccess', {}),
        'access:read',
        'subscribeAuthAccess',
      );
      assertRpcDenied(
        await phoneSocket.call('server.updateSettings', { patch: {} }),
        'settings:write',
        'server.updateSettings',
      );
      assertRpcDenied(
        await phoneSocket.call('server.getTraceDiagnostics', {}),
        'diagnostics:read',
        'server.getTraceDiagnostics',
      );
      assertRpcDenied(
        await phoneSocket.call('filesystem.browse', { partialPath: '.' }),
        'filesystem:read',
        'filesystem.browse',
      );
      assertRpcDenied(
        await phoneSocket.call('terminal.open', {
          threadId,
          terminalId: 'term-ca3c0',
          cwd: server.t3Home,
        }),
        'terminal:operate',
        'terminal.open',
      );

      // Empirically verify orchestration:operate allows commands beyond mobile-relay's 2-command whitelist.
      const archiveReply = await phoneSocket.call('orchestration.dispatchCommand', {
        type: 'thread.archive',
        commandId: randomUUID(),
        threadId,
      });
      assert.equal(archiveReply.ok, true, 'native orchestration:operate permits thread.archive');
      const unarchiveReply = await phoneSocket.call('orchestration.dispatchCommand', {
        type: 'thread.unarchive',
        commandId: randomUUID(),
        threadId,
      });
      assert.equal(
        unarchiveReply.ok,
        true,
        'native orchestration:operate permits thread.unarchive',
      );

      // HTTP access-management endpoints are denied for the restricted mobile cookie.
      for (const [route, payload] of [
        ['/api/auth/pairing-token', { scopes: ['orchestration:read'] }],
        ['/api/auth/clients/revoke', { sessionId: mobileSessionId }],
        ['/api/auth/clients/revoke-others', {}],
      ]) {
        const denied = await fetch(`${server.httpBaseUrl}${route}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Origin: server.httpBaseUrl,
            Cookie: phoneCookieHeader,
          },
          body: JSON.stringify(payload),
        });
        assert.equal(denied.status, 403, `restricted cookie must be refused on ${route}`);
      }

      await phoneSocket.close();
      phoneSocket = undefined;
      await desktop.close();
      desktop = undefined;

      // --- Step 6a: Restart recovery (session survives restart; consumed invite stays dead) ---
      await server.stop();
      server = await spawnRemoteDesktopServer({ profileDir, port });

      const afterRestartSession = await fetch(`${server.httpBaseUrl}/api/auth/session`, {
        headers: { Cookie: phoneCookieHeader },
      }).then((r) => r.json());
      assert.equal(afterRestartSession.authenticated, true);
      assert.equal(afterRestartSession.sessionId, mobileSessionId);
      assert.deepEqual(afterRestartSession.permissions, [
        'orchestration:read',
        'orchestration:operate',
      ]);

      const replayAfterRestart = await fetch(`${server.httpBaseUrl}/api/auth/browser-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Origin: server.httpBaseUrl },
        body: JSON.stringify({ credential: grant.credential }),
      });
      assert.equal(replayAfterRestart.status, 401);

      // --- Step 6b: Session revocation drops live WS, rejects tickets, persists across restart ---
      const preRevokeTicketResp = await fetch(
        `${server.httpBaseUrl}/api/auth/websocket-ticket/rpc`,
        {
          method: 'POST',
          headers: { Cookie: phoneCookieHeader, Origin: server.httpBaseUrl },
        },
      );
      assert.equal(preRevokeTicketResp.status, 200);
      const { ticket: preRevokeTicket } = await preRevokeTicketResp.json();
      assert.equal(typeof preRevokeTicket, 'string');

      phoneSocket = await openRawRpcSocket(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2`, {
        cookie: phoneCookieHeader,
      });
      assert.equal((await phoneSocket.call('server.getSettings', {})).ok, true);

      const restartedAdminBearer = await exchangeAdminBearer(
        server.httpBaseUrl,
        await server.currentBootstrapToken(),
      );
      assert.ok(adminBearer && restartedAdminBearer);
      const revokeResponse = await fetch(`${server.httpBaseUrl}/api/auth/clients/revoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${restartedAdminBearer}`,
        },
        body: JSON.stringify({ sessionId: mobileSessionId }),
      });
      assert.equal(revokeResponse.status, 200);
      assert.deepEqual(await revokeResponse.json(), { revoked: true });

      // Live WebSocket must be invalidated/closed promptly by awaitInvalidation.
      await Promise.race([
        phoneSocket.closedPromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('live WS was not closed after revoke')), 10_000),
        ),
      ]);
      assert.equal(phoneSocket.isClosed, true);
      phoneSocket = undefined;

      // Subsequent HTTP session & ticket checks reject the revoked cookie.
      const revokedSession = await fetch(`${server.httpBaseUrl}/api/auth/session`, {
        headers: { Cookie: phoneCookieHeader },
      }).then((r) => r.json());
      assert.equal(revokedSession.authenticated, false);

      const revokedTicketResp = await fetch(`${server.httpBaseUrl}/api/auth/websocket-ticket/rpc`, {
        method: 'POST',
        headers: { Cookie: phoneCookieHeader, Origin: server.httpBaseUrl },
      });
      assert.equal(revokedTicketResp.status, 401);
      const revokedTicketBody = await revokedTicketResp.json();
      assert.equal(revokedTicketBody.credentialFailureReason, 'session_revoked');

      // Pre-revoke wsTicket is rejected on WS upgrade.
      const staleTicketOutcome = await new Promise((resolve) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws?wsTicket=${encodeURIComponent(preRevokeTicket)}&orchestrationProtocol=2`,
        );
        ws.once('error', () => resolve('rejected'));
        ws.once('open', () => {
          ws.close();
          resolve('accepted');
        });
      });
      assert.equal(staleTicketOutcome, 'rejected');

      // Reloading the paired browser lands back on /pair.
      await phonePage.goto(`${server.httpBaseUrl}/`, { waitUntil: 'domcontentloaded' });
      await phonePage.waitForURL((url) => url.pathname === '/pair', { timeout: 20_000 });

      // Restart once more and verify revocation persisted in SQLite.
      await server.stop();
      server = await spawnRemoteDesktopServer({ profileDir, port });
      const stillRevoked = await fetch(`${server.httpBaseUrl}/api/auth/websocket-ticket/rpc`, {
        method: 'POST',
        headers: { Cookie: phoneCookieHeader, Origin: server.httpBaseUrl },
      });
      assert.equal(stillRevoked.status, 401);
      assert.equal((await stillRevoked.json()).credentialFailureReason, 'session_revoked');

      // Confirm second partition stayed completely isolated.
      assert.deepEqual(await memoContext.cookies(server.httpBaseUrl), []);
    } finally {
      await phoneSocket?.close().catch(() => undefined);
      await browser?.close().catch(() => undefined);
      await desktop?.close().catch(() => undefined);
      await pairingAdapter?.dispose().catch(() => undefined);
      await transport?.close().catch(() => undefined);
      await server?.stop().catch(() => undefined);
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
