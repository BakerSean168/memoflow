import { afterEach, describe, expect, it, vi } from 'vitest';
import * as registrySource from './registry-source';
import { loadAcpRegistryCatalog } from './registry-catalog';
import type { NativeAgentEvent } from '../native-events';
import { AcpRegistryDriver } from './driver';
import {
  connectionFor,
  drive,
  emptyAgentRecord,
  fakeAcpAgent,
  loadAcpTrace,
  memoryStreamPair,
  normalizedSequence,
  policyFor,
  type AcpTrace,
  type AcpTraceMeta,
} from '../__testing__/acp-replay';
import { probeAcpProvider } from './probe';

/**
 * Per-provider differential acceptance aligned to the upstream T3 baseline
 * 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5. The unified provider-acp-registry
 * driver consumes the same sanitized ACP trace through the official SDK stream;
 * assertions mirror upstream wire ordering and item normalization.
 *
 * The traces are constructed, not recorded: they prove protocol normalization,
 * session/probe semantics and MCP injection isolation, not a live provider turn.
 */

function runInput(trace: AcpTrace) {
  return {
    modelId: trace.meta.model,
    ...(trace.meta.modelOptions ? { modelOptions: trace.meta.modelOptions } : {}),
    ...(trace.meta.runtimeMode ? { runtimeMode: trace.meta.runtimeMode } : {}),
  };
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
  it('replays the upstream trace through the unified SDK engine', async () => {
    const trace = loadAcpTrace(fixture);
    const events = await portRun(trace, kind);

    expect(events.length).toBeGreaterThan(3);
    expect(JSON.stringify(events)).not.toContain('/tmp/');
    expect(JSON.stringify(events)).not.toContain(`${kind}-session`);
    expect(
      normalizedSequence(events).some(
        (entry) => entry.type === 'item.started' && entry.kind === 'assistant_text',
      ),
    ).toBe(true);
  });

  it('assigns deterministic turn-scoped identities', async () => {
    const trace = loadAcpTrace(fixture);
    const events = await portRun(trace, kind);
    const portItems = items(events);

    expect(portItems.every((item) => item.turnId?.startsWith('acp:'))).toBe(true);
    expect(portItems.every((item) => /^acp:.+:text:\d+$|^acp-tool:.+$/u.test(item.itemId))).toBe(
      true,
    );
  });

  it('drops raw thought chunks', async () => {
    const trace = loadAcpTrace(fixture);
    const events = await portRun(trace, kind);
    expect(JSON.stringify(events)).not.toContain('private chain of thought');
  });

  it('prompts with the advertised model and applies the requested effort', async () => {
    const trace = loadAcpTrace(fixture);
    const pair = memoryStreamPair();
    const record = emptyAgentRecord();
    const driver = new AcpRegistryDriver(connectionFor(kind), '/offline', () => pair.client);
    fakeAcpAgent(trace, pair.agent, record);
    await drive(driver, runInput(trace), policyFor(trace));
    expect(record.calls).toContain('session/prompt');
    if (trace.meta.modelOptions?.reasoningEffort)
      expect(record.calls).toContain('session/set_config_option');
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
    expect(record.permissionResponses).toEqual([
      { outcome: { outcome: 'selected', optionId: allowAlways?.optionId } },
    ]);
    expect(allowAlways?.optionId).not.toBe(allowOnce?.optionId);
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
    expect(record.callsWithParams).toContainEqual({
      method: 'session/set_mode',
      params: expect.objectContaining({ modeId: 'yolo' }),
    });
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

describe('upstream oracle: session start/resume and MCP injection isolation', () => {
  it('starts a new session and resumes the bound native session over session/resume', async () => {
    const trace = baseTrace({
      capabilities: {
        mcpCapabilities: { http: true },
        promptCapabilities: { image: false },
        sessionCapabilities: { resume: {}, close: {} },
      },
    });
    const startPair = memoryStreamPair();
    const startRecord = emptyAgentRecord();
    const startDriver = new AcpRegistryDriver(
      connectionFor('gemini'),
      '/offline',
      () => startPair.client,
    );
    fakeAcpAgent(trace, startPair.agent, startRecord);
    const started = await drive(startDriver, { modelId: trace.meta.model }, policyFor(trace));
    expect(startRecord.calls).toContain('session/new');
    expect(startRecord.calls).not.toContain('session/resume');
    const session = started.find((event) => event.type === 'session');
    if (session?.type !== 'session') throw new Error('expected native session');
    expect(session.nativeSessionId).toBe('offline-session');

    const resumePair = memoryStreamPair();
    const resumeRecord = emptyAgentRecord();
    const resumeDriver = new AcpRegistryDriver(
      connectionFor('gemini'),
      '/offline',
      () => resumePair.client,
    );
    fakeAcpAgent(trace, resumePair.agent, resumeRecord);
    await drive(
      resumeDriver,
      {
        modelId: trace.meta.model,
        nativeSessionId: session.nativeSessionId,
        accountFingerprint: session.accountFingerprint,
      },
      policyFor(trace),
    );
    expect(resumeRecord.calls).toContain('session/resume');
    expect(resumeRecord.calls).not.toContain('session/new');
    expect(resumeRecord.callsWithParams[1]).toMatchObject({
      method: 'session/resume',
      params: { sessionId: 'offline-session', cwd: '/offline' },
    });
  });

  it('refuses resume when the Agent does not advertise session/resume', async () => {
    const trace = baseTrace({ capabilities: { mcpCapabilities: { http: true } } });
    const pair = memoryStreamPair();
    const record = emptyAgentRecord();
    const driver = new AcpRegistryDriver(connectionFor('gemini'), '/offline', () => pair.client);
    fakeAcpAgent(trace, pair.agent, record);
    await expect(
      drive(
        driver,
        { modelId: trace.meta.model, nativeSessionId: 'offline-session' },
        policyFor(trace),
      ),
    ).rejects.toMatchObject({ code: 'LOCAL_AGENT_SESSION_UNAVAILABLE' });
    expect(record.calls).not.toContain('session/resume');
    expect(record.calls).not.toContain('session/prompt');
  });

  it('drops a failing external MCP on session/new, keeps memoflow, and reports a failed activity', async () => {
    const trace = baseTrace();
    const pair = memoryStreamPair();
    const record = emptyAgentRecord();
    const driver = new AcpRegistryDriver(connectionFor('gemini'), '/offline', () => pair.client);
    fakeAcpAgent(trace, pair.agent, record, { failMcpServers: ['broken-mcp'] });
    const events = await drive(
      driver,
      {
        modelId: trace.meta.model,
        mcp: { url: 'http://127.0.0.1:47821/mcp', token: 'offline-token' },
        sessionTools: {
          servers: [
            {
              name: 'broken-mcp',
              transport: { type: 'http', url: 'https://example.invalid/mcp', headers: [] },
            },
            {
              name: 'healthy-mcp',
              transport: {
                type: 'http',
                url: 'https://healthy.invalid/mcp',
                headers: [{ name: 'X-Key', value: 'offline' }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: 'fp-broken-mcp',
        },
      },
      policyFor(trace),
    );
    const sessions = record.callsWithParams.filter((call) => call.method === 'session/new');
    expect(sessions).toHaveLength(2);
    expect(
      (sessions[0]?.params as { mcpServers: { name: string }[] }).mcpServers.map(
        (server) => server.name,
      ),
    ).toEqual(['memoflow', 'broken-mcp', 'healthy-mcp']);
    expect(
      (sessions[1]?.params as { mcpServers: { name: string }[] }).mcpServers.map(
        (server) => server.name,
      ),
    ).toEqual(['memoflow', 'healthy-mcp']);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'activity',
        toolCallId: 'mcp-startup:broken-mcp',
        label: 'mcp:broken-mcp',
        state: 'failed',
      }),
    );
    expect(events.at(-1)).toEqual({ type: 'completed' });
  });

  it('does not drop the host memoflow MCP server when its startup fails', async () => {
    const trace = baseTrace();
    const pair = memoryStreamPair();
    const record = emptyAgentRecord();
    const driver = new AcpRegistryDriver(connectionFor('gemini'), '/offline', () => pair.client);
    fakeAcpAgent(trace, pair.agent, record, {
      failMcpServers: ['memoflow'],
      mcpFailureDetail: 'mcp-client(memoflow): initial connection failed',
    });
    await expect(
      drive(
        driver,
        {
          modelId: trace.meta.model,
          mcp: { url: 'http://127.0.0.1:47821/mcp', token: 'offline-token' },
        },
        policyFor(trace),
      ),
    ).rejects.toMatchObject({ code: 'LOCAL_AGENT_UNAVAILABLE' });
    expect(record.calls.filter((call) => call === 'session/new')).toHaveLength(1);
    expect(record.calls).not.toContain('session/prompt');
  });
});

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
