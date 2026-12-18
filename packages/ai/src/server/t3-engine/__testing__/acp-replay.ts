import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  agent,
  ndJsonStream,
  RequestError,
  type AgentConnection,
  type Stream,
} from '@agentclientprotocol/sdk';
import type * as schema from '@agentclientprotocol/sdk';
import type {
  LocalAgentConnection,
  LocalAgentModelOptions,
  LocalAgentRequestResponse,
} from '@memoflow/ai-contracts';
import type { NativeAgentEvent, NativeAgentRunInput } from '../native-events';
import { sanitizeTrace } from '../provider-core/sanitize-trace';
import { acpMemoryStreamPair } from '../effect-acp/stdio';

/**
 * Offline ACP replay corpus and engine driver.
 *
 * The unified provider-acp-registry driver consumes sanitized traces through the
 * official SDK stream, matching the upstream T3 baseline protocol behavior. The
 * trace is a *constructed* protocol sequence, labelled as such in its `meta`
 * line; it is not a recording and proves normalization, not a real provider
 * round trip.
 *
 * The trace shape matches slice 1: one `emit_inbound` JSON-RPC frame per line,
 * plus a `meta` line carrying the handshake response, the selected model and the
 * approval decision queue. `sanitizeTrace` rewrites ids and paths before the
 * engine sees them.
 */

export interface AcpTraceMeta {
  protocolVersion: number;
  constructed: true;
  sessionId: string;
  model: string;
  modelOptions?: LocalAgentModelOptions;
  runtimeMode?: string;
  permissions?: string[];
  /** One entry per elicitation; one value (string) or multi values (string[]) per question. */
  elicitationAnswers?: (string | string[])[][];
  stopReason?: schema.StopReason;
  capabilities: schema.AgentCapabilities;
  session: Record<string, unknown>;
}

interface Frame {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
}

export interface AcpTrace {
  meta: AcpTraceMeta;
  frames: Frame[];
}

const DEFAULT_CAPABILITIES: schema.AgentCapabilities = {
  mcpCapabilities: { http: true },
  promptCapabilities: { image: false },
  sessionCapabilities: { resume: {}, close: {} },
};

export function loadAcpTrace(name: string): AcpTrace {
  const raw = readFileSync(
    fileURLToPath(new URL(`../__fixtures__/${name}`, import.meta.url)),
    'utf8',
  );
  const sanitized = sanitizeTrace(raw);
  let meta: AcpTraceMeta | undefined;
  const frames: Frame[] = [];
  for (const line of sanitized.split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as { type?: string; frame?: Frame } & Partial<AcpTraceMeta>;
    if (entry.type === 'meta') {
      meta = {
        ...(entry as unknown as AcpTraceMeta),
        capabilities: { ...DEFAULT_CAPABILITIES, ...(entry.capabilities ?? {}) },
      };
    } else if (entry.type === 'emit_inbound' && entry.frame?.method) frames.push(entry.frame);
  }
  if (!meta) throw new Error(`missing meta in ${name}`);
  return { meta, frames };
}

function updateConfig(session: Record<string, unknown>, configId: string, value: string) {
  const options = Array.isArray(session.configOptions) ? session.configOptions : [];
  return {
    ...session,
    configOptions: options.map((option) => {
      if (!option || typeof option !== 'object') return option;
      const entry = option as Record<string, unknown>;
      return entry.id === configId ? { ...entry, currentValue: value } : entry;
    }),
  };
}

/** In-memory ACP byte streams; no process, no filesystem, no credentials. */
export function memoryStreamPair(): { client: Stream; agent: Stream } {
  return acpMemoryStreamPair();
}

export interface AcpAgentRecord {
  calls: string[];
  callsWithParams: Array<{ method: string; params: unknown }>;
  sessions: unknown[];
  prompts: unknown[];
  permissionResponses: unknown[];
  cancellations: number;
}

export function emptyAgentRecord(): AcpAgentRecord {
  return {
    calls: [],
    callsWithParams: [],
    sessions: [],
    prompts: [],
    permissionResponses: [],
    cancellations: 0,
  };
}

export interface FakeAcpBehavior {
  /** Names of external MCP servers whose startup fails with a native error. */
  failMcpServers?: ReadonlyArray<string>;
  /** Optional native error text; defaults to an upstream-style 401 diagnostic. */
  mcpFailureDetail?: string;
  /** Version reported in initialize; defaults to the trace meta version. */
  agentVersion?: string;
}

