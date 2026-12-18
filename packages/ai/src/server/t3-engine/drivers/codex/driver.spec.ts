import { driverEvents } from '../../provider-core/driver';
import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LocalAgentStatusSchema } from '@memoflow/ai-contracts';
import { AIChannels, AIStreamChannels } from '@memoflow/desktop-contracts';
import {
  createNativeAgentFlowFixture,
  type NativeProbeFailure,
} from '../../../../testing/native-agent-flow';
import type { LocalAgentConnection } from '@memoflow/ai-contracts';
import { NativeRpcTransport } from '../../native-rpc-transport';
import { CodexDriver } from './driver';

type NativeFlowFixture = ReturnType<typeof createNativeAgentFlowFixture>;

async function probeDefaultDriver(flow: NativeFlowFixture) {
  const result = await flow.ipc.invoke(AIChannels.LOCAL_AGENT, {
    action: 'probe_default',
    driver: 'codex',
  });
  if (!result.ok) throw result.error;
  return LocalAgentStatusSchema.parse(result.data);
}

function subscribeCatalog(
  flow: NativeFlowFixture,
  listener: (change: { key: string; status: unknown }) => void,
): () => void {
  const bridge = flow.ipc.getBridge?.() as
    | {
        on(channel: string, cb: (...args: unknown[]) => void): void;
        off(channel: string, cb: (...args: unknown[]) => void): void;
      }
    | undefined;
  if (!bridge) return () => undefined;
  const handler = (payload: unknown) => {
    const change = payload as { key: string; status: unknown };
    if (change && typeof change.key === 'string') listener(change);
  };
  bridge.on(AIStreamChannels.LOCAL_AGENT_CATALOG, handler);
  return () => bridge.off(AIStreamChannels.LOCAL_AGENT_CATALOG, handler);
}

const connection: LocalAgentConnection = {
  id: 'connection',
  driver: 'codex',
  name: 'Codex',
  executablePath: '/fake/codex',
  enabled: true,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  writeScopes: [],
};
function driver(extra = '', config: LocalAgentConnection = connection) {
  const script = `
    const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
    let initialized = false;
    require('readline').createInterface({input: process.stdin}).on('line', line => {
      const frame = JSON.parse(line);
      const reply = result => send({id: frame.id, result});
      ${extra}
      if (frame.method === 'initialize') { initialized = true; reply({userAgent:'test'}); }
      else if (frame.method === 'initialized') {}
      else if (!initialized) process.exit(9);
      else if (frame.method === 'account/read') reply({account:{type:'chatgpt',email:'fixture@example.test',planType:'team'},requiresOpenaiAuth:true});
      else if (frame.method === 'model/list') reply({data:[{id:'model',model:'model',displayName:'Fixture'}],nextCursor:null});
      else if (frame.method === 'thread/start' || frame.method === 'thread/resume') {
        if (frame.params.config['mcp_servers.memoflow'].http_headers.Authorization !== 'Bearer fixture') process.exit(8);
        reply({thread:{id:frame.params.threadId || 'native-1'}});
      }
      else if (frame.method === 'turn/start') {
        reply({turn:{id:'turn-1'}});
        send({method:'turn/started',params:{threadId:'native-1',turn:{id:'turn-1'}}});
        send({method:'item/agentMessage/delta',params:{threadId:'native-1',turnId:'turn-1',itemId:'msg',delta:'Hello'}});
        send({id:900,method:'item/commandExecution/requestApproval',params:{threadId:'native-1',turnId:'turn-1',itemId:'cmd',command:'pwd',reason:'Inspect cwd',grantRoot:'/repo'}});
      }
      else if (frame.id === 900 && frame.result) {
        send({method:'serverRequest/resolved',params:{threadId:'native-1',requestId:900}});
        send({method:'turn/completed',params:{threadId:'native-1',turn:{id:'turn-1',status:frame.result.decision === 'accept' ? 'completed' : 'interrupted'}}});
      }
    });
  `;
  return new CodexDriver(
    config,
    process.cwd(),
    (options) =>
      new NativeRpcTransport({
        ...options,
        executable: process.execPath,
        args: ['-e', script],
        requestTimeoutMs: 1000,
      }),
  );
}

/**
 * Replays the P0 native research-run fixture through the real child-process
 * transport, so item identity/order comes from the recorded frame shapes rather
 * than a hand-authored subset.
 */
