import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalAgentStatusSchema } from '@memoflow/ai-contracts';
import { expect, it, vi } from 'vitest';
import * as wslSupport from './native-wsl';
import * as snapshot from './snapshot-cheap-check';
import type { LocalAgentConnection } from '@memoflow/ai-contracts';
import { DshSessionListing } from './provider-acp/dsh-session-listing';
import { AcpRegistryDriver, builtInAcpRegistryLaunch } from './provider-acp-registry/driver';
import {
  bridgeTransportToAgent,
  memoryStreamPair,
  type AcpTransportLike,
} from './__testing__/acp-replay';
import {
  LocalAgentError,
  LOCAL_AGENT_FAILURES,
  type LocalAgentFailureCode,
} from '../../shared/local-agent-error';
import { type NativeProcessOptions, NativeRpcTransport } from './native-rpc-transport';

const route = JSON.stringify(['ollama', 'gpt-oss:20b']);
const models = [
  {
    id: 'model',
    name: 'Model',
    type: 'select',
    currentValue: route,
    options: [
      { group: 'ollama', name: 'Ollama', options: [{ value: route, name: 'gpt-oss 20B' }] },
    ],
  },
];
const connection: LocalAgentConnection = {
  id: 'dsh',
  driver: 'dsh',
  name: 'DSH',
  executablePath: 'dsh',
  enabled: true,
  writeScopes: [],
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
};

class FakeAcp implements AcpTransportLike {
  readonly calls: Array<{ method: string; params: unknown }> = [];
  readonly sent: Array<{ id: number; result: unknown }> = [];
  readonly notifications: Array<{ method: string; params: unknown }> = [];
  closed = false;
  toolKind = 'fetch';
  onNotification?: (method: string, params: unknown) => void;
  onRequest?: (request: { id: number; method: string; params?: unknown }) => void;
  onFailure?: (error: never) => void;
  private finishPermission?: () => void;
  agentInfo: { name: string; version: string } | undefined = {
    name: 'DeepSeek Harness',
    version: '2.4.1',
  };

  constructor(readonly options: Partial<NativeProcessOptions> = {}) {}