/** Agent side of the same trace, served through the official SDK. */
export function fakeAcpAgent(
  trace: AcpTrace,
  client: Stream,
  record?: AcpAgentRecord,
  behavior: FakeAcpBehavior = {},
): AgentConnection {
  const { meta } = trace;
  let cancellation: (() => void) | undefined;
  const recordCall = (method: string, params: unknown) => {
    record?.calls.push(method);
    record?.callsWithParams.push({ method, params });
  };
  const failIfMcp = (params: unknown) => {
    const servers = (params as { mcpServers?: Array<{ name?: string }> })?.mcpServers ?? [];
    const failed = behavior.failMcpServers?.find((name) =>
      servers.some((server) => server.name === name),
    );
    if (!failed) return;
    const detail =
      behavior.mcpFailureDetail ??
      `mcp-client(${failed}): initial connection or tool synchronization failed (401 Unauthorized)`;
    throw new RequestError(-32603, 'Internal error', detail);
  };
  return agent({ name: 'offline-fixture' })
    .onRequest('initialize', (context) => {
      recordCall('initialize', context.params);
      return {
        protocolVersion: meta.protocolVersion,
        agentCapabilities: meta.capabilities,
        agentInfo: { name: 'fixture', version: behavior.agentVersion ?? '1.0.0' },
      };
    })
    .onRequest('authenticate', (context) => {
      recordCall('authenticate', context.params);
      return {};
    })
    .onRequest('session/new', (context) => {
      recordCall('session/new', context.params);
      failIfMcp(context.params);
      record?.sessions.push(context.params);
      return meta.session as unknown as schema.NewSessionResponse;
    })
    .onRequest('session/resume', (context) => {
      recordCall('session/resume', context.params);
      failIfMcp(context.params);
      record?.sessions.push(context.params);
      const { sessionId: _sessionId, ...rest } = meta.session;
      return rest as unknown as schema.ResumeSessionResponse;
    })
    .onRequest('session/set_mode', (context) => {
      recordCall('session/set_mode', context.params);
      return {};
    })
    .onRequest(
      'session/set_model',
      (params) => params as { sessionId?: string; modelId?: string },
      (context) => {
        recordCall('session/set_model', context.params);
        return {};
      },
    )
    .onRequest('session/close', (context) => {
      recordCall('session/close', context.params);
      return {};
    })
    .onRequest('session/set_config_option', (context) => {
      recordCall('session/set_config_option', context.params);
      return updateConfig(meta.session, context.params.configId, String(context.params.value));
    })
    .onNotification('session/cancel', () => {
      if (record) record.cancellations += 1;
      cancellation?.();
    })
    .onRequest('session/prompt', async (context) => {
      recordCall('session/prompt', context.params);
      record?.prompts.push(context.params);
      for (const frame of trace.frames) {
        if (frame.id === undefined) {
          await context.client.notify(frame.method as 'session/update', frame.params as never);
          continue;
        }
        if (frame.method === 'session/request_permission') {
          const response = await context.client.request(
            'session/request_permission',
            frame.params as schema.RequestPermissionRequest,
          );
          record?.permissionResponses.push(response);
          continue;
        }
        if (frame.method === 'elicitation/create') {
          await context.client.request('elicitation/create', frame.params as never);
        }
      }
      return { stopReason: meta.stopReason ?? ('end_turn' as schema.StopReason) };
    })
    .connect(client);
}

export interface DrivePolicy {
  permissions: string[];
  elicitations: (string | string[])[][];
}

export function policyFor(trace: AcpTrace): DrivePolicy {
  return {
    permissions: [...(trace.meta.permissions ?? [])],
    elicitations: [...(trace.meta.elicitationAnswers ?? [])],
  };
}

export interface RunnableDriver {
  run(input: NativeAgentRunInput): AsyncIterable<NativeAgentEvent>;
  respond(requestId: string, response: LocalAgentRequestResponse['response']): boolean;
}

/** Consume a driver run and answer requests from the fixture policy. */
export async function drive(
  driver: RunnableDriver,
  input: Partial<NativeAgentRunInput>,
  policy: DrivePolicy,
): Promise<NativeAgentEvent[]> {
  const events: NativeAgentEvent[] = [];
  let permissionIndex = 0;
  let elicitationIndex = 0;
  for await (const event of driver.run({ modelId: '', content: 'offline replay', ...input })) {
    events.push(event);
    if (event.type !== 'request') continue;
    if (event.request.type === 'permission') {
      const decision = policy.permissions[permissionIndex++] ?? 'approve_once';
      driver.respond(event.request.requestId, {
        type: 'permission',
        decision: decision as 'approve_once' | 'decline',
      });
    } else {
      const values = policy.elicitations[elicitationIndex++] ?? [];
      driver.respond(event.request.requestId, {
        type: 'user_input',
        answers: event.request.questions.map((question, index) => {
          const raw = values[index];
          const answer = Array.isArray(raw)
            ? raw
            : typeof raw === 'string'
              ? [raw]
              : question.options[0]
                ? [question.options[0]]
                : ['offline answer'];
          return { questionId: question.id, values: answer };
        }),
      });
    }
  }
  return events;
}

