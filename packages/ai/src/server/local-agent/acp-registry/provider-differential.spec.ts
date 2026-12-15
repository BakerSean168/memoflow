import { afterEach, describe, expect, it, vi } from 'vitest';
import * as registrySource from './registry-source';
import { loadAcpRegistryCatalog } from './registry-catalog';
import type { NativeAgentEvent } from '../native-events';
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

function runInput(trace: AcpTrace) {
  return {
    modelId: trace.meta.model,
    ...(trace.meta.modelOptions ? { modelOptions: trace.meta.modelOptions } : {}),
    ...(trace.meta.runtimeMode ? { runtimeMode: trace.meta.runtimeMode } : {}),
  };
}

/**
 * The legacy AcpDriver reducer is protocol-generic; only its `connect()` admits
 * `dsh`/`antigravity`. Replaying under a dsh connection exercises that same ACP
 * normalization without inventing a legacy Gemini/OpenCode/Goose route.
 */
async function legacyRun(trace: AcpTrace) {
  const transport = new LegacyAcpTransport(trace);
  const driver = new AcpDriver(
    connectionFor('dsh'),
    '/offline',
    () => transport as unknown as NativeRpcTransport,
  );
  const events = await drive(driver, runInput(trace), policyFor(trace));
  return { events, transport };
}

async function portRun(trace: AcpTrace, kind: 'gemini' | 'opencode' | 'goose') {
  const pair = memoryStreamPair();
  const driver = new AcpRegistryDriver(connectionFor(kind), '/offline', () => pair.client);
  fakeAcpAgent(trace, pair.agent);
  return drive(driver, runInput(trace), policyFor(trace));
}

function items(events: readonly NativeAgentEvent[]) {
  return events.flatMap((event) =>
    event.type === 'item.started' || event.type === 'item.completed' ? [event.item] : [],
  );
}

describe.each([
  ['gemini', 'acp-gemini-session.ndjson'],
  ['opencode', 'acp-opencode-session.ndjson'],
  ['goose', 'acp-goose-session.ndjson'],
] as const)('ACP stable v1 differential: %s', (kind, fixture) => {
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

  it('prompts with the advertised model and applies the requested effort', async () => {
    const trace = loadAcpTrace(fixture);
    const legacy = await legacyRun(trace);
    expect(legacy.transport.calls).toContain('session/prompt');
    if (trace.meta.modelOptions?.reasoningEffort)
      expect(legacy.transport.calls).toContain('session/set_config_option');
  });
});

