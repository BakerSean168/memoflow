import { bindBusinessHost } from './business-host.mjs';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';

import {
  bootstrapToken,
  connect,
  createLockedUpstreamPairingTransport,
  createPairingAdapter,
  resolveDesktopT3Network,
  verifyLaunch,
} from './adapter.mjs';
import { createMobileRelay } from './mobile-relay.mjs';

/** Upstream WS client for the relay; the host Node exposes the global WebSocket. */
function upstreamWebSocketConstructor() {
  if (typeof globalThis.WebSocket !== 'function') {
    throw new Error('WebSocket is unavailable for the mobile relay');
  }
  return (url, options) => {
    // Node's global WebSocket cannot set custom headers; the relay forwards
    // the browser-style upgrade query (wsTicket, orchestrationProtocol,
    // clientCapabilities) untouched, which is all upstream needs.
    void options;
    return new globalThis.WebSocket(url);
  };
}

const host = '127.0.0.1';
async function canListen(port) {
  const listener = createServer();
  try {
    listener.listen(port, host);
    await once(listener, 'listening');
    return true;
  } catch {
    return false;
  } finally {
    await new Promise((resolve) => listener.close(() => resolve()));
  }
}
/** Reuse this Profile's last port so an outside client's MCP URL survives a restart. */
async function selectPort(t3Home, fileName = 'mcp-endpoint.json') {
  const file = path.join(t3Home, fileName);
  const saved = await readFile(file, 'utf8')
    .then((text) => JSON.parse(text).port)
    .catch(() => undefined);
  if (Number.isInteger(saved) && saved > 0 && saved < 65536 && (await canListen(saved))) {
    return saved;
  }
  const listener = createServer();
  listener.listen(0, host);
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  await writeFile(file, JSON.stringify({ version: 1, port }) + '\n', { mode: 0o600 });
  return port;
}

