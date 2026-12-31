import { bindBusinessHost } from './business-host.mjs';
import { evaluateServiceActivity } from './service-activity.mjs';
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
  mintBearerToken,
  verifyLaunch,
} from './adapter.mjs';
import {
  buildDesktopBootstrapPayload,
  publishNativeRemoteOrigin,
  resolveMobileWebAccess,
} from './mobile-web-access.mjs';

// Stable frontend origin for the embedded client (#1984). Mirrors
// `T3_STABLE_ORIGIN` in apps/desktop/src/main/ipc/t3-stable-origin.ts; kept in
// sync by the desktop-origin spec.
export const T3_STABLE_ORIGIN = 'memoflow-t3://app';

async function canListen(port, listenHost) {
  const listener = createServer();
  try {
    listener.listen(port, listenHost);
    await once(listener, 'listening');
    return true;
  } catch {
    return false;
  } finally {
    await new Promise((resolve) => listener.close(() => resolve()));
  }
}
/** Reuse this Profile's last port so an outside client's MCP URL survives a restart. */
async function selectPort(t3Home, fileName = 'mcp-endpoint.json', listenHost = '127.0.0.1') {
  const file = path.join(t3Home, fileName);
  const saved = await readFile(file, 'utf8')
    .then((text) => JSON.parse(text).port)
    .catch(() => undefined);
  if (
    Number.isInteger(saved) &&
    saved > 0 &&
    saved < 65536 &&
    (await canListen(saved, listenHost))
  ) {
    return saved;
  }
  const listener = createServer();
  listener.listen(0, listenHost);
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  await writeFile(file, JSON.stringify({ version: 1, port }) + '\n', { mode: 0o600 });
  return port;
}

/**
 * Per-stage startup trace (spawn / readiness / descriptor / bearer / ticket /
 * RPC). Only stage names, phase, duration and a safe error summary reach the
 * log; credentials never do. Logged so a startup timeout names the stalled
 * stage. Kept short (one line per transition) so the packaged smoke's stdout
 * budget is unaffected.
 */