export interface NormalizedEvent {
  type: string;
  [key: string]: unknown;
}

/**
 * Turn/item semantics without ids, clocks or turn identity. Presentation
 * duplicates (`activity`) are kept because they are part of the UI contract.
 */
export function normalizedSequence(events: readonly NativeAgentEvent[]): NormalizedEvent[] {
  const sequence: NormalizedEvent[] = [];
  for (const event of events) {
    if (event.type === 'session') continue;
    if (event.type === 'delta') sequence.push({ type: 'legacy_delta', content: event.content });
    else if (event.type === 'item.started' || event.type === 'item.completed')
      sequence.push({
        type: event.type,
        kind: event.item.kind,
        phase: event.item.phase,
        status: event.item.status,
        ordinal: event.item.ordinal,
        ...(event.item.detail ? { detail: event.item.detail } : {}),
        ...(typeof event.item.text === 'string' && event.item.text.length > 0
          ? { text: event.item.text }
          : {}),
      });
    else if (event.type === 'item.delta')
      sequence.push({
        type: 'item.delta',
        kind: event.kind,
        phase: event.phase,
        ordinal: event.ordinal,
        delta: event.delta,
        channel: event.channel,
      });
    else if (event.type === 'activity')
      sequence.push({
        type: 'activity',
        label: event.label,
        state: event.state,
        kind: event.kind,
        phase: event.phase,
        ordinal: event.ordinal,
      });
    else if (event.type === 'request')
      sequence.push({
        type: 'request',
        request:
          event.request.type === 'permission'
            ? {
                type: 'permission',
                title: event.request.title,
                operation: event.request.operation,
                scope: event.request.scope,
              }
            : {
                type: 'user_input',
                questions: event.request.questions.map((question) => ({
                  prompt: question.prompt,
                  options: question.options,
                })),
              },
      });
    else if (event.type === 'request_resolved')
      sequence.push({ type: 'request_resolved', resolution: event.resolution });
    else sequence.push({ type: event.type });
  }
  return sequence;
}

export function connectionFor(
  driver: 'dsh' | 'gemini' | 'opencode' | 'goose',
): LocalAgentConnection {
  return {
    id: 'connection',
    driver,
    name: driver,
    executablePath: `/fake/${driver}`,
    enabled: true,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    writeScopes: [],
  };
}

/** Transport-shaped test double consumed by the SDK bridge below. */
export interface AcpTransportLike {
  request(method: string, params?: unknown): Promise<unknown>;
  onNotification?: (method: string, params: unknown) => void;
  onRequest?: (request: { id: string | number; method: string; params?: unknown }) => void;
  respond?(id: string | number, result: unknown): void;
  notify?(method: string, params: unknown): void;
}

/**
 * Bridge a legacy transport-shaped fake (request/onNotification/onRequest) to
 * an in-process ACP SDK agent. This keeps protocol-level tests on the same
 * unified SDK stream the production engine uses; no second protocol path is
 * introduced into production code.
 */
export function bridgeTransportToAgent(
  fake: AcpTransportLike,
  clientStream: Stream,
): AgentConnection {
  const app = agent({ name: 'offline-bridge' });
  const wireContext = (context: {
    client: {
      notify(method: never, params: never): Promise<unknown> | void;
      request(method: never, params: never): Promise<unknown>;
    };
  }) => {
    fake.onNotification = (method, params) => {
      void Promise.resolve(context.client.notify(method as never, params as never)).catch(
        () => undefined,
      );
    };
    fake.onRequest = (request) => {
      void Promise.resolve(context.client.request(request.method as never, request.params as never))
        .then((result) => fake.respond?.(request.id, result))
        .catch(() =>
          fake.respond?.(request.id, { error: { code: -32601, message: 'unsupported' } }),
        );
    };
  };
  const methods = [
    'initialize',
    'authenticate',
    'session/new',
    'session/resume',
    'session/set_mode',
    'session/set_config_option',
    'session/close',
    'session/prompt',
  ] as const;
  for (const method of methods) {
    app.onRequest(
      method as never,
      (async (context: { params: unknown; client: never }) => {
        wireContext(context);
        try {
          return await fake.request(method, context.params);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new RequestError(-32000, message, message);
        }
      }) as never,
    );
  }
  app.onRequest(
    'session/set_model',
    (params) => params as { sessionId?: string; modelId?: string },
    async (context) => {
      wireContext(context);
      try {
        return await fake.request('session/set_model', context.params);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new RequestError(-32000, message, message);
      }
    },
  );
  app.onNotification('session/cancel', (context) => {
    fake.notify?.('session/cancel', context.params);
  });
  return app.connect(clientStream);
}