export async function openProfile({
  profileDir,
  executable,
  entry,
  env,
  signal,
  shellEnvironmentPrepared = false,
  testClient = false,
  remoteAccessEnabled = false,
  pairing,
  businessTools,
  createUpstreamWebSocket,
}) {
  signal.throwIfAborted();
  const t3Home = path.join(profileDir, 't3code');
  await mkdir(t3Home, { recursive: true, mode: 0o700 });
  if ((await lstat(t3Home)).isSymbolicLink()) throw new Error('Invalid T3 home');
  const port = await selectPort(t3Home);
  // C-a-3a: the upstream T3 process always stays on loopback. Remote pairing
  // is served only through the MemoFlow mobile relay, which whitelists the
  // fixed pairing routes and the two write commands.
  const network = resolveDesktopT3Network({ remoteAccessEnabled: false });
  const httpBaseUrl = 'http://' + network.baseUrlHost + ':' + port;
  const relayPort = remoteAccessEnabled ? await selectPort(t3Home, 'mobile-relay-port.json') : port;
  let mobileRelay;
  const desktopReadinessSecret = randomBytes(32).toString('hex');
  const desktopBootstrapSecret = randomBytes(32).toString('hex');
  const desktopBootstrapToken = await bootstrapToken(desktopBootstrapSecret);
  const childEnv = Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !/^(T3CODE_|OTEL_|ELECTRON_|NODE_OPTIONS$|VITE_|MEMOFLOW_)/i.test(key),
    ),
  );
  signal.throwIfAborted();
  const child = spawn(executable, [entry, '--bootstrap-fd', '3'], {
    cwd: t3Home,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'ipc'],
    env: {
      ...childEnv,
      T3CODE_HOME: t3Home,
      T3CODE_TELEMETRY_ENABLED: 'false',
      T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: 'false',
    },
  });
  const controller = new AbortController();
  const exited = new Promise((resolve) =>
    child.once('close', (code) => {
      controller.abort(new Error('T3 server exited (' + code + ')'));
      resolve();
    }),
  );
  child.once('error', (error) => controller.abort(error));
  const lifetime = AbortSignal.any([signal, controller.signal]);
  const drainBusiness = bindBusinessHost(child, businessTools, lifetime);
  let pairingAdapter;
  let stopping;
  const stop = () => (stopping ??= Promise.resolve().then(terminate));
  async function terminate() {
    if (mobileRelay) {
      await mobileRelay.close().catch(() => undefined);
      mobileRelay = undefined;
    }
    if (pairingAdapter) {
      await pairingAdapter.dispose().catch(() => undefined);
      pairingAdapter = undefined;
    }
    controller.abort();
    if (child.pid && child.exitCode === null && !child.signalCode) {
      if (process.platform === 'win32') {
        // Terminate the tree before the parent exits, while Windows can still identify it.
        const taskkill = path.join(process.env.SystemRoot, 'System32', 'taskkill.exe');
        await promisify(execFile)(taskkill, ['/pid', String(child.pid), '/t', '/f'], {
          windowsHide: true,
          timeout: 5000,
        }).catch(() => child.kill());
      } else {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
      }
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    try {
      await exited;
      await drainBusiness();
    } finally {
      clearTimeout(timer);
    }
  }
  const startup = AbortSignal.any([lifetime, AbortSignal.timeout(60000)]);
  try {
    const pipe = child.stdio[3];
    pipe.on('error', (error) => controller.abort(error));
    pipe.end(
      JSON.stringify({
        mode: 'desktop',
        shellEnvironmentPrepared,
        noBrowser: true,
        port,
        t3Home,
        host: network.listenHost,
        desktopBootstrapToken,
        desktopBootstrapSecret,
        desktopReadinessSecret,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      }) + '\n',
    );
    await verifyLaunch(httpBaseUrl, desktopReadinessSecret, startup);
    startup.throwIfAborted();
    if (!testClient) {
      const environmentId = await connect(httpBaseUrl, desktopBootstrapToken, startup);
      startup.throwIfAborted();
      if (pairing) {
        pairingAdapter = createPairingAdapter({
          binding: {
            profileId: pairing.profileId,
            identityId: pairing.identityId,
            environmentId,
          },
          upstream: createLockedUpstreamPairingTransport({
            httpBaseUrl,
            credential: desktopBootstrapToken,
            expectedEnvironmentId: environmentId,
          }),
        });
      }
      const pairingConnection = pairingAdapter;
      if (remoteAccessEnabled && pairing) {
        // C-a-3a: only after the environmentId pairing binding succeeded, the
        // LAN relay starts with the same whitelist and pairing origin. The
        // upstream T3 process itself stays on loopback.
        mobileRelay = createMobileRelay({
          upstreamHttpOrigin: httpBaseUrl,
          listenHost: '0.0.0.0',
          listenPort: relayPort,
          createUpstreamWebSocket: createUpstreamWebSocket ?? upstreamWebSocketConstructor(),
        });
        await mobileRelay.listen();
        startup.throwIfAborted();
      }
      const closed = new Promise((resolve) => {
        lifetime.addEventListener('abort', () => resolve(stop()), { once: true });
      });
      return {
        httpBaseUrl,
        // C-a-3a: when remote pairing is enabled, phones use the LAN relay
        // (upstream stays on loopback). The caller composes LAN URLs from
        // this port, so the relay port is the one published.
        relayBaseUrl: mobileRelay ? 'http://0.0.0.0:' + relayPort : undefined,
        environmentId,
        signal: lifetime,
        closed,
        close: stop,
        ...(pairingConnection ? { pairing: pairingConnection } : {}),
        async authenticate(browserSession) {
          lifetime.throwIfAborted();
          const credential = await bootstrapToken(desktopBootstrapSecret);
          const response = await browserSession.fetch(httpBaseUrl + '/api/auth/browser-session', {
            method: 'POST',
            redirect: 'error',
            credentials: 'include',
            signal: lifetime,
            headers: { 'Content-Type': 'application/json', Origin: httpBaseUrl },
            body: JSON.stringify({ credential }),
          });
          if (!response.ok || !(await response.json()).authenticated)
            throw new Error('T3 session unavailable');
        },
      };
    }
    const ready = Promise.withResolvers();
    const closed = connect(httpBaseUrl, desktopBootstrapToken, lifetime, ready.resolve)
      .catch((error) => {
        ready.reject(error);
      })
      .finally(stop);
    const connection = await Promise.race([
      ready.promise,
      new Promise((_, reject) =>
        startup.addEventListener('abort', () => reject(startup.reason), { once: true }),
      ),
    ]);
    return {
      ...connection,
      httpBaseUrl,
      closed,
      close: async () => {
        controller.abort();
        await closed;
      },
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
