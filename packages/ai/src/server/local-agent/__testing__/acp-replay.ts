import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { agent, ndJsonStream, type AgentConnection, type Stream } from '@agentclientprotocol/sdk';
import type * as schema from '@agentclientprotocol/sdk';
import type {
  LocalAgentConnection,
  LocalAgentModelOptions,
  LocalAgentRequestResponse,
} from '@memoflow/ai-contracts';
import type { NativeAgentEvent, NativeAgentRunInput } from '../native-events';
import { sanitizeTrace } from '../provider-core/sanitize-trace';

/**
 * Offline ACP replay corpus and dual-path driver.
 *
 * Both the legacy `AcpDriver` (through an in-process transport) and the new
 * registry driver (through the official SDK stream) consume exactly the same
 * sanitized trace. The trace is a *constructed* protocol sequence, labelled as
 * such in its `meta` line; it is not a recording and proves normalization, not
 * a real provider round trip.
 *
 * The trace shape matches slice 1: one `emit_inbound` JSON-RPC frame per line,
 * plus a `meta` line carrying the handshake response, the selected model and the
 * approval decision queue. `sanitizeTrace` rewrites ids and paths before either
 * side sees them, so both paths compare the same sanitized wire.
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

/** Minimal transport the legacy AcpDriver drives. It replays the same frames. */
export class LegacyAcpTransport {
  onNotification?: (method: string, params: unknown) => void;
  onRequest?: (frame: { id: string | number; method: string; params?: unknown }) => void;
  onFailure?: (error: unknown) => void;
  readonly calls: string[] = [];
  readonly requestLog: { method: string; params: unknown }[] = [];
  readonly responses: unknown[] = [];
  private readonly pending = new Map<string | number, (value: unknown) => void>();
  private promptResolve?: (value: unknown) => void;

  constructor(private readonly trace: AcpTrace) {}

  async request(method: string, params?: unknown): Promise<unknown> {
    this.calls.push(method);
    this.requestLog.push({ method, params });
    const { meta } = this.trace;
    if (method === 'initialize')
      return {
        protocolVersion: meta.protocolVersion,
        agentCapabilities: meta.capabilities,
        agentInfo: { name: 'fixture', version: '1.0.0' },
      };
    if (method === 'session/new' || method === 'session/resume') return meta.session;
    if (method === 'authenticate') return {};
    if (method === 'session/set_mode' || method === 'session/close') return {};
    if (method === 'session/set_config_option') {
      const input = params as { configId: string; value: string };
      return updateConfig(meta.session, input.configId, input.value);
    }
    if (method === 'session/prompt') {
      return new Promise((resolve) => {
        this.promptResolve = resolve;
        // Start after the caller has the promise: an empty frame list must still settle.
        queueMicrotask(() => void this.play());
      });
    }
    throw new Error(`unexpected legacy ACP request ${method}`);
  }

  notify() {}
  respond(id: string | number, value: unknown) {
    this.pending.get(id)?.(value);
    this.pending.delete(id);
  }
  rejectRequest(id: string | number) {
    this.pending.get(id)?.({ error: { code: -32601, message: 'unsupported' } });
    this.pending.delete(id);
  }
  async close() {}

  private async play() {
    for (const frame of this.trace.frames) {
      if (frame.id === undefined) {
        this.onNotification?.(frame.method!, frame.params ?? {});
        continue;
      }
      const response = await new Promise<unknown>((resolve) => {
        this.pending.set(frame.id!, resolve);
        this.onRequest?.({
          id: frame.id!,
          method: frame.method!,
          ...(frame.params ? { params: frame.params } : {}),
        });
      });
      this.responses.push(response);
    }
    this.promptResolve?.({ stopReason: this.trace.meta.stopReason ?? 'end_turn' });
  }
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
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
  return {
    client: ndJsonStream(clientToAgent.writable, agentToClient.readable),
    agent: ndJsonStream(agentToClient.writable, clientToAgent.readable),
  };
}

export interface AcpAgentRecord {
  calls: string[];
  sessions: unknown[];
  prompts: unknown[];
  permissionResponses: unknown[];
  cancellations: number;
}

export function emptyAgentRecord(): AcpAgentRecord {
  return { calls: [], sessions: [], prompts: [], permissionResponses: [], cancellations: 0 };
}

/** Agent side of the same trace, served through the official SDK. */
export function fakeAcpAgent(
  trace: AcpTrace,
  client: Stream,
  record?: AcpAgentRecord,
): AgentConnection {
  const { meta } = trace;
  let cancellation: (() => void) | undefined;
  return agent({ name: 'offline-fixture' })
    .onRequest('initialize', () => {
      record?.calls.push('initialize');
      return {
        protocolVersion: meta.protocolVersion,
        agentCapabilities: meta.capabilities,
        agentInfo: { name: 'fixture', version: '1.0.0' },
      };
    })
    .onRequest('session/new', (context) => {
      record?.calls.push('session/new');
      record?.sessions.push(context.params);
      return meta.session as unknown as schema.NewSessionResponse;
    })
    .onRequest('session/resume', (context) => {
      record?.calls.push('session/resume');
      record?.sessions.push(context.params);
      const { sessionId: _sessionId, ...rest } = meta.session;
      return rest as unknown as schema.ResumeSessionResponse;
    })
    .onRequest('session/set_mode', () => {
      record?.calls.push('session/set_mode');
      return {};
    })
    .onRequest('session/close', () => {
      record?.calls.push('session/close');
      return {};
    })
    .onRequest('session/set_config_option', (context) => {
      record?.calls.push('session/set_config_option');
      return updateConfig(meta.session, context.params.configId, String(context.params.value));
    })
    .onNotification('session/cancel', () => {
      if (record) record.cancellations += 1;
      cancellation?.();
    })
    .onRequest('session/prompt', async (context) => {
      record?.calls.push('session/prompt');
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