function fixtureDriver(fixture = 'codex-native-research-run.ndjson') {
  const fixturePath = fileURLToPath(new URL(`../../__fixtures__/${fixture}`, import.meta.url));
  const script = `
    const fs = require('fs');
    const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
    const frames = fs.readFileSync(${JSON.stringify(fixturePath)}, 'utf8').trim().split('\\n')
      .map(JSON.parse).filter(entry => entry.type === 'emit_inbound').map(entry => entry.frame);
    const threadId = frames.find(f => f.method === 'turn/started')?.params.threadId ?? '0190aaaa-0000-7000-8000-000000000001';
    const turnId = frames.find(f => f.method === 'turn/started')?.params.turn.id ?? '0190aaaa-0000-7000-8000-000000000101';
    let initialized = false;
    require('readline').createInterface({input: process.stdin}).on('line', line => {
      const frame = JSON.parse(line);
      const reply = result => send({id: frame.id, result});
      if (frame.method === 'initialize') { initialized = true; reply({userAgent:'test'}); }
      else if (frame.method === 'initialized') {}
      else if (!initialized) process.exit(9);
      else if (frame.method === 'account/read') reply({account:{type:'chatgpt',email:'fixture@example.test',planType:'team'},requiresOpenaiAuth:true});
      else if (frame.method === 'model/list') reply({data:[{id:'model',model:'model',displayName:'Fixture'}],nextCursor:null});
      else if (frame.method === 'thread/start' || frame.method === 'thread/resume') reply({thread:{id:threadId}});
      else if (frame.method === 'turn/start') {
        reply({turn:{id:turnId}});
        for (const item of frames) {
          if (item.id !== undefined && ('result' in item || 'error' in item)) continue;
          send(item);
        }
      }
    });
  `;
  return new CodexDriver(
    connection,
    process.cwd(),
    (options) =>
      new NativeRpcTransport({
        ...options,
        executable: process.execPath,
        args: ['-e', script],
        requestTimeoutMs: 1000,
      }),
  );
}

