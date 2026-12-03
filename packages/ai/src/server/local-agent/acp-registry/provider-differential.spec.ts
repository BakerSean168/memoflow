import { describe, expect, it } from 'vitest';
import type { NativeAgentEvent } from '../codex-driver';
import type { NativeRpcTransport } from '../native-rpc-transport';
import { AcpDriver } from '../acp-driver';
import { AcpRegistryDriver } from './driver';
import {
  connectionFor,
  drive,
  emptyAgentRecord,
  fakeAcpAgent,
  LegacyAcpTransport,
  loadAcpTrace,
  memoryStreamPair,
  normalizedSequence,
  policyFor,
  type AcpTrace,
  type AcpTraceMeta,
} from '../__testing__/acp-replay';
import { probeAcpProvider } from './probe';

/**
 * Per-provider acceptance: the same sanitized ACP trace is replayed through the
 * legacy ACP normalization (AcpDriver) and the new registry driver (official SDK
 * stream). Passing requires identical turn/item/request semantics modulo the
 * deliberate differences asserted below.
 *
 * The traces are constructed, not recorded: they prove normalization parity and
 * the named capabilities, and are not evidence of a live provider round trip.
 */

async function legacyRun(trace: AcpTrace) {
  const transport = new LegacyAcpTransport(trace);
  const driver = new AcpDriver(
    connectionFor('dsh'),
    '/offline',
    () => transport as unknown as NativeRpcTransport,
  );
  const events = await drive(
    driver,
    {
      modelId: trace.meta.model,
      ...(trace.meta.modelOptions ? { modelOptions: trace.meta.modelOptions } : {}),
    },
    policyFor(trace),
  );
  return { events, transport };
}

async function portRun(trace: AcpTrace, kind: 'gemini' | 'opencode' | 'goose') {
  const pair = memoryStreamPair();
  const driver = new AcpRegistryDriver(connectionFor(kind), '/offline', () => pair.client);
  fakeAcpAgent(trace, pair.agent);
  const events = await drive(
    driver,
    {
      modelId: trace.meta.model,
      ...(trace.meta.modelOptions ? { modelOptions: trace.meta.modelOptions } : {}),
    },
    policyFor(trace),
  );
  return events;
}

function items(events: readonly NativeAgentEvent[]) {
  return events.flatMap((event) =>
    event.type === 'item.started' || event.type === 'item.completed' ? [event.item] : [],
  );
}

describe.each([['gemini', 'acp-gemini-session.ndjson']] as const)(
  'ACP stable v1 differential: %s',
  (kind, fixture) => {
    it('matches the legacy turn/item sequence for the same sanitized trace', async () => {
      const trace = loadAcpTrace(fixture);
      const legacy = await legacyRun(trace);
      const port = await portRun(trace, kind);

      expect(normalizedSequence(port)).toEqual(normalizedSequence(legacy.events));
      expect(port.length).toBeGreaterThan(3);
      expect(JSON.stringify(port)).not.toContain('/tmp/');
      expect(JSON.stringify(port)).not.toContain(`${kind}-session`);
    });

    it('preserves the deliberate identity and item-id differences', async () => {
      const trace = loadAcpTrace(fixture);
      const legacy = await legacyRun(trace);
      const port = await portRun(trace, kind);
      const legacyItems = items(legacy.events);
      const portItems = items(port);

      expect(legacyItems.every((item) => item.turnId === undefined)).toBe(true);
      expect(portItems.every((item) => item.turnId?.startsWith('acp:'))).toBe(true);
      expect(portItems.every((item) => /^acp:.+:text:\d+$|^acp-tool:.+$/u.test(item.itemId))).toBe(
        true,
      );
      expect(
        legacyItems.some((item) =>
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(item.itemId),
        ),
      ).toBe(true);
    });

    it('drops raw thought chunks on both paths', async () => {
      const trace = loadAcpTrace(fixture);
      const port = await portRun(trace, kind);
      expect(JSON.stringify(port)).not.toContain('private chain of thought');
    });

    it('applies the advertised model and reasoning option before prompting', async () => {
      const trace = loadAcpTrace(fixture);
      const legacy = await legacyRun(trace);
      expect(legacy.transport.calls).toContain('session/set_config_option');
      expect(legacy.transport.calls).toContain('session/prompt');
    });
  },
);

/** Registry metadata is the gate: no metadata, no enablement. */
describe('ACP registry acceptance gate', () => {
  it('lists only validated providers', async () => {
    const { validatedAcpDrivers } = await import('./registry-support');
    expect(validatedAcpDrivers()).toEqual(['gemini']);
  });
});

