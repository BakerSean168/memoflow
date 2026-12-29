// MemoFlow adapter: conservative activity snapshot for the built-in T3 service.
//
// The vendored T3 server stays unchanged. This module only uses its existing
// RPC surface to answer one question before an idle sleep: is this Profile's
// service definitely unused? Any unknown or incomplete answer keeps it running.

const ACTIVE_RUN_STATUSES = new Set(['queued', 'preparing', 'starting', 'running', 'waiting']);
const MCP_CLIENT_SUBJECT = 'mcp-client';

function isExpired(value, nowMs) {
  if (typeof value !== 'string') return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp <= nowMs;
}

/**
 * Pure evaluator for a service activity snapshot. `safe` is true only when
 * every checked surface is present and idle. Unsafe or missing data never
 * authorizes stopping the service.
 */
export function evaluateServiceActivity(snapshot, context = {}) {
  const reasons = new Set();
  const nowMs = typeof context.now === 'number' ? context.now : Date.now();
  const remoteAccessEnabled = context.remoteAccessEnabled === true;
  if (remoteAccessEnabled) reasons.add('remote-access');

  const auth = snapshot && typeof snapshot === 'object' ? snapshot.auth : undefined;
  const clientSessions = Array.isArray(auth?.clientSessions) ? auth.clientSessions : undefined;
  const pairingLinks = Array.isArray(auth?.pairingLinks) ? auth.pairingLinks : undefined;
  if (!clientSessions || !pairingLinks) {
    reasons.add('auth-snapshot-unavailable');
  } else {
    const connected = clientSessions.filter(
      (session) =>
        session &&
        typeof session === 'object' &&
        session.connected === true &&
        session.current !== true,
    );
    if (connected.length > 0) reasons.add('connected-client');
    const mcpSessions = clientSessions.filter(
      (session) =>
        session &&
        typeof session === 'object' &&
        session.current !== true &&
        session.subject === MCP_CLIENT_SUBJECT &&
        session.method === 'bearer-access-token' &&
        !isExpired(session.expiresAt, nowMs),
    );
    if (mcpSessions.length > 0) reasons.add('mcp-client-session');
    const activeLinks = pairingLinks.filter(
      (link) =>
        link && typeof link === 'object' && !isExpired(link.expiresAt, nowMs),
    );
    if (activeLinks.length > 0) reasons.add('pairing-link');
    if (activeLinks.some((link) => link.connectDeviceRequest)) reasons.add('pairing-approval');
    if (
      Array.isArray(auth.connectDevices) &&
      auth.connectDevices.some((device) => device && typeof device === 'object')
    ) {
      reasons.add('connect-device');
    }
  }

  const terminals = Array.isArray(snapshot?.terminals) ? snapshot.terminals : undefined;
  if (!terminals) {
    reasons.add('terminal-snapshot-unavailable');
  } else if (
    terminals.some(
      (terminal) =>
        terminal &&
        typeof terminal === 'object' &&
        (terminal.status !== 'exited' || terminal.hasRunningSubprocess === true),
    )
  ) {
    reasons.add('terminal-active');
  }

  const threads = Array.isArray(snapshot?.threads) ? snapshot.threads : undefined;
  if (!threads) {
    reasons.add('shell-snapshot-unavailable');
  } else {
    for (const thread of threads) {
      if (!thread || typeof thread !== 'object' || thread.deletedAt) continue;
      if (
        thread.activeRunId ||
        ACTIVE_RUN_STATUSES.has(thread.activityRunStatus) ||
        ACTIVE_RUN_STATUSES.has(thread.status)
      ) {
        reasons.add('active-run');
      }
      if (thread.pendingRuntimeRequest) reasons.add('pending-approval');
      if (Array.isArray(thread.pendingBackgroundTasks) && thread.pendingBackgroundTasks.length > 0) {
        reasons.add('background-task');
      }
      if (Number.isFinite(thread.runningSubagentCount) && thread.runningSubagentCount > 0) {
        reasons.add('running-subagent');
      }
      if (thread.blockedOnThreadWait === true) reasons.add('blocked-thread');
      if (thread.handoffBlocked === true) reasons.add('handoff-blocked');
      if (thread.titleRegeneration) reasons.add('background-write');
      if (
        Array.isArray(thread.pullRequests) &&
        thread.pullRequests.some(
          (link) =>
            link &&
            typeof link === 'object' &&
            link.watch &&
            link.source !== 'stack-dismissed',
        )
      ) {
        reasons.add('pull-request-watch');
      }
    }
  }

  const inFlightBusinessCalls =
    typeof snapshot?.inFlightBusinessCalls === 'number' &&
    Number.isFinite(snapshot.inFlightBusinessCalls)
      ? Math.max(0, snapshot.inFlightBusinessCalls)
      : 0;
  if (!snapshot || typeof snapshot.inFlightBusinessCalls !== 'number') {
    reasons.add('business-snapshot-unavailable');
  } else if (inFlightBusinessCalls > 0) {
    reasons.add('mcp-request');
  }

  const sortedReasons = [...reasons].sort();
  const activeThreads = Array.isArray(threads)
    ? threads.filter(
        (thread) =>
          thread &&
          !thread.deletedAt &&
          (thread.activeRunId ||
            ACTIVE_RUN_STATUSES.has(thread.activityRunStatus) ||
            ACTIVE_RUN_STATUSES.has(thread.status) ||
            thread.pendingRuntimeRequest ||
            (Array.isArray(thread.pendingBackgroundTasks) &&
              thread.pendingBackgroundTasks.length > 0)),
      ).length
    : 0;
  return {
    safe: sortedReasons.length === 0,
    reasons: sortedReasons,
    details: {
      remoteAccessEnabled,
      connectedClients: Array.isArray(clientSessions)
        ? clientSessions.filter(
            (session) => session?.connected === true && session?.current !== true,
          ).length
        : 0,
      pairingLinks: Array.isArray(pairingLinks)
        ? pairingLinks.filter(
            (link) => link && typeof link === 'object' && !isExpired(link.expiresAt, nowMs),
          ).length
        : 0,
      connectDevices: Array.isArray(auth?.connectDevices) ? auth.connectDevices.length : 0,
      terminals: Array.isArray(terminals) ? terminals.length : 0,
      activeTerminals: Array.isArray(terminals)
        ? terminals.filter(
            (terminal) =>
              terminal &&
              typeof terminal === 'object' &&
              (terminal.status !== 'exited' || terminal.hasRunningSubprocess === true),
          ).length
        : 0,
      threads: Array.isArray(threads) ? threads.length : 0,
      activeThreads,
      inFlightBusinessCalls,
    },
  };
}