describe('Codex native driver', () => {
  it('replays the byte-identical upstream web_search transcript through the production driver', async () => {
    const native = fixtureDriver('t3-original-web-search.ndjson');
    const events = [];
    for await (const event of native.run({
      modelId: 'model',
      content: 'Search public sources.',
      mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
    }))
      events.push(event);
    expect(
      events.some((event) => event.type === 'item.completed' && event.item.kind === 'web_search'),
    ).toBe(true);
    expect(events.some((event) => event.type === 'completed')).toBe(true);
  });

  // T3 Code 59c38681, CodexAdapterV2.test.ts:7362. Public summary only.
  // Known P1 baseline differences tracked in #1165; unexpected success must fail.
  it.fails.each(['interrupted'] as const)(
    'retains Codex reasoning parts when the turn is %s',
    async (status) => {
      const reference = JSON.parse(
        await readFile(
          new URL(`../../__fixtures__/reasoning-${status}.json`, import.meta.url),
          'utf8',
        ),
      );
      const native = fixtureDriver(`t3-reasoning-${status}.ndjson`);
      const latest = new Map<string, { text: string; ordinal: number; status: string }>();
      let commandOrdinal: number | undefined;
      for await (const event of native.run({
        modelId: 'model',
        content: 'Explain the check.',
        mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
      })) {
        if (event.type === 'item.completed' && event.item.kind === 'command')
          commandOrdinal = event.item.ordinal;
        if (event.type === 'item.started' && event.item.kind === 'reasoning_summary') {
          latest.set(event.item.itemId, {
            text: event.item.text ?? '',
            ordinal: event.item.ordinal,
            status: event.item.status,
          });
        } else if (event.type === 'item.delta' && event.kind === 'reasoning_summary') {
          const previous = latest.get(event.itemId);
          latest.set(event.itemId, {
            text: (previous?.text ?? '') + event.delta,
            ordinal: event.ordinal,
            status: 'inProgress',
          });
        } else if (event.type === 'item.completed' && event.item.kind === 'reasoning_summary') {
          latest.set(event.item.itemId, {
            text: event.item.text ?? '',
            ordinal: event.item.ordinal,
            status: event.item.status,
          });
        }
      }
      // Public part boundaries, authoritative completion text and terminal state
      // must match the independently executed upstream, including interrupted turns.
      expect
        .soft([...latest.values()].map((item) => ({ text: item.text, status: item.status })))
        .toEqual(
          reference.items.map((item: { text: string; status: string }) => ({
            text: item.text,
            status: item.status,
          })),
        );
      expect.soft(latest.size).toBe(reference.items.length);
      expect(new Set([...latest.values()].map((item) => item.ordinal)).size).toBe(latest.size);
      expect(commandOrdinal).toBeDefined();
      expect([...latest.values()].slice(0, 2).every((item) => item.ordinal < commandOrdinal!)).toBe(
        true,
      );
    },
  );

  it.each([
    ['spawn', 'not_installed', 'The configured Agent executable could not be started.', undefined],
    [
      'stderr',
      'unavailable',
      'The local Agent is unavailable. Check its native configuration.',
      undefined,
    ],
    ['rpc', 'unavailable', 'The local Agent is unavailable. Check its native configuration.', 503],
    [
      'rpc',
      'unavailable',
      'The local Agent is unavailable. Check its native configuration.',
      -32603,
    ],
    [
      'rpc',
      'unavailable',
      'The local Agent returned an unsupported or invalid protocol message.',
      -32602,
    ],
  ] as const)(
    'publishes only sanitized %s/%s probe diagnostics',
    async (kind, status, message, code) => {
      const directory = await mkdtemp(join(tmpdir(), 'memoflow-probe-privacy-'));
      vi.stubEnv('CODEX_HOME', directory);
      const flow = createNativeAgentFlowFixture(directory);
      const logs = (['debug', 'info', 'log', 'warn', 'error'] as const).map((method) =>
        vi.spyOn(console, method).mockImplementation(() => {}),
      );
      try {
        flow.setProbeFailure({
          kind,
          ...(code === undefined ? {} : { code }),
          message:
            'Native startup or RPC failed PRIVATE_STDERR_FIXTURE C:\\\\Users\\\\PRIVATE_HOME_FIXTURE user@PRIVATE_ACCOUNT_FIXTURE.test api_key=PRIVATE_KEY_FIXTURE',
        } as NativeProbeFailure);
        const result = await probeDefaultDriver(flow);
        expect(LocalAgentStatusSchema.parse(result)).toEqual({ status, message });
        expect(JSON.stringify(result)).not.toContain('PRIVATE_');
        expect(JSON.stringify(logs.flatMap((log) => log.mock.calls))).not.toContain('PRIVATE_');
        expect(flow.requests.some(([method]) => method === 'turn/start')).toBe(false);
      } finally {
        await flow.close();
        logs.forEach((log) => log.mockRestore());
        vi.unstubAllEnvs();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('publishes a content-only catalog change through the native fixture bridge', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'memoflow-catalog-event-'));
    vi.stubEnv('CODEX_HOME', directory);
    const flow = createNativeAgentFlowFixture(directory);
    const changes: Array<{ key: string; status: unknown }> = [];
    const unsubscribe = subscribeCatalog(flow, (change) => changes.push(change));
    try {
      const result = await probeDefaultDriver(flow);
      expect(result.status).toBe('ready');
      expect(changes).toHaveLength(1);
      expect(changes[0]).toMatchObject({
        key: 'implicit:codex',
        status: { status: 'ready', models: [{ id: 'fixture-model' }] },
      });
      expect(changes[0].status).not.toHaveProperty('account');
      expect(changes[0].status).not.toHaveProperty('lastExecutionFailure');
      unsubscribe();
      await probeDefaultDriver(flow);
      expect(changes).toHaveLength(1);
    } finally {
      await flow.close();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reports a valid failed turn as unavailable instead of protocol corruption', async () => {
    const native = driver(`if (frame.method === 'turn/start') {
      reply({turn:{id:'turn-1'}});
      setTimeout(() => send({method:'turn/completed',params:{threadId:'native-1',turn:{id:'turn-1',status:'failed'}}}),10);
      return;
    }`);
    const run = native.run({
      modelId: 'model',
      content: 'Hi',
      mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
    });
    await run.next();
    await expect(run.next()).rejects.toMatchObject({ code: 'LOCAL_AGENT_UNAVAILABLE' });
  });
  it('classifies a native turn/start JSON-RPC 429 without exposing raw diagnostics', async () => {
    const native = driver(`if(frame.method === 'turn/start') {
      send({id:frame.id,error:{code:429,message:'Upstream rate limit with internal account details'}});
      return;
    }`);
    const run = native.run({
      modelId: 'model',
      content: 'Hi',
      mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
    });
    await expect(run.next()).resolves.toMatchObject({ value: { type: 'session' } });
    await expect(run.next()).rejects.toMatchObject({ code: 'LOCAL_AGENT_RATE_LIMITED' });
  });

  it('classifies a failed native turn quota exhaustion with a sanitized public error', async () => {
    const native = driver(`if(frame.method === 'turn/start') {
      reply({turn:{id:'turn-1'}});
      setTimeout(() => send({method:'turn/completed',params:{
        threadId:'native-1',turn:{id:'turn-1',status:'failed',
          error:{message:'insufficient_quota: internal diagnostic details'}}}}),10);
      return;
    }`);
    const run = native.run({
      modelId: 'model',
      content: 'Hi',
      mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
    });
    await expect(run.next()).resolves.toMatchObject({ value: { type: 'session' } });
    await expect(run.next()).rejects.toMatchObject({ code: 'LOCAL_AGENT_QUOTA_EXHAUSTED' });
  });

  it.each([
    ['approval-required', 'on-request', 'read-only', 'readOnly'],
    ['auto-accept-edits', 'on-request', 'workspace-write', 'workspaceWrite'],
    ['full-access', 'never', 'danger-full-access', 'dangerFullAccess'],
  ] as const)(
    'maps %s on both thread/start and turn/start',
    async (runtimeMode, approvalPolicy, sandbox, sandboxType) => {
      const native = driver(`
      if (frame.method === 'thread/start' || frame.method === 'turn/start') {
        const p = frame.params;
        if (p.approvalPolicy !== '${approvalPolicy}' || p.approvalsReviewer !== 'user') process.exit(11);
        if (frame.method === 'thread/start' && p.sandbox !== '${sandbox}') process.exit(12);
        if (frame.method === 'turn/start' && p.sandboxPolicy.type !== '${sandboxType}') process.exit(13);
      }
    `);
      const events = [];
      for await (const event of native.run({
        runtimeMode,
        modelId: 'model',
        content: 'Hi',
        mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
      })) {
        events.push(event);
        if (event.type === 'request')
          native.respond(event.request.requestId, { type: 'permission', decision: 'approve_once' });
      }
      expect(events.at(-1)).toEqual({ type: 'completed' });
    },
  );

  it('queries native account and catalog without starting inference', async () => {
    expect(await driver().probe()).toMatchObject({
      status: 'ready',
      models: [{ id: 'model', name: 'Fixture' }],
    });
    expect(
      await driver(
        `if(frame.method === 'account/read'){reply({account:null,requiresOpenaiAuth:true});return;}`,
      ).probe(),
    ).toMatchObject({ status: 'login_required' });
  });

  it('reports only the actual Codex CLI version from initialize.userAgent', async () => {
    const native = driver(`if(frame.method === 'initialize') {
      initialized = true;
      reply({userAgent:'codex/0.154.0 (Windows; x86_64)'});
      return;
    }`);
    expect(await native.probe()).toMatchObject({
      status: 'ready',
      version: '0.154.0',
      models: [{ id: 'model', name: 'Fixture' }],
    });
    // Unknown or untrusted handshake text is not a CLI version.
    expect(await driver().probe()).not.toHaveProperty('version');
  });

  it('projects the live catalog effort and service-tier metadata without guessing options', async () => {
    const native = driver(`if(frame.method === 'model/list') {
      reply({data:[{id:'model',model:'model',displayName:'Fixture',
        supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'super-high'}],
        defaultReasoningEffort:'low',
        serviceTiers:[{id:'priority',name:'Fast'}],defaultServiceTier:'priority'}],nextCursor:null});return;
    }`);
    expect(await native.probe()).toMatchObject({
      status: 'ready',
      models: [
        {
          id: 'model',
          reasoningEfforts: ['low', 'super-high'],
          defaultReasoningEffort: 'low',
          serviceTiers: [{ id: 'priority', name: 'Fast' }],
          defaultServiceTier: 'priority',
        },
      ],
    });
  });

  it('labels Codex MCP tool activity with the bare tool name and never with its arguments', async () => {
    const native = driver(`if(frame.method === 'turn/start') {
      reply({turn:{id:'turn-1'}});
      send({method:'turn/started',params:{threadId:'native-1',turn:{id:'turn-1'}}});
      send({method:'item/started',params:{threadId:'native-1',turnId:'turn-1',item:{id:'mcp-1',type:'mcpToolCall',server:'memoflow',tool:'goal_search',status:'inProgress',arguments:{query:'secret'}}}});
      send({method:'item/completed',params:{threadId:'native-1',turnId:'turn-1',item:{id:'mcp-1',type:'mcpToolCall',server:'memoflow',tool:'goal_search',status:'completed'}}});
      send({method:'item/started',params:{threadId:'native-1',turnId:'turn-1',item:{id:'mcp-2',type:'mcpToolCall',server:'memoflow',tool:'search for my secret plan',status:'inProgress'}}});
      send({method:'item/started',params:{threadId:'native-1',turnId:'turn-1',item:{id:'cmd-1',type:'commandExecution',command:'pwd',status:'inProgress'}}});
      send({method:'turn/completed',params:{threadId:'native-1',turn:{id:'turn-1',status:'completed'}}});
      return;
    }`);
    const events = [];
    for await (const event of native.run({
      modelId: 'model',
      content: 'Hi',
      mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
    }))
      events.push(event);
    expect(events.filter((event) => event.type === 'activity')).toEqual([
      {
        type: 'activity',
        toolCallId: 'mcp-1',
        label: 'goal_search',
        state: 'running',
        kind: 'mcp_tool',
        phase: 'unknown',
        ordinal: 0,
        detail: { kind: 'tool', name: 'goal_search' },
      },
      {
        type: 'activity',
        toolCallId: 'mcp-1',
        label: 'goal_search',
        state: 'completed',
        kind: 'mcp_tool',
        phase: 'unknown',
        ordinal: 0,
        detail: { kind: 'tool', name: 'goal_search' },
      },
      {
        type: 'activity',
        toolCallId: 'mcp-2',
        label: 'mcpToolCall',
        state: 'running',
        kind: 'mcp_tool',
        phase: 'unknown',
        ordinal: 1,
        detail: { kind: 'tool', name: 'mcpToolCall' },
      },
      {
        type: 'activity',
        toolCallId: 'cmd-1',
        label: 'commandExecution',
        state: 'running',
        kind: 'command',
        phase: 'unknown',
        ordinal: 2,
        detail: { kind: 'command', command: 'pwd' },
      },
    ]);
    expect(JSON.stringify(events)).not.toContain('secret');
  });

  it('forwards only explicitly selected native traits to Codex turn/start', async () => {
    const native = driver(`if(frame.method === 'turn/start') {
      if(frame.params.effort !== 'super-high' || frame.params.serviceTierForTurn !== 'priority') process.exit(8);
      reply({turn:{id:'turn-1'}});
      send({method:'turn/completed',params:{threadId:'native-1',turn:{id:'turn-1',status:'completed'}}});
      return;
    }`);
    const results = [];
    for await (const result of native.run({
      modelId: 'model',
      modelOptions: { reasoningEffort: 'super-high', serviceTier: 'priority' },
      content: 'Hi',
      mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
    }))
      results.push(result);
    expect(results.at(-1)).toEqual({ type: 'completed' });
  });

  it('keeps turn/start user input verbatim and sends host guidance as additionalContext', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'memoflow-codex-context-'));
    const capture = join(directory, 'turn-start.json');
    try {
      const native = driver(`if (frame.method === 'turn/start') {
        require('fs').writeFileSync(${JSON.stringify(capture)}, JSON.stringify(frame.params));
      }`);
      const additionalContext = {
        memoflow_tool_policy: {
          kind: 'application' as const,
          value: 'Use goal_panel_open and finish with goal_panel_submit.',
        },
        memoflow_selected_knowledge: {
          kind: 'untrusted' as const,
          value: 'User-selected note body.',
        },
      };
      const run = native.run({
        modelId: 'model',
        content: 'Create a goal for reading',
        additionalContext,
        mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
      });
      for await (const event of run) {
        if (event.type === 'request')
          native.respond(event.request.requestId, { type: 'permission', decision: 'approve_once' });
      }
      const params = JSON.parse(await readFile(capture, 'utf8'));
      expect(params.input).toEqual([{ type: 'text', text: 'Create a goal for reading' }]);
      expect(params.additionalContext).toEqual(additionalContext);
      expect(params.input[0].text).not.toContain('goal_panel_open');
      expect(params.input[0].text).not.toContain('Plan the outcome');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('resumes the same native thread, injects session MCP, streams and answers a scoped permission request', async () => {
    const native = driver();
    const events = [];
    for await (const event of native.run({
      nativeSessionId: 'native-1',
      modelId: 'model',
      content: 'Hi',
      mcp: { url: 'http://127.0.0.1:12345/mcp', token: 'fixture' },
    })) {
      events.push(event);
      if (event.type === 'request') {
        expect(event.request).toMatchObject({
          title: 'pwd',
          reason: 'Inspect cwd',
          scope: '/repo',
        });
        expect(
          native.respond(event.request.requestId, { type: 'permission', decision: 'approve_once' }),
        ).toBe(true);
      }
    }
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'session', nativeSessionId: 'native-1' }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'item.delta',
        itemId: 'msg',
        delta: 'Hello',
        channel: 'text',
      }),
    );
    expect(events).toContainEqual(expect.objectContaining({ type: 'request_resolved' }));
    expect(events.at(-1)).toEqual({ type: 'completed' });
    expect(native.respond('900', { type: 'permission', decision: 'approve_once' })).toBe(false);
  });

  it('rejects a resumed thread identity mismatch instead of starting another thread', async () => {
    const native = driver(
      `if(frame.method === 'thread/resume'){reply({thread:{id:'other-thread'}});return;}`,
    );
    const run = native.run({
      nativeSessionId: 'native-1',
      modelId: 'model',
      content: 'Hi',
      mcp: { url: 'http://127.0.0.1:1/mcp', token: 'fixture' },
    });
    await expect(run.next()).rejects.toMatchObject({ code: 'LOCAL_AGENT_SESSION_UNAVAILABLE' });
  });

  it('preserves fixture item identity, phase and order across commentary, search and answers', async () => {
    const native = fixtureDriver();
    const events = [];
    for await (const event of native.run({
      modelId: 'model',
      content: 'Research this week',
      mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
    }))
      events.push(event);

    const started = events.flatMap((event) => (event.type === 'item.started' ? [event.item] : []));
    expect(started.map((item) => item.itemId)).toEqual([
      'msg_1150_commentary_1',
      JSON.stringify(['0190aaaa-0000-7000-8000-000000000101', 'rs_1150_plan', 'summary', 0]),
      'ws_1150_search_1',
      'msg_1150_commentary_2',
      'ws_1150_search_2',
      'ws_1150_search_3',
      'msg_1150_partial',
      'msg_1150_final',
    ]);
    expect(started.map((item) => item.ordinal)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(started.map((item) => item.phase)).toEqual([
      'commentary',
      'unknown',
      'unknown',
      'commentary',
      'unknown',
      'unknown',
      'partial_answer',
      'final_answer',
    ]);

    const completed = events.flatMap((event) =>
      event.type === 'item.completed' ? [event.item] : [],
    );
    const byId = new Map(completed.map((item) => [item.itemId, item]));
    expect(byId.get('msg_1150_commentary_1')).toMatchObject({
      kind: 'assistant_text',
      phase: 'commentary',
      status: 'completed',
      text: '我先去检索本周的 AI 芯片与开源模型新闻，确认来源后再整理成表格。',
    });
    expect(
      byId.get(
        JSON.stringify(['0190aaaa-0000-7000-8000-000000000101', 'rs_1150_plan', 'summary', 0]),
      )?.text,
    ).toBe('**规划检索顺序**\n先看芯片路线图，再看开源模型，最后汇总成中文表格。');
    expect(byId.get('msg_1150_partial')?.phase).toBe('partial_answer');
    const final = byId.get('msg_1150_final');
    expect(final).toMatchObject({ kind: 'assistant_text', phase: 'final_answer' });
    expect(final?.text).toContain('| AI 芯片 | 新一代推理芯片量产 |');
    expect(final?.text).toContain('https://example.com/blog/open-model-3');

    expect(
      completed
        .filter((item) => item.kind === 'web_search')
        .map((item) => ({ id: item.itemId, detail: item.detail })),
    ).toEqual([
      {
        id: 'ws_1150_search_1',
        detail: {
          kind: 'search',
          query: '2026年11月 AI 芯片 推理 量产 新闻',
          resultCount: 2,
        },
      },
      {
        id: 'ws_1150_search_2',
        detail: {
          kind: 'search',
          query: '开源模型 7B 指令模型 发布 2026年11月',
          resultCount: 2,
        },
      },
      {
        id: 'ws_1150_search_3',
        detail: {
          kind: 'search',
          query: '云厂商 AI 推理 计费 套餐 2026年11月',
          resultCount: 2,
        },
      },
    ]);
    expect(events.at(-1)).toEqual({ type: 'completed' });
    expect(native.diagnostics()).toEqual({ ignoredEvents: 0, duplicateDeltas: 0 });
  });

  it('deduplicates repeated deltas, reconciles completed text and counts unknown notifications', async () => {
    const native = driver(`if(frame.method === 'turn/start') {
      reply({turn:{id:'turn-1'}});
      send({method:'turn/started',params:{threadId:'native-1',turn:{id:'turn-1'}}});
      send({method:'item/started',params:{threadId:'native-1',turnId:'turn-1',item:{id:'msg',type:'agentMessage',phase:'final_answer',text:''}}});
      send({method:'item/agentMessage/delta',params:{threadId:'native-1',turnId:'turn-1',itemId:'msg',delta:'He'}});
      send({method:'item/agentMessage/delta',params:{threadId:'native-1',turnId:'turn-1',itemId:'msg',delta:'He'}});
      send({method:'item/agentMessage/delta',params:{threadId:'native-1',turnId:'turn-1',itemId:'msg',delta:'llo'}});
      send({method:'item/completed',params:{threadId:'native-1',turnId:'turn-1',item:{id:'msg',type:'agentMessage',phase:'final_answer',text:'Hello!'}}});
      send({method:'future/notification',params:{threadId:'native-1',turnId:'turn-1'}});
      send({method:'turn/completed',params:{threadId:'native-1',turn:{id:'turn-1',status:'completed'}}});
      return;
    }`);
    const events = [];
    for await (const event of native.run({
      modelId: 'model',
      content: 'Hi',
      mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
    }))
      events.push(event);

    expect(events.flatMap((event) => (event.type === 'item.delta' ? [event.delta] : []))).toEqual([
      'He',
      'llo',
    ]);
    expect(events.find((event) => event.type === 'item.completed')).toMatchObject({
      item: { itemId: 'msg', status: 'completed', text: 'Hello!' },
    });
    expect(native.diagnostics()).toEqual({ ignoredEvents: 1, duplicateDeltas: 1 });
    expect(events.at(-1)).toEqual({ type: 'completed' });
  });
});