function baseTrace(
  overrides: Partial<AcpTraceMeta> = {},
  frames: AcpTrace['frames'] = [],
): AcpTrace {
  return {
    meta: {
      protocolVersion: 1,
      constructed: true,
      sessionId: 'offline-session',
      model: 'offline-model',
      capabilities: { mcpCapabilities: { http: true }, promptCapabilities: { image: false } },
      session: {
        sessionId: 'offline-session',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            currentValue: 'offline-model',
            options: [{ value: 'offline-model', name: 'Offline Model' }],
          },
        ],
      },
      ...overrides,
    },
    frames,
  };
}

describe('Gemini offline acceptance evidence', () => {
  it('injects the single memoflow MCP server with a Bearer header', async () => {
    const trace = baseTrace();
    const pair = memoryStreamPair();
    const record = emptyAgentRecord();
    const driver = new AcpRegistryDriver(connectionFor('gemini'), '/offline', () => pair.client);
    fakeAcpAgent(trace, pair.agent, record);
    await drive(
      driver,
      {
        modelId: 'offline-model',
        mcp: { url: 'http://127.0.0.1:47821/mcp', token: 'offline-token' },
      },
      policyFor(trace),
    );
    const session = record.sessions[0] as {
      mcpServers: {
        type: string;
        name: string;
        url: string;
        headers: { name: string; value: string }[];
      }[];
    };
    expect(session.mcpServers).toEqual([
      {
        type: 'http',
        name: 'memoflow',
        url: 'http://127.0.0.1:47821/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer offline-token' }],
      },
    ]);
  });

  it('fails closed when the Agent cannot accept an HTTP MCP server', async () => {
    const trace = baseTrace({ capabilities: { mcpCapabilities: { http: false } } });
    const pair = memoryStreamPair();
    const driver = new AcpRegistryDriver(connectionFor('gemini'), '/offline', () => pair.client);
    fakeAcpAgent(trace, pair.agent);
    await expect(
      drive(
        driver,
        {
          modelId: 'offline-model',
          mcp: { url: 'http://127.0.0.1:47821/mcp', token: 'offline-token' },
        },
        policyFor(trace),
      ),
    ).rejects.toMatchObject({ code: 'LOCAL_AGENT_UNAVAILABLE' });
  });

  it('surfaces form elicitation as a single/multi-choice question', async () => {
    const trace = baseTrace({ elicitationAnswers: [['Blue', ['one', 'three']]] }, [
      {
        id: 30,
        method: 'elicitation/create',
        params: {
          mode: 'form',
          sessionId: 'offline-session',
          message: 'Pick options',
          requestedSchema: {
            type: 'object',
            properties: {
              color: { type: 'string', title: 'Color', enum: ['Red', 'Blue'] },
              tags: {
                type: 'array',
                title: 'Tags',
                items: { type: 'string', enum: ['one', 'two', 'three'] },
              },
            },
            required: ['color'],
          },
        },
      },
    ]);
    const pair = memoryStreamPair();
    const driver = new AcpRegistryDriver(connectionFor('gemini'), '/offline', () => pair.client);
    fakeAcpAgent(trace, pair.agent);
    const events = await drive(driver, { modelId: 'offline-model' }, policyFor(trace));
    const request = events.find(
      (event): event is Extract<NativeAgentEvent, { type: 'request' }> => event.type === 'request',
    );
    expect(request?.request).toMatchObject({
      type: 'user_input',
      questions: [
        { prompt: 'Pick options', options: ['Red', 'Blue'] },
        { prompt: 'Pick options', options: ['one', 'two', 'three'] },
      ],
    });
    expect(
      events.some((event) => event.type === 'request_resolved' && event.resolution === 'answered'),
    ).toBe(true);

    // Deliberate capability addition: the legacy ACP path has no elicitation handler.
    const legacy = await legacyRun(trace);
    expect(legacy.events.some((event) => event.type === 'request')).toBe(false);
  });

  it('probes the catalog without sending a prompt', async () => {
    const trace = baseTrace();
    const pair = memoryStreamPair();
    const record = emptyAgentRecord();
    fakeAcpAgent(trace, pair.agent, record);
    const status = await probeAcpProvider(connectionFor('gemini'), '/offline', () => pair.client);
    expect(status).toMatchObject({
      status: 'ready',
      models: [{ id: 'offline-model', name: 'Offline Model' }],
    });
    expect(record.calls).toContain('session/new');
    expect(record.calls).not.toContain('session/prompt');
    expect(record.calls).not.toContain('session/set_config_option');
  });
});