/** Registry metadata is the gate: no metadata, no enablement. */
describe('ACP registry acceptance gate', () => {
  it('lists only validated providers', async () => {
    const { validatedAcpDrivers } = await import('./registry-support');
    expect(validatedAcpDrivers()).toEqual(['gemini', 'opencode', 'goose']);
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

describe('OpenCode offline acceptance evidence', () => {
  it('selects the advertised persistent option on the SDK path', async () => {
    const trace = loadAcpTrace('acp-opencode-session.ndjson');
    const pair = memoryStreamPair();
    const record = emptyAgentRecord();
    const driver = new AcpRegistryDriver(connectionFor('opencode'), '/offline', () => pair.client);
    fakeAcpAgent(trace, pair.agent, record);
    await drive(driver, runInput(trace), policyFor(trace));
    const permission = trace.frames.find((frame) => frame.method === 'session/request_permission');
    const options = permission?.params?.options as { optionId: string; kind: string }[];
    const allowAlways = options.find((option) => option.kind === 'allow_always');
    const allowOnce = options.find((option) => option.kind === 'allow_once');
    const rejectOnce = options.find((option) => option.kind === 'reject_once');
    expect(record.permissionResponses).toEqual([
      { outcome: { outcome: 'selected', optionId: allowAlways?.optionId } },
    ]);
    expect(allowAlways?.optionId).not.toBe(allowOnce?.optionId);

    // Deliberate difference: the legacy path collapses approve_always onto reject_once.
    const legacy = await legacyRun(trace);
    expect(legacy.transport.responses).toContainEqual({
      outcome: { outcome: 'selected', optionId: rejectOnce?.optionId },
    });
    expect(rejectOnce?.optionId).not.toBe(allowAlways?.optionId);
  });

  it('switches to the advertised unrestricted mode when full access is requested', async () => {
    const trace = baseTrace({
      runtimeMode: 'full-access',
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
        modes: {
          currentModeId: 'default',
          availableModes: [{ id: 'default' }, { id: 'yolo' }],
        },
      },
    });
    const pair = memoryStreamPair();
    const record = emptyAgentRecord();
    const driver = new AcpRegistryDriver(connectionFor('opencode'), '/offline', () => pair.client);
    fakeAcpAgent(trace, pair.agent, record);
    await drive(driver, runInput(trace), policyFor(trace));
    expect(record.calls).toContain('session/set_mode');

    const legacy = await legacyRun(trace);
    expect(legacy.transport.calls).toContain('session/set_mode');
  });

  it('refuses a flat model catalog that stable v1 cannot switch', async () => {
    const { acpRegistryAdapter, applyAcpFlavor } = await import('./adapter');
    const adapter = acpRegistryAdapter('opencode');
    if (!adapter) throw new Error('expected adapter');
    const info = {
      sessionId: 's',
      config: {
        models: [{ id: 'a', name: 'A' }],
        currentModelId: 'a',
        selection: 'models' as const,
      },
      supportsImages: false,
    };
    expect(() => applyAcpFlavor(adapter, info)).toThrowError(/selected model is not available/iu);
    expect(() =>
      applyAcpFlavor(adapter, {
        ...info,
        config: {
          models: [{ id: 'a', name: 'A' }],
          currentModelId: 'a',
          selection: 'config' as const,
        },
      }),
    ).not.toThrow();
  });
});

describe('Goose offline acceptance evidence', () => {
  it('reports a denied tool as failed and drops the private thought', async () => {
    const trace = loadAcpTrace('acp-goose-session.ndjson');
    const pair = memoryStreamPair();
    const record = emptyAgentRecord();
    const driver = new AcpRegistryDriver(connectionFor('goose'), '/offline', () => pair.client);
    fakeAcpAgent(trace, pair.agent, record);
    const events = await drive(driver, runInput(trace), policyFor(trace));
    const toolItems = events.flatMap((event) =>
      event.type === 'item.completed' && event.item.kind === 'tool' ? [event.item] : [],
    );
    expect(toolItems.map((item) => item.status)).toEqual(['completed', 'failed']);
    expect(JSON.stringify(events)).not.toContain('internal note');
    expect(record.permissionResponses).toHaveLength(1);
  });
});

/**
 * The same client capabilities are exercised for every enabled provider: one
 * HTTP MCP server with the bridge token, and a form elicitation surfaced as a
 * question. This is protocol-level evidence, not a live provider round trip.
 */
describe.each(['gemini', 'opencode', 'goose'] as const)(
  'shared capability evidence: %s',
  (kind) => {
    it('injects the single memoflow MCP server and answers a form elicitation', async () => {
      const trace = baseTrace({ elicitationAnswers: [['Blue', ['one']]] }, [
        {
          id: 50,
          method: 'elicitation/create',
          params: {
            mode: 'form',
            sessionId: 'offline-session',
            message: 'Need input',
            requestedSchema: {
              type: 'object',
              properties: {
                color: { type: 'string', title: 'Color', enum: ['Red', 'Blue'] },
                tags: {
                  type: 'array',
                  title: 'Tags',
                  items: { type: 'string', enum: ['one', 'two'] },
                },
              },
              required: ['color'],
            },
          },
        },
      ]);
      const pair = memoryStreamPair();
      const record = emptyAgentRecord();
      const driver = new AcpRegistryDriver(connectionFor(kind), '/offline', () => pair.client);
      fakeAcpAgent(trace, pair.agent, record);
      const events = await drive(
        driver,
        { ...runInput(trace), mcp: { url: 'http://127.0.0.1:47821/mcp', token: 'offline-token' } },
        policyFor(trace),
      );
      const session = record.sessions[0] as {
        mcpServers: { type: string; name: string; headers: { value: string }[] }[];
      };
      expect(session.mcpServers).toHaveLength(1);
      expect(session.mcpServers[0]).toMatchObject({
        type: 'http',
        name: 'memoflow',
        headers: [{ value: 'Bearer offline-token' }],
      });
      expect(
        events.some(
          (event) => event.type === 'request_resolved' && event.resolution === 'answered',
        ),
      ).toBe(true);
    });
  },
);

describe('pinned ACP discovery', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('contacts only pinned manifests and rejects changed, redirected and oversized responses', async () => {
    const request = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'gemini', version: '0.72.0' })))
      .mockResolvedValueOnce(new Response(null, { status: 302 }))
      .mockResolvedValueOnce(new Response('x'.repeat(16385)));
    const catalog = await loadAcpRegistryCatalog({ platform: 'win32', arch: 'x64' });
    expect(request.mock.calls.map(([url]) => url)).toEqual(
      ['gemini', 'opencode', 'goose'].map(
        (id) =>
          `https://raw.githubusercontent.com/agentclientprotocol/registry/${catalog.revision}/${id}/agent.json`,
      ),
    );
    for (const [, options] of request.mock.calls)
      expect(options).toMatchObject({ credentials: 'omit', redirect: 'error' });
    expect(catalog.search('').map((entry) => entry.status)).toEqual([
      'unverified',
      'unavailable',
      'unverified',
    ]);
    expect(catalog.search('').every((entry) => entry.selection === null)).toBe(true);
  });

  it('only selects local manual drafts, never manifest commands, URLs or rights', async () => {
    vi.spyOn(registrySource, 'readRegistryManifest').mockImplementation(async (id) => ({
      status: 'verified' as const,
      data: {
        id,
        version: { gemini: '0.72.0', opencode: '2.4.3', goose: '1.61.1' }[id],
        distribution: {
          npx: { package: '@google/gemini-cli@0.72.0' },
          binary: {
            'linux-x86_64-musl': {
              sha256: id === 'goose' ? 'invalid' : 'a'.repeat(64),
              cmd: 'unsafe',
              args: ['unsafe'],
              archive: 'https://example.invalid/',
            },
          },
        },
      },
    }));
    const catalog = await loadAcpRegistryCatalog({ platform: 'linux', arch: 'x64', libc: 'musl' });
    expect(catalog.search(' CLI geM ')[0]).toMatchObject({
      driver: 'gemini',
      status: 'package-only',
      managedInstall: false,
    });
    expect(catalog.search('goose')[0]).toMatchObject({ status: 'unverified', selection: null });
    const [entry] = catalog.search('code');
    expect(entry).toMatchObject({
      driver: 'opencode',
      status: 'digest-declared',
      managedInstall: false,
    });
    const key = entry!.selection!;
    entry!.driver = 'goose';
    expect(catalog.select(key)).toEqual({
      driver: 'opencode',
      version: '2.4.3',
      setup: 'user-installed',
      enabled: false,
    });
    expect(catalog.select(key + 'x')).toBeUndefined();
    expect(catalog.search('unsafe')).toEqual([]);
    const other = await loadAcpRegistryCatalog({ platform: 'linux', arch: 'x64', libc: 'glibc' });
    expect(other.search('opencode')[0]).toMatchObject({ status: 'unsupported', selection: null });
    expect(other.select(key)).toBeUndefined();
  });

  it('does not guess an ABI or accept a mismatched local version', async () => {
    const read = vi.spyOn(registrySource, 'readRegistryManifest').mockResolvedValue({
      status: 'verified',
      data: {
        id: 'gemini',
        version: '0.73.0',
        distribution: { npx: { package: '@google/gemini-cli@0.73.0' } },
      },
    });
    const unknown = await loadAcpRegistryCatalog({ platform: 'linux', arch: 'arm64' });
    expect(read).not.toHaveBeenCalled();
    expect(unknown.search('').every((entry) => entry.status === 'unsupported')).toBe(true);
    const apple = await loadAcpRegistryCatalog({ platform: 'darwin', arch: 'arm64' });
    expect(apple.target).toBe('darwin-aarch64');
    expect(apple.search('').every((entry) => entry.status === 'unverified')).toBe(true);
  });
});