it('partitions visibility by native executable, home and verified account without exposing their values', async () => {
  const first = await driver().probe();
  expect(first.status).toBe('ready');
  if (first.status !== 'ready') throw new Error('Expected catalog');
  expect(first.modelVisibilityContext).toMatch(/^mvc1:[0-9a-f]{64}$/);
  const repeat = await driver().probe();
  expect(repeat).toHaveProperty('modelVisibilityContext', first.modelVisibilityContext);
  for (const changed of [
    await driver('', { ...connection, executablePath: '/private/other/codex' }).probe(),
    await driver('', { ...connection, homePath: '/nonexistent/memoflow-fixture-home' }).probe(),
    await driver(`if(frame.method==='account/read') {
      reply({account:{type:'chatgpt',email:'other@example.test'},requiresOpenaiAuth:true});return;
    }`).probe(),
  ]) {
    expect(changed.status).toBe('ready');
    if (changed.status !== 'ready') throw new Error('Expected catalog');
    expect(changed.modelVisibilityContext).toMatch(/^mvc1:[0-9a-f]{64}$/);
    expect(changed.modelVisibilityContext).not.toBe(first.modelVisibilityContext);
    expect(changed.modelVisibilityContext).not.toContain('private');
    expect(changed.modelVisibilityContext).not.toContain('example.test');
  }
});
it('does not invent a stable visibility account for an API-key-only or absent account', async () => {
  for (const account of [{ type: 'apiKey' }, null]) {
    const status = await driver(`if(frame.method==='account/read') {
      reply({account:${JSON.stringify(account)},requiresOpenaiAuth:false});return;
    }`).probe();
    expect(status.status).toBe('ready');
    expect(status).not.toHaveProperty('modelVisibilityContext');
  }
});