function createStageTrace(visit) {
  const startedAt = Date.now();
  const prefix = visit === undefined ? '[t3-stage]' : `[t3-stage] visit=${visit}`;
  return (stage, phase, detail = {}) => {
    const parts = [`stage=${stage}`, `phase=${phase}`, `t=${Date.now() - startedAt}ms`];
    if (typeof detail.elapsedMs === 'number') parts.push(`elapsed=${detail.elapsedMs}ms`);
    if (detail.error)
      parts.push(`error=${JSON.stringify(String(detail.error).replace(/\s+/g, ' '))}`);
    console.error(`${prefix} ${parts.join(' ')}`);
  };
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
  visit,
}) {
  void createUpstreamWebSocket;
  signal.throwIfAborted();
  const startedAt = Date.now();
  const trace = createStageTrace(visit);
  trace('spawn', 'begin');
  const t3Home = path.join(profileDir, 't3code');
  await mkdir(t3Home, { recursive: true, mode: 0o700 });
  if ((await lstat(t3Home)).isSymbolicLink()) throw new Error('Invalid T3 home');
  // C-a-3c-1: use upstream T3's native desktop remote access scheme directly.
  // Default stays on loopback; explicit opt-in binds the built-in full T3
  // Server to 0.0.0.0 while desktop control/login remains on loopback.
  const access = resolveMobileWebAccess({ remoteAccessEnabled });
  const port = await selectPort(t3Home, 'mcp-endpoint.json', access.listenHost);
  const remoteAccess = publishNativeRemoteOrigin({ access, port });
  const httpBaseUrl = remoteAccess.localOrigin;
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
      // Trust the embedded client's stable frontend origin (#1984) so its
      // bearer-authenticated calls and WS tickets are accepted. This is an
      // explicit allow-list entry for MemoFlow's own scheme, not a wildcard.
      T3CODE_DEV_ALLOWED_ORIGINS: T3_STABLE_ORIGIN,
    },
  });
  trace('spawn', 'spawned', { elapsedMs: Date.now() - startedAt });
  const controller = new AbortController();
  const exited = new Promise((resolve) =>
    child.once('close', (code) => {
      controller.abort(new Error('T3 server exited (' + code + ')'));
      resolve();
    }),
  );
  child.once('error', (error) => {
    trace('spawn', 'failed', { error: error.message });
    controller.abort(error);
  });
  const lifetime = AbortSignal.any([signal, controller.signal]);
  const drainBusiness = bindBusinessHost(child, businessTools, lifetime);
  let pairingAdapter;
  let upstreamTransport;
  let stopping;
  const stop = () => (stopping ??= Promise.resolve().then(() => terminate(false)));
  const suspend = () => (stopping ??= Promise.resolve().then(() => terminate(true)));
  async function terminate(preservePairing = false) {
    if (pairingAdapter) {
      if (preservePairing) await pairingAdapter.detach?.().catch(() => undefined);
      else await pairingAdapter.dispose().catch(() => undefined);
      pairingAdapter = undefined;
    }
    if (upstreamTransport) {
      await upstreamTransport.close().catch(() => undefined);
      upstreamTransport = undefined;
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
      JSON.stringify(
        buildDesktopBootstrapPayload({
          access,
          port,
          t3Home,
          shellEnvironmentPrepared,
          desktopBootstrapToken,
          desktopBootstrapSecret,
          desktopReadinessSecret,
        }),
      ) + '\n',
    );
    await verifyLaunch(httpBaseUrl, desktopReadinessSecret, startup, { onStage: trace });
    startup.throwIfAborted();
    if (!testClient) {
      const environmentId = await connect(httpBaseUrl, desktopBootstrapToken, startup, undefined, {
        onStage: trace,
      });
      startup.throwIfAborted();
      upstreamTransport = createLockedUpstreamPairingTransport({
        httpBaseUrl,
        credential: () => bootstrapToken(desktopBootstrapSecret),
        expectedEnvironmentId: environmentId,
      });
      if (pairing) {
        pairingAdapter = createPairingAdapter({
          binding: {
            profileId: pairing.profileId,
            identityId: pairing.identityId,
            environmentId,
          },
          upstream: upstreamTransport,
        });
      }
      const probeActivity = async () => {
        if (lifetime.aborted) throw new Error('T3 server stopped');
        if (!upstreamTransport) throw new Error('T3 activity probe unavailable');
        const before = drainBusiness.activeCount?.() ?? 0;
        const snapshot = await upstreamTransport.inspectServiceActivity({
          signal: AbortSignal.any([lifetime, AbortSignal.timeout(10_000)]),
        });
        const after = drainBusiness.activeCount?.() ?? 0;
        return evaluateServiceActivity(
          { ...snapshot, inFlightBusinessCalls: Math.max(before, after) },
          { remoteAccessEnabled: remoteAccessEnabled === true },
        );
      };
      const pairingConnection = pairingAdapter;
      const closed = new Promise((resolve) => {
        lifetime.addEventListener('abort', () => resolve(stop()), { once: true });
      });
      return {
        httpBaseUrl,
        processId: child.pid,
        // C-a-3c-1: phones connect directly to the built-in full T3 Server; no
        // relay listener is started in native remote access mode.
        relayBaseUrl: undefined,
        remoteBaseUrl: remoteAccess.bindOrigin,
        remoteAccess,
        environmentId,
        signal: lifetime,
        closed,
        close: stop,
        suspend,
        probeActivity,
        ...(pairingConnection ? { pairing: pairingConnection } : {}),
        // Mint a bearer session for the embedded client's stable-origin page
        // (#1984). The credential stays here; only the access token is returned.
        async bearerToken() {
          lifetime.throwIfAborted();
          const credential = await bootstrapToken(desktopBootstrapSecret);
          const session = await mintBearerToken(httpBaseUrl, credential, lifetime);
          return session.access_token;
        },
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
    const closed = connect(httpBaseUrl, desktopBootstrapToken, lifetime, ready.resolve, {
      onStage: trace,
    })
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
      processId: child.pid,
      closed,
      // Mint a bearer session for the embedded client's stable-origin page (#1984).
      async bearerToken() {
        lifetime.throwIfAborted();
        const credential = await bootstrapToken(desktopBootstrapSecret);
        const session = await mintBearerToken(httpBaseUrl, credential, lifetime);
        return session.access_token;
      },
      close: async () => {
        controller.abort();
        await closed;
      },
    };
  } catch (error) {
    trace('startup', 'failed', {
      elapsedMs: Date.now() - startedAt,
      error: error instanceof Error ? error.name + ': ' + error.message : String(error),
    });
    await stop();
    throw error;
  }
}
