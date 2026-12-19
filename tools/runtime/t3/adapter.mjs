import * as Option from 'effect/Option';
import { applyServerConfigProjection } from '../../../vendor/t3code/packages/client-runtime/src/state/serverConfigProjection.ts';
import {
  appendOrchestrationProtocol,
  orchestrationProtocolCompatibilityError,
} from '../../../vendor/t3code/packages/client-runtime/src/connection/compatibility.ts';
// Build against the server's Effect instance. No T3 packages enter the pnpm workspace.
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as Stream from 'effect/Stream';
import * as Socket from '@effect/platform-node/NodeWS';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import {
  DESKTOP_READINESS_CHALLENGE_PARAM,
  DESKTOP_READINESS_PROOF_PATH,
  isValidDesktopReadinessProof,
} from '../../../vendor/t3code/packages/shared/src/desktopReadinessProof.ts';
import {
  ORCHESTRATION_V2_WS_METHODS,
  WS_METHODS,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadProjection,
} from '../../../vendor/t3code/packages/contracts/src/index.ts';
import {
  deriveAvailableInstanceId,
  deriveInstanceId,
} from '../../../vendor/t3code/packages/client-runtime/src/providerInstanceIds.ts';
import {
  deriveThreadQueueWorkflowState,
  queuedRunMoves,
} from '../../../vendor/t3code/packages/client-runtime/src/state/threadWorkflows.ts';
import { buildPendingUserInputAnswers } from '../../../vendor/t3code/packages/client-runtime/src/state/pendingUserInput.ts';
import {
  derivePendingThreadRequests,
  seedUserInputDraftAnswers,
} from '../../../vendor/t3code/packages/client-runtime/src/state/threadRequests.ts';
import { applyShellStreamEvent } from '../../../vendor/t3code/packages/client-runtime/src/state/shellReducer.ts';
import {
  applyThreadStreamItem,
  initialThreadStreamState,
} from '../../../vendor/t3code/packages/client-runtime/src/state/threadStream.ts';
import * as Auth from '../../../vendor/t3code/packages/client-runtime/src/authorization/remote.ts';
import { fetchRemoteEnvironmentDescriptor } from '../../../vendor/t3code/packages/client-runtime/src/environment/descriptor.ts';
import { PrimaryConnectionTarget } from '../../../vendor/t3code/packages/client-runtime/src/connection/model.ts';
import { layerRemoteHttpClient } from '../../../vendor/t3code/packages/client-runtime/src/rpc/http.ts';
import * as RpcSession from '../../../vendor/t3code/packages/client-runtime/src/rpc/session.ts';
import { randomBytes } from 'node:crypto';

import { waitForHttpReady } from '../../../vendor/t3code/packages/shared/src/httpReadiness.ts';

import { currentDesktopBootstrapToken } from '../../../vendor/t3code/packages/shared/src/desktopBootstrapToken.ts';
export function bootstrapToken(secret) {
  return Effect.runPromise(
    currentDesktopBootstrapToken(secret, Date.now()).pipe(Effect.provide(NodeCrypto.layerMac)),
  );
}

export async function verifyLaunch(httpBaseUrl, secret, signal) {
  const challenge = randomBytes(32).toString('hex');
  const url = new URL(DESKTOP_READINESS_PROOF_PATH, httpBaseUrl);
  url.searchParams.set(DESKTOP_READINESS_CHALLENGE_PARAM, challenge);
  return Effect.runPromise(
    waitForHttpReady({
      baseUrl: httpBaseUrl,
      timeoutMs: 55000,
      path: url.pathname + url.search,
      accept: (body) =>
        isValidDesktopReadinessProof(secret, challenge, body).pipe(
          Effect.provide(NodeCrypto.layerMac),
        ),
      makeError: () => new Error('T3 readiness timed out'),
    }).pipe(Effect.provide(layerRemoteHttpClient(fetch))),
    { signal },
  );
}

function providerRows(current) {
  return current.providers.map(
    ({ instanceId, driver, displayName, enabled, installed, status, models, auth, setup }) => ({
      instanceId,
      driver,
      displayName,
      enabled,
      installed,
      auth: auth.status,
      canAuthenticate: setup?.canAuthenticate,
      canInstall: setup?.canInstall,
      status,
      models: models.map(({ slug, name, isDefault }) => ({ slug, name, isDefault })),
    }),
  );
}