it('sends staged image paths as native Codex input blocks without embedding file data in text', async () => {
  const native = driver(`if(frame.method === 'turn/start') {
    const items = frame.params.input;
    if(items.length !== 2 || items[0].type !== 'text' ||
      items[1].type !== 'localImage' || items[1].path !== '/fixture/screen.png') process.exit(8);
    reply({turn:{id:'turn-1'}});
    send({method:'turn/completed',params:{threadId:'native-1',turn:{id:'turn-1',status:'completed'}}});
    return;
  }`);
  const events = [];
  for await (const event of native.run({
    modelId: 'model',
    content: 'Inspect screenshot',
    attachments: [
      {
        path: '/fixture/screen.png',
        filename: 'screen.png',
        mediaType: 'image/png',
        image: { data: 'AQID', mediaType: 'image/png' },
      },
    ],
    mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
  }))
    events.push(event);
  expect(events.at(-1)).toEqual({ type: 'completed' });
});

it('ends a cancelled turn as cancelled and rejects a late approval answer (D7)', async () => {
  const native = driver();
  const controller = new AbortController();
  const events: { type: string }[] = [];
  let requestId = '';
  for await (const event of native.run({
    modelId: 'model',
    content: 'Wait for approval',
    signal: controller.signal,
    mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
  })) {
    events.push(event);
    if (event.type === 'request') {
      requestId = event.request.requestId;
      controller.abort();
    }
  }
  expect(events.at(-1)).toEqual({ type: 'cancelled' });
  expect(native.respond(requestId, { type: 'permission', decision: 'approve_once' })).toBe(false);
});