/**
 * Reads one short-lived RPC snapshot: auth sessions/pairings, terminal metadata
 * and the active + archived shell. The probe's own `current` session is marked
 * by T3 and excluded by the evaluator.
 */
export async function fetchServiceActivitySnapshot(input) {
  const Effect = await import('effect/Effect');
  const Stream = await import('effect/Stream');
  const Socket = await import('@effect/platform-node/NodeWS');
  const Auth =
    await import('../../../vendor/t3code/packages/client-runtime/src/authorization/remote.ts');
  const { fetchRemoteEnvironmentDescriptor } =
    await import('../../../vendor/t3code/packages/client-runtime/src/environment/descriptor.ts');
  const { PrimaryConnectionTarget } =
    await import('../../../vendor/t3code/packages/client-runtime/src/connection/model.ts');
  const { appendOrchestrationProtocol, orchestrationProtocolCompatibilityError } =
    await import('../../../vendor/t3code/packages/client-runtime/src/connection/compatibility.ts');
  const { layerRemoteHttpClient } =
    await import('../../../vendor/t3code/packages/client-runtime/src/rpc/http.ts');
  const RpcSession =
    await import('../../../vendor/t3code/packages/client-runtime/src/rpc/session.ts');
  const { ORCHESTRATION_V2_WS_METHODS, WS_METHODS } =
    await import('../../../vendor/t3code/packages/contracts/src/index.ts');

  if (!input || typeof input.httpBaseUrl !== 'string' || typeof input.bearerToken !== 'string') {
    throw new Error('Missing T3 activity probe input');
  }
  const program = Effect.gen(function* () {
    const descriptor = yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl: input.httpBaseUrl });
    if (descriptor.environmentId !== input.expectedEnvironmentId) {
      return yield* Effect.fail(new Error('T3 environment mismatch'));
    }
    const mismatch = orchestrationProtocolCompatibilityError(descriptor);
    if (mismatch) return yield* Effect.fail(mismatch);
    const wsBaseUrl = input.httpBaseUrl.replace(/^http:/, 'ws:');
    const socketUrl = yield* Auth.resolveRemoteWebSocketConnectionUrl({
      httpBaseUrl: input.httpBaseUrl,
      wsBaseUrl,
      bearerToken: input.bearerToken,
    });
    const factory = yield* RpcSession.make({ omitKeybindings: true });
    const target = new PrimaryConnectionTarget({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl: input.httpBaseUrl,
      wsBaseUrl,
    });
    const session = yield* factory.connect({
      target,
      descriptor,
      socketUrl: appendOrchestrationProtocol(socketUrl),
      httpBaseUrl: input.httpBaseUrl,
      httpAuthorization: null,
      environmentId: descriptor.environmentId,
      label: descriptor.label,
    });
    yield* session.ready;

    const authHead = yield* Stream.runHead(session.client[WS_METHODS.subscribeAuthAccess]({}));
    if (authHead._tag !== 'Some' || authHead.value.type !== 'snapshot') {
      return yield* Effect.fail(new Error('Missing T3 access snapshot'));
    }
    const terminalHead = yield* Stream.runHead(
      session.client[WS_METHODS.subscribeTerminalMetadata]({}),
    );
    if (terminalHead._tag !== 'Some' || terminalHead.value.type !== 'snapshot') {
      return yield* Effect.fail(new Error('Missing T3 terminal snapshot'));
    }
    const shellHead = yield* Stream.runHead(
      session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}),
    );
    if (shellHead._tag !== 'Some' || shellHead.value.kind !== 'snapshot') {
      return yield* Effect.fail(new Error('Missing T3 shell snapshot'));
    }
    const archived = yield* session.client[ORCHESTRATION_V2_WS_METHODS.getArchivedShellSnapshot]({});
    const activeThreads = Array.isArray(shellHead.value.snapshot.threads)
      ? shellHead.value.snapshot.threads
      : [];
    const archivedThreads = Array.isArray(archived?.threads) ? archived.threads : [];
    return {
      auth: authHead.value.payload,
      terminals: terminalHead.value.terminals,
      threads: [...activeThreads, ...archivedThreads],
    };
  });

  return Effect.runPromise(
    program.pipe(
      Effect.scoped,
      Effect.provide(layerRemoteHttpClient(input.fetchImpl ?? globalThis.fetch)),
      Effect.provide(Socket.layerWebSocketConstructor),
    ),
    { signal: input.signal },
  );
}