  async request(method: string, params: unknown): Promise<unknown> {
    this.calls.push({ method, params });
    if (method === 'initialize')
      return {
        protocolVersion: 1,
        ...(this.agentInfo ? { agentInfo: this.agentInfo } : {}),
        agentCapabilities: {
          mcpCapabilities: { http: true },
          sessionCapabilities: { list: {}, close: {}, resume: {} },
        },
      };
    if (method === 'session/new') return { sessionId: 'dsh-native-1', configOptions: models };
    if (method === 'session/resume') return { configOptions: models };
    if (method === 'session/set_config_option') return { configOptions: models };
    if (method === 'session/close') return {};
    if (method === 'session/prompt') {
      this.onNotification?.('session/update', {
        sessionId: 'dsh-native-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          title: 'goal_search',
          status: 'in_progress',
        },
      });
      this.onRequest?.({
        id: 71,
        method: 'session/request_permission',
        params: {
          sessionId: 'dsh-native-1',
          toolCall: {
            toolCallId: 'call-1',
            title: 'goal_search',
            kind: this.toolKind,
            locations: [{ path: '/repo' }],
          },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      await new Promise<void>((resolve) => {
        this.finishPermission = resolve;
      });
      this.onNotification?.('session/update', {
        sessionId: 'dsh-native-1',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' },
      });
      this.onNotification?.('session/update', {
        sessionId: 'dsh-native-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'BYOA acceptance orchard-7341' },
        },
      });
      return { stopReason: 'end_turn' };
    }
    throw new Error(`Unexpected ACP method: ${method}`);
  }
  respond(id: number, result: unknown) {
    this.sent.push({ id, result });
    this.finishPermission?.();
  }
  notify(method: string, params: unknown) {
    this.notifications.push({ method, params });
  }
  rejectRequest() {
    throw new Error('Unexpected rejected ACP request');
  }
  async close() {
    this.closed = true;
  }
}

function sdkFactory(instances: FakeAcp[], configure?: (fake: FakeAcp) => void) {
  return () => {
    const pair = memoryStreamPair();
    const fake = new FakeAcp();
    configure?.(fake);
    instances.push(fake);
    bridgeTransportToAgent(fake, pair.agent);
    return pair.client;
  };
}

it('discovers DSH models through ACP without invoking inference', async () => {
  const instances: FakeAcp[] = [];
  const launch = builtInAcpRegistryLaunch(connection);
  expect(launch?.args).toEqual(['--profile', 'acp']);
  const driver = new AcpRegistryDriver(connection, '/tmp', sdkFactory(instances));
  expect(await driver.probe()).toMatchObject({
    status: 'ready',
    models: [{ id: route, name: 'gpt-oss 20B', provider: 'Ollama' }],
    version: '2.4.1',
    modelVisibilityContext: expect.stringMatching(/^mvc1:[0-9a-f]{64}$/),
  });
  expect(instances).toHaveLength(1);
  expect(instances[0].calls.map((call) => call.method)).toEqual([
    'initialize',
    'session/new',
    'session/close',
  ]);
});

it('does not present an ACP protocol version as the DSH executable version', async () => {
  const instances: FakeAcp[] = [];
  const driver = new AcpRegistryDriver(
    connection,
    '/tmp',
    sdkFactory(instances, (fake) => {
      fake.agentInfo = undefined;
    }),
  );
  const status = await driver.probe();
  expect(status.status).toBe('ready');
  expect(status).not.toHaveProperty('version');
});

it('sends a per-run MCP grant and can resume the same native DSH session', async () => {
  const instances: FakeAcp[] = [];
  const createDriver = () => new AcpRegistryDriver(connection, '/tmp', sdkFactory(instances));
  let nativeSessionId: string | undefined;
  let accountFingerprint: string | undefined;
  for (const token of ['first-token', 'rotated-token']) {
    const driver = createDriver();
    const result = [];
    for await (const event of driver.run({
      nativeSessionId,
      accountFingerprint,
      modelId: route,
      content: 'Search Goal orchard.',
      mcp: { url: 'http://127.0.0.1:19200/mcp', token },
    })) {
      result.push(event);
      if (event.type === 'session') {
        nativeSessionId = event.nativeSessionId;
        accountFingerprint = event.accountFingerprint;
      }
      if (event.type === 'request') {
        expect(event.request.title).toBe('goal_search');
        expect(event.request).toMatchObject({ scope: 'fetch · /repo', operation: 'other' });
        expect(
          driver.respond(event.request.requestId, { type: 'permission', decision: 'approve_once' }),
        ).toBe(true);
      }
    }
    expect(result).toContainEqual(
      expect.objectContaining({
        type: 'item.delta',
        delta: 'BYOA acceptance orchard-7341',
        kind: 'assistant_text',
        phase: 'unknown',
        channel: 'text',
      }),
    );
    expect(result).toContainEqual({
      type: 'activity',
      kind: 'tool',
      phase: 'unknown',
      ordinal: 0,
      toolCallId: 'call-1',
      label: 'goal_search',
      state: 'completed',
    });
    expect(result.at(-1)).toEqual({ type: 'completed' });
  }
  expect(nativeSessionId).toBe('dsh-native-1');
  expect(instances[0].calls.some((call) => call.method === 'session/new')).toBe(true);
  expect(instances[1].calls.some((call) => call.method === 'session/resume')).toBe(true);
  for (const [index, token] of ['first-token', 'rotated-token'].entries()) {
    const call = instances[index].calls.find((entry) =>
      ['session/new', 'session/resume'].includes(entry.method),
    );
    expect(call?.params).toMatchObject({
      mcpServers: [
        {
          name: 'memoflow',
          type: 'http',
          headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
        },
      ],
    });
    const sent = instances[index].sent[0] as {
      id: number;
      result: { outcome: { outcome: string; optionId?: string } };
    };
    expect(sent.id).toBe(71);
    expect(sent.result.outcome.outcome).toBe('selected');
    expect(['allow-once']).toContain(sent.result.outcome.optionId);
  }
});

it.each([
  ['429 Too Many Requests', 'LOCAL_AGENT_RATE_LIMITED'],
  ['insufficient_quota', 'LOCAL_AGENT_QUOTA_EXHAUSTED'],
  ['401 Unauthorized', 'LOCAL_AGENT_LOGIN_REQUIRED'],
  ['model_not_found', 'LOCAL_AGENT_MODEL_UNSUPPORTED'],
] as const)(
  'preserves a classified ACP prompt failure %s without exposing private diagnostics',
  async (diagnostic, code) => {
    const instances: FakeAcp[] = [];
    const driver = new AcpRegistryDriver(
      connection,
      '/tmp',
      sdkFactory(instances, (fake) => {
        const original = fake.request.bind(fake);
        fake.request = async (method, params) => {
          if (method === 'session/prompt') {
            fake.calls.push({ method, params });
            throw new Error(diagnostic);
          }
          return original(method, params);
        };
      }),
    );
    const observed: string[] = [];
    await expect(
      (async () => {
        for await (const event of driver.run({ content: 'A short turn', modelId: route })) {
          observed.push(event.type);
        }
      })(),
    ).rejects.toMatchObject({ code, message: LOCAL_AGENT_FAILURES[code] });
    expect(observed).toEqual(['session']);
  },
);

it('sanitizes an unclassified ACP prompt exception without leaking upstream text', async () => {
  const privateDiagnostic = 'PRIVATE_TOKEN_DO_NOT_EXPOSE account@example.test';
  const driver = new AcpRegistryDriver(
    connection,
    '/tmp',
    sdkFactory([], (fake) => {
      const original = fake.request.bind(fake);
      fake.request = async (method, params) => {
        if (method === 'session/prompt') throw new Error(privateDiagnostic);
        return original(method, params);
      };
    }),
  );
  await expect(
    (async () => {
      for await (const _event of driver.run({ content: 'A short turn', modelId: route })) {
        // No private errors are emitted as runtime events.
      }
    })(),
  ).rejects.toMatchObject({
    code: 'LOCAL_AGENT_UNAVAILABLE' satisfies LocalAgentFailureCode,
    message: LOCAL_AGENT_FAILURES.LOCAL_AGENT_UNAVAILABLE,
  });
});

it('refuses a model not present in DSH ACP catalog without submitting a prompt', async () => {
  const instances: FakeAcp[] = [];
  const driver = new AcpRegistryDriver(connection, '/tmp', sdkFactory(instances));
  await expect(
    (async () => {
      for await (const _event of driver.run({ content: 'Hello', modelId: 'anyrouter/unrelated' })) {
        // No prompt output should be produced.
      }
    })(),
  ).rejects.toMatchObject({ code: 'LOCAL_AGENT_MODEL_UNSUPPORTED' });
  expect(instances[0].calls.some((call) => call.method === 'session/prompt')).toBe(false);
});

it('refuses to resume DSH with a mismatched Profile identity', async () => {
  const instances: FakeAcp[] = [];
  const driver = new AcpRegistryDriver(connection, '/tmp', sdkFactory(instances));
  await expect(
    (async () => {
      for await (const _event of driver.run({
        content: 'Hello',
        modelId: route,
        nativeSessionId: 'dsh-native-1',
        accountFingerprint: 'old-profile-fingerprint',
      })) {
        // The old session ID must not be given to an Agent with a different identity.
      }
    })(),
  ).rejects.toMatchObject({ code: 'LOCAL_AGENT_SESSION_UNAVAILABLE' });
  expect(instances).toHaveLength(0);
});

it('refuses a model route that ACP did not actually select', async () => {
  const instances: FakeAcp[] = [];
  const desired = JSON.stringify(['ollama', 'gpt-oss:120b']);
  const driver = new AcpRegistryDriver(
    connection,
    '/tmp',
    sdkFactory(instances, (fake) => {
      fake.request = async (method, params) => {
        fake.calls.push({ method, params });
        if (method === 'initialize')
          return {
            protocolVersion: 1,
            agentCapabilities: {
              mcpCapabilities: { http: true },
              sessionCapabilities: { resume: {} },
            },
          };
        if (method === 'session/new' || method === 'session/set_config_option')
          return {
            ...(method === 'session/new' ? { sessionId: 'dsh-native-1' } : {}),
            configOptions: [
              {
                ...models[0],
                options: [
                  {
                    group: 'ollama',
                    name: 'Ollama',
                    options: [
                      { value: route, name: 'gpt-oss 20B' },
                      { value: desired, name: 'gpt-oss 120B' },
                    ],
                  },
                ],
              },
            ],
          };
        return {};
      };
    }),
  );
  await expect(
    (async () => {
      for await (const _event of driver.run({ content: 'Hello', modelId: desired })) {
        // Incorrect model selection must fail before inference.
      }
    })(),
  ).rejects.toMatchObject({ code: 'LOCAL_AGENT_MODEL_UNSUPPORTED' });
  expect(instances[0].calls.some((call) => call.method === 'session/set_config_option')).toBe(true);
  expect(instances[0].calls.some((call) => call.method === 'session/prompt')).toBe(false);
});

it('never turns a rejected ACP permission into a write grant', async () => {
  const instances: FakeAcp[] = [];
  const driver = new AcpRegistryDriver(connection, '/tmp', sdkFactory(instances));
  let permissionRequestId = '';
  for await (const event of driver.run({
    modelId: route,
    content: 'Only read the Goal',
    mcp: { url: 'http://127.0.0.1/mcp', token: 'ephemeral' },
  })) {
    if (event.type === 'request') {
      permissionRequestId = event.request.requestId;
      expect(driver.respond(permissionRequestId, { type: 'permission', decision: 'decline' })).toBe(
        true,
      );
    }
  }
  const sent = instances[0].sent[0] as {
    id: number;
    result: { outcome: { outcome: string; optionId?: string } };
  };
  expect(sent.id).toBe(71);
  expect(sent.result.outcome).toMatchObject({ outcome: 'selected', optionId: 'reject-once' });
  expect(
    driver.respond(permissionRequestId, { type: 'permission', decision: 'approve_once' }),
  ).toBe(false);
});

it.each([
  '',
  'ACP v1',
  '2.4.1\nprivate diagnostic',
  '2.4.1\u2028private diagnostic',
  'x'.repeat(500),
])('omits untrusted DSH version metadata %j without losing its catalog', async (version) => {
  const driver = new AcpRegistryDriver(
    connection,
    '/tmp',
    sdkFactory([], (fake) => {
      fake.agentInfo = { name: 'DeepSeek Harness', version };
    }),
  );
  const result = await driver.probe();
  expect(result).toMatchObject({ status: 'ready', models: [{ id: route }] });
  expect(result).not.toHaveProperty('version');
});

it.each([
  [
    '401 Unauthorized',
    'login_required',
    'Sign in using the Agent’s native login command, then refresh.',
  ],
  [
    'Native connection failed',
    'unavailable',
    'The local Agent is unavailable. Check its native configuration.',
  ],
])(
  'sanitizes dsh native RPC %s before publishing the status DTO',
  async (diagnostic, status, message) => {
    const privateDiagnostic = `${diagnostic} C:\\Users\\PRIVATE_HOME_FIXTURE PRIVATE_ACCOUNT_FIXTURE@example.test api_key=PRIVATE_KEY_FIXTURE`;
    const driver = new AcpRegistryDriver(
      { ...connection, homePath: '/tmp/private-home' },
      '/tmp',
      sdkFactory([], (fake) => {
        fake.request = async () => {
          throw new Error(privateDiagnostic);
        };
      }),
    );
    const result = await driver.probe();
    expect(LocalAgentStatusSchema.parse(result)).toEqual({ status, message });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_');
  },
);

it.each([
  ['edit', 'edit'],
  ['execute', 'command'],
  ['read', 'other'],
] as const)('marks ACP %s permission requests as %s', async (kind, operation) => {
  const instances: FakeAcp[] = [];
  const driver = new AcpRegistryDriver(
    connection,
    '/tmp',
    sdkFactory(instances, (fake) => {
      fake.toolKind = kind;
    }),
  );
  for await (const event of driver.run({ modelId: route, content: 'Inspect' })) {
    if (event.type === 'request') {
      expect(event.request).toMatchObject({ operation });
      driver.respond(event.request.requestId, { type: 'permission', decision: 'approve_once' });
    }
  }
});

it('lists WSL metadata with the same distro and Linux workspace instead of Windows paths', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mf-dsh-wsl-list-'));
  const target = { distribution: 'Fixture-Distro', cwd: '/mnt/d/work', home: '/home/fixture/.dsh' };
  const saved = {
    ...connection,
    executablePath: '/home/fixture/bin/dsh',
    homePath: target.home,
    wslDistribution: target.distribution,
  };
  const selection = {
    connectionId: saved.id,
    revision: saved.revision,
    createdAt: saved.createdAt,
  };
  try {
    const resolve = vi.spyOn(wslSupport, 'resolveWslTarget').mockResolvedValue(target);
    vi.spyOn(wslSupport, 'wslHostFile').mockReturnValue(cwd);
    vi.spyOn(snapshot, 'resolveEffectiveExecutable').mockReturnValue(process.execPath);
    vi.spyOn(snapshot, 'nativeExecutableSignature').mockReturnValue('fixture');
    const instances: FakeAcp[] = [];
    const listing = new DshSessionListing(
      async () => ({ owner: 'owner', connection: saved, cwd }),
      (options) => {
        const fake = new FakeAcp(options);
        instances.push(fake);
        const request = fake.request.bind(fake);
        fake.request = async (method, params) => {
          if (method !== 'session/list') return request(method, params);
          fake.calls.push({ method, params });
          return {
            sessions: [
              { sessionId: 'linux-session', cwd: target.cwd },
              { sessionId: 'windows-session', cwd },
            ],
          };
        };
        return fake as unknown as NativeRpcTransport;
      },
    );
    const result = await listing.list(selection);
    expect(resolve).toHaveBeenCalledWith(saved, cwd);
    expect(instances[0]?.options).toMatchObject({
      wsl: target,
      cwd,
      executable: saved.executablePath,
    });
    expect(instances[0]?.calls[1]).toEqual({ method: 'session/list', params: { cwd: target.cwd } });
    expect(result).toMatchObject({ status: 'available', sessions: [{ key: expect.any(String) }] });
    expect(instances[0]?.closed).toBe(true);
  } finally {
    vi.restoreAllMocks();
    await rm(cwd, { recursive: true, force: true });
  }
});