export function connect(httpBaseUrl, credential, signal, onReady) {
  const wsBaseUrl = httpBaseUrl.replace(/^http:/, 'ws:');
  const program = Effect.gen(function* () {
    const descriptor = yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl });
    const mismatch = orchestrationProtocolCompatibilityError(descriptor);
    if (mismatch) return yield* Effect.fail(mismatch);
    const token = yield* Auth.bootstrapRemoteBearerSession({
      httpBaseUrl,
      credential,
      scopes: ['orchestration:read', 'orchestration:operate', 'providers:manage', 'settings:write'],
    });
    const socketUrl = yield* Auth.resolveRemoteWebSocketConnectionUrl({
      httpBaseUrl,
      wsBaseUrl,
      bearerToken: token.access_token,
    });
    const factory = yield* RpcSession.make({ omitKeybindings: true });
    const target = new PrimaryConnectionTarget({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl,
      wsBaseUrl,
    });
    const session = yield* factory.connect({
      target,
      descriptor,
      socketUrl: appendOrchestrationProtocol(socketUrl),
      httpBaseUrl,
      httpAuthorization: null,
      environmentId: descriptor.environmentId,
      label: descriptor.label,
    });
    yield* session.ready;
    const config = yield* session.initialConfig;
    const shell = yield* Stream.runHead(
      session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}),
    );
    if (shell._tag === 'None') throw new Error('T3 closed before the initial projection');
    const run = (effect) => Effect.runPromise(effect, { signal });
    const commands = ORCHESTRATION_V2_WS_METHODS;
    const encodeProjection = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadProjection));
    const encodeThread = (projection) => {
      const { queuedRuns, isHeld, activeRun, canPromoteToSteer } =
        deriveThreadQueueWorkflowState(projection);
      return {
        ...encodeProjection(projection),
        pending: derivePendingThreadRequests(projection),
        queue: {
          isHeld,
          rows: queuedRuns.map((row, index) => ({
            runId: row.run.id,
            messageId: row.messageId,
            text: row.text,
            targetRunId:
              canPromoteToSteer && !row.stopBlocksPromotion && !row.startsOwnTurn
                ? activeRun?.id
                : undefined,
            moves: queuedRunMoves(queuedRuns, index),
          })),
        },
      };
    };
    const withArchive = (snapshot) =>
      Effect.map(
        session.client[commands.getArchivedShellSnapshot]({ compactIds: true, compactShell: true }),
        ({ threads }) => ({ ...snapshot, archivedThreads: threads }),
      );
    const encodeShell = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellSnapshot));
    onReady({
      async setupProvider(input) {
        const { operation, ...args } = input;
        const call = (method, payload) => run(session.client[method](payload));
        if (operation === 'search') return call(WS_METHODS.serverSearchAcpRegistry, args);
        if (operation === 'registry') {
          const { agents } = await call(WS_METHODS.serverSearchAcpRegistry, { query: args.query });
          const agent = agents.find((row) => row.id === args.agentId);
          if (!agent) throw new Error('Registry selection expired');
          await call(WS_METHODS.serverPrepareAcpRegistryAgent, { agentId: agent.id });
          const current = await call(WS_METHODS.serverGetConfig, {});
          const existing = new Set([
            ...current.providers.map((p) => p.instanceId),
            ...Object.keys(current.settings.providerInstances),
          ]);
          const instanceId = deriveAvailableInstanceId(
            (label) => deriveInstanceId('acpRegistry', label),
            agent.name,
            existing,
          );
          if (!instanceId) throw new Error('Missing instance id');
          await call(WS_METHODS.serverUpdateSettings, {
            patch: {},
            providerInstanceMutation: {
              operation: 'create',
              instanceId,
              instance: {
                driver: 'acpRegistry',
                enabled: true,
                displayName: agent.name,
                config: { agentId: agent.id, distribution: 'auto' },
              },
            },
          });
          return { instanceId };
        }
        if (operation === 'refresh') {
          await call(WS_METHODS.serverRefreshProviders, {
            fresh: true,
            refreshModels: true,
            ...args,
          });
          return null;
        }
        if (operation === 'cancelInstall') return call(WS_METHODS.providerInstallCancel, args);
        if (operation === 'login') return call(WS_METHODS.providerAuthStart, args);
        if (operation === 'cancel') return call(WS_METHODS.providerAuthCancel, args);
        if (operation === 'consent')
          return call(WS_METHODS.providerAuthRespond, {
            ...args,
            response: { type: 'browser', action: 'accept' },
          });
        if (operation === 'install') return call(WS_METHODS.providerInstallStart, args);
        throw new Error('Unsupported T3 setup operation');
      },
      async providers() {
        const current = await run(session.client[WS_METHODS.serverGetConfig]({}));
        return providerRows(current);
      },
      async subscribeSetup({ kind, instanceId }, receive, abort) {
        const method =
          kind === 'auth' ? WS_METHODS.providerAuthSubscribe : WS_METHODS.providerInstallSubscribe;
        await Effect.runPromise(
          Stream.runForEach(session.client[method]({ instanceId }), (state) =>
            Effect.sync(() => receive(state)),
          ),
          { signal: AbortSignal.any([signal, abort]) },
        );
      },
      async subscribeProviders(receive, abort) {
        let state = Option.none();
        let previous;
        await Effect.runPromise(
          Stream.runForEach(session.subscribeServerConfig(), (event) =>
            Effect.sync(() => {
              state = applyServerConfigProjection(state, event);
              if (Option.isNone(state) || previous === state.value.config.providers) return;
              previous = state.value.config.providers;
              receive(providerRows(state.value.config));
            }),
          ),
          { signal: AbortSignal.any([signal, abort]) },
        );
      },
      async subscribeProjection(threadId, receive, abort) {
        const combined = AbortSignal.any([signal, abort]);
        let state = initialThreadStreamState;
        let snapshot;
        const stream = threadId
          ? session.client[commands.subscribeThread]({ threadId })
          : session.client[commands.subscribeShell]({});
        // Reduce every upstream event. Coalesce only the expensive IPC snapshots.
        let timer;
        const failed = Promise.withResolvers();
        const flush = () => {
          timer = undefined;
          if (combined.aborted) return;
          try {
            receive(threadId ? encodeThread(state.projection) : encodeShell(snapshot));
          } catch (error) {
            failed.reject(error);
          }
        };
        const stop = new AbortController();
        try {
          const live = Effect.runPromise(
            Stream.runForEach(stream, (item) =>
              Effect.gen(function* () {
                if (threadId) {
                  const next = applyThreadStreamItem(state, item);
                  if (next === state || !next.projection) return;
                  state = next;
                } else if (item.kind === 'snapshot') snapshot = item.snapshot;
                else if (item.kind === 'synchronized') return;
                else if (!snapshot || item.kind === 'snapshot-required')
                  throw new Error('Missing T3 shell snapshot');
                else snapshot = applyShellStreamEvent(snapshot, item);
                // T3 reports changes to archived rows as removals from the active shell.
                if (!threadId && (item.kind === 'snapshot' || item.kind === 'thread.removed'))
                  snapshot = yield* withArchive(snapshot);
                if (!timer) timer = setTimeout(flush, 40);
              }),
            ),
            { signal: AbortSignal.any([combined, stop.signal]) },
          );
          await Promise.race([live, failed.promise]);
        } finally {
          stop.abort();
          clearTimeout(timer);
        }
      },
      initial: { environmentId: descriptor.environmentId, config, shell: shell.value },
      async wireProjection(threadId) {
        if (threadId !== undefined) {
          const projection = await run(session.client[commands.getThreadProjection]({ threadId }));
          return encodeThread(projection);
        }
        const head = await run(Stream.runHead(session.client[commands.subscribeShell]({})));
        if (head._tag !== 'Some' || head.value.kind !== 'snapshot')
          throw new Error('Missing T3 shell snapshot');
        return encodeShell(await run(withArchive(head.value.snapshot)));
      },
      updateSettings: (input) => run(session.client[WS_METHODS.serverUpdateSettings](input)),
      ensureScratch: () => run(session.client[WS_METHODS.projectsEnsureScratch]({})),
      async dispatch(command) {
        if (command.type === 'runtime-request.respond' && command.drafts) {
          const { drafts, ...response } = command;
          const projection = await run(
            session.client[commands.getThreadProjection]({ threadId: command.threadId }),
          );
          const request = derivePendingThreadRequests(projection).userInputs.find(
            (row) => row.requestId === command.requestId,
          );
          if (!request || request.responseCapability === 'not_resumable')
            throw new Error('Request expired');
          const answers = buildPendingUserInputAnswers(
            request.questions,
            seedUserInputDraftAnswers(request.questions, drafts),
          );
          if (!answers) throw new Error('Missing answers');
          return run(session.client[commands.dispatchCommand]({ ...response, answers }));
        }
        return run(session.client[commands.dispatchCommand](command));
      },
      projection: (threadId) => run(session.client[commands.getThreadProjection]({ threadId })),
      subscribeShell: (input, receive, abort) =>
        Effect.runPromise(
          Stream.runForEach(session.client[commands.subscribeShell](input), (item) =>
            Effect.sync(() => receive(item)),
          ),
          { signal: AbortSignal.any([signal, abort]) },
        ),
      subscribeThread: (input, receive, abort) =>
        Effect.runPromise(
          Stream.runForEach(session.client[commands.subscribeThread](input), (item) =>
            Effect.sync(() => receive(item)),
          ),
          { signal: AbortSignal.any([signal, abort]) },
        ),
    });
    yield* session.closed;
  });
  return Effect.runPromise(
    program.pipe(
      Effect.scoped,
      Effect.provide(layerRemoteHttpClient(fetch)),
      Effect.provide(Socket.layerWebSocketConstructor),
    ),
    { signal },
  );
}