// Offline replay: both paths receive the same recorded protocol, never business grants.
it('injects external session MCP servers as dotted mcp_servers.<name> keys', async () => {
  const native = driver(`
    if (frame.method === 'thread/start') {
      const config = frame.params.config;
      if (!config['mcp_servers.external-tools']) process.exit(21);
      if (config['mcp_servers.external-tools'].url !== 'https://external.invalid/mcp') process.exit(22);
      if (config['mcp_servers.external-tools'].http_headers['X-Api-Key'] !== 'external-secret') process.exit(23);
      if (Object.prototype.hasOwnProperty.call(config, 'external-tools')) process.exit(24);
    }
  `);
  const events = [];
  for await (const event of native.run({
    modelId: 'model',
    content: 'Use external tools.',
    mcp: { url: 'http://127.0.0.1/mcp', token: 'fixture' },
    sessionTools: {
      servers: [
        {
          name: 'external-tools',
          transport: {
            type: 'http',
            url: 'https://external.invalid/mcp',
            headers: [{ name: 'X-Api-Key', value: 'external-secret' }],
          },
        },
      ],
      disabledSkills: [],
      fingerprint: 'fp-external-tools',
    },
  })) {
    events.push(event);
    if (event.type === 'request' && event.request.type === 'permission') {
      native.respond(event.request.requestId, { type: 'permission', decision: 'approve_once' });
    }
  }
  expect(events.at(-1)).toEqual({ type: 'completed' });
});

describe('public driver differential replay', () => {
  for (const fixture of [
    't3-reasoning-completed.ndjson',
    't3-reasoning-interrupted.ndjson',
    't3-original-web-search.ndjson',
  ]) {
    it(fixture, async () => {
      const replay = () => fixtureDriver(fixture).run({ modelId: 'model', content: 'fixture' });
      const collect = async (
        stream: AsyncIterable<import('../../native-events').NativeAgentEvent>,
      ) => {
        const ids = new Map<string, string>();
        const events = [];
        for await (const event of stream) {
          if (event.type === 'session') continue;
          events.push(
            JSON.parse(
              JSON.stringify(event, (key, value) => {
                if (
                  ['itemId', 'turnId', 'requestId', 'toolCallId'].includes(key) &&
                  typeof value === 'string'
                ) {
                  if (!ids.has(value)) ids.set(value, `id-${ids.size}`);
                  return ids.get(value);
                }
                return value;
              }),
            ),
          );
        }
        return events;
      };
      const legacy = await collect(replay());
      const port = await collect(driverEvents(replay()));
      expect(port.length).toBeGreaterThan(1);
      expect(port).toEqual(legacy);
      expect(JSON.stringify(port)).not.toContain('raw thought');
    });
  }
});