it('only lists local ACP sessions on demand and never publishes native identifiers or provider text', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'mf-session-list-'));
  try {
    const saved = { ...connection, executablePath: process.execPath, homePath: cwd };
    const instances: FakeAcp[] = [];
    let owner = 'profile';
    let mode = 'supported';
    const open = () =>
      new DshSessionListing(
        async () => ({ owner, connection: saved, cwd }),
        (options) => {
          const fake = new FakeAcp(options);
          instances.push(fake);
          const request = fake.request.bind(fake);
          fake.request = async (method, params) => {
            if (method === 'initialize' && mode === 'unsupported') {
              fake.calls.push({ method, params });
              return {
                protocolVersion: 1,
                agentCapabilities: { sessionCapabilities: { resume: {} } },
              };
            }
            if (method !== 'session/list') return request(method, params);
            fake.calls.push({ method, params });
            if (mode === 'drift') owner = 'other';
            if (mode === 'identity')
              await writeFile(join(cwd, 'cordis.patch.yml'), 'changed: true');
            if (mode === 'revision') saved.revision++;
            if (mode === 'home') saved.homePath = tmpdir();
            if (mode === 'close') listing.cancel();
            return {
              sessions: [
                {
                  sessionId: 'native-secret',
                  cwd,
                  title: 'token-secret',
                  updatedAt: '2026-01-02T03:04:05Z',
                  _meta: { reasoning: 'hidden' },
                },
                { sessionId: 'foreign', cwd: join(cwd, 'other') },
              ],
            };
          };
          return fake as unknown as NativeRpcTransport;
        },
      );
    const selection = {
      connectionId: saved.id,
      revision: saved.revision,
      createdAt: saved.createdAt,
    };
    let listing = open();
    expect(instances).toHaveLength(0);
    expect(await listing.list(selection)).toEqual({
      status: 'available',
      sessions: [
        {
          key: expect.stringMatching(/^[a-f0-9]{64}$/),
          updatedAt: Date.parse('2026-01-02T03:04:05Z'),
        },
      ],
      hasMore: false,
    });
    expect(instances[0]?.calls.map((call) => call.method)).toEqual(['initialize', 'session/list']);
    expect(instances[0]?.calls[1]?.params).toEqual({ cwd });
    expect(instances[0]?.closed).toBe(true);
    mode = 'unsupported';
    expect(await open().list(selection)).toEqual({ status: 'unsupported' });
    expect(instances[1]?.calls.map((call) => call.method)).toEqual(['initialize']);
    mode = 'drift';
    await expect(open().list(selection)).rejects.toThrow();
    expect(instances[2]?.closed).toBe(true);
    mode = 'close';
    listing = open();
    await expect(listing.list(selection)).rejects.toThrow();
    expect(instances[3]?.closed).toBe(true);
    mode = 'identity';
    await expect(open().list(selection)).rejects.toThrow();
    mode = 'home';
    await expect(open().list(selection)).rejects.toThrow();
    saved.homePath = cwd;
    mode = 'revision';
    await expect(open().list(selection)).rejects.toThrow();
    saved.revision = selection.revision;
    saved.driver = 'codex';
    expect(await open().list(selection)).toEqual({ status: 'unsupported' });
    expect(instances).toHaveLength(7);
    saved.driver = 'dsh';
    saved.revision++;
    await expect(open().list(selection)).rejects.toThrow();
    expect(instances).toHaveLength(7);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it('drops a failing external MCP server from ACP session startup and reports a failed MCP activity', async () => {
  const instances: FakeAcp[] = [];
  const driver = new AcpRegistryDriver(
    connection,
    '/tmp',
    sdkFactory(instances, (fake) => {
      const original = fake.request.bind(fake);
      fake.request = async (method, params) => {
        if (method === 'session/new') {
          fake.calls.push({ method, params });
          const servers = (params as { mcpServers?: Array<{ name?: string }> })?.mcpServers ?? [];
          if (servers.some((server) => server.name === 'broken-mcp')) {
            throw new Error(
              'mcp-client(broken-mcp): initial connection or tool synchronization failed (401 Unauthorized)',
            );
          }
          return { sessionId: 'dsh-native-fallback', configOptions: models };
        }
        if (method === 'session/prompt') {
          fake.calls.push({ method, params });
          return { stopReason: 'end_turn' };
        }
        return original(method, params);
      };
    }),
  );
  const events = [];
  for await (const event of driver.run({
    modelId: route,
    content: 'return 1',
    mcp: { url: 'http://127.0.0.1:19200/mcp', token: 'memoflow-token' },
    sessionTools: {
      servers: [
        {
          name: 'broken-mcp',
          transport: {
            type: 'http',
            url: 'https://example.invalid/mcp',
            headers: [],
          },
        },
      ],
      disabledSkills: [],
      fingerprint: 'fp-broken-mcp',
    },
  })) {
    events.push(event);
  }
  const sessionNewCalls = instances[0]?.calls.filter((call) => call.method === 'session/new') ?? [];
  expect(sessionNewCalls).toHaveLength(2);
  expect(
    (sessionNewCalls[0]?.params as { mcpServers?: Array<{ name: string }> })?.mcpServers?.map(
      (server) => server.name,
    ),
  ).toEqual(['memoflow', 'broken-mcp']);
  expect(
    (sessionNewCalls[1]?.params as { mcpServers?: Array<{ name: string }> })?.mcpServers?.map(
      (server) => server.name,
    ),
  ).toEqual(['memoflow']);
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
