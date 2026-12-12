import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { LocalAgentConnection } from '@memoflow/ai-contracts';
import { AcpDriver } from '../acp-driver';
import type { NativeRpcTransport } from '../native-rpc-transport';
import { AcpRegistryDriver } from '../acp-registry/driver';
import { createRegisteredAgentDriver } from '../agent-provider-registry';
import { createDefaultAgentProviderRegistry } from '../agent-provider-registry';
import {
  drive,
  emptyAgentRecord,
  fakeAcpAgent,
  LegacyAcpTransport,
  memoryStreamPair,
  policyFor,
  type AcpTrace,
  type AcpTraceMeta,
} from '../__testing__/acp-replay';

/**
 * Antigravity v2 acceptance, kept separate from the stable v1 provider commits.
 *
 * v2 is not part of the stable contract: the legacy Antigravity driver keeps
 * negotiating protocolVersion 2 on its isolated path, while the generic stable
 * v1 driver must refuse a v2 handshake and must never be selected for
 * Antigravity. Both assertions run offline against in-process transports.
 */

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function antigravityHome() {
  const root = await mkdtemp(join(tmpdir(), 'mf-agy-v2-'));
  homes.push(root);
  const home = join(root, 'home');
  await mkdir(join(home, 'antigravity-acp'), { recursive: true });
  await writeFile(
    join(home, 'antigravity-acp', 'acp_token.json'),
    JSON.stringify({ client_id: 'offline-client', refresh_token: 'offline-refresh' }),
  );
  const executable = join(root, 'agy_acp_server');
  await writeFile(executable, '');
  return { home, executable };
}

function connection(home: string, executable: string): LocalAgentConnection {
  return {
    id: 'agy',
    driver: 'antigravity',
    name: 'Antigravity (AGY)',
    executablePath: executable,
    homePath: home,
    enabled: true,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    writeScopes: [],
  };
}

function v2Trace(): AcpTrace {
  const meta: AcpTraceMeta = {
    protocolVersion: 2,
    constructed: true,
    sessionId: 'agy-session',
    model: 'agy-model',
    permissions: [],
    stopReason: 'end_turn',
    capabilities: {
      mcpCapabilities: { http: true },
      promptCapabilities: { image: false },
      sessionCapabilities: { resume: {} },
    },
    session: {
      sessionId: 'agy-session',
      configOptions: [
        {
          id: 'model',
          category: 'model',
          type: 'select',
          currentValue: 'agy-model',
          options: [{ value: 'agy-model', name: 'AGY Model' }],
        },
      ],
    },
  };
  return {
    meta,
    frames: [
      {
        method: 'session/update',
        params: {
          sessionId: 'agy-session',
          update: {
            sessionUpdate: 'agent_thought_chunk',
            content: { type: 'text', text: 'private v2 thought' },
          },
        },
      },
      {
        method: 'session/update',
        params: {
          sessionId: 'agy-session',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Antigravity v2 reply.' },
          },
        },
      },
      {
        id: 60,
        method: 'session/request_permission',
        params: {
          sessionId: 'agy-session',
          toolCall: {
            toolCallId: 'interaction_destination',
            title: 'Choose a destination',
            kind: 'other',
          },
          options: [
            { optionId: 'allow-once', name: 'Paris', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Berlin', kind: 'reject_once' },
          ],
        },
      },
      {
        method: 'session/update',
        params: {
          sessionId: 'agy-session',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'interaction_destination',
            status: 'completed',
          },
        },
      },
    ],
  };
}

describe('Antigravity v2 independent verification', () => {
  it('keeps negotiating protocolVersion 2 on the isolated legacy path', async () => {
    const { home, executable } = await antigravityHome();
    const trace = v2Trace();
    const transport = new LegacyAcpTransport(trace);
    const driver = new AcpDriver(
      connection(home, executable),
      '/offline',
      () => transport as unknown as NativeRpcTransport,
    );
    const events = await drive(driver, { modelId: 'agy-model' }, policyFor(trace));

    const initialize = transport.requestLog.find((entry) => entry.method === 'initialize');
    expect(initialize?.params).toMatchObject({ protocolVersion: 2 });
    // The v2 interaction_* tool call becomes a question, not a permission.
    expect(
      events.some((event) => event.type === 'request' && event.request.type === 'user_input'),
    ).toBe(true);
    expect(JSON.stringify(events)).not.toContain('private v2 thought');
    expect(events.some((event) => event.type === 'session')).toBe(true);
  });

  it('is never enrolled in the stable v1 registry', async () => {
    const { home, executable } = await antigravityHome();
    const { acpProviderMetadata } = await import('../acp-registry/registry-support');
    expect(acpProviderMetadata('antigravity')).toBeUndefined();
    // The provider registry routes Antigravity to its own v2 driver; the stable
    // v1 ACP registry driver is never selected for it.
    const driver = createRegisteredAgentDriver(createDefaultAgentProviderRegistry(), {
      connection: connection(home, executable),
      cwd: '/offline',
    });
    expect(driver).toBeInstanceOf(AcpDriver);
    expect(driver).not.toBeInstanceOf(AcpRegistryDriver);
  });

  it('refuses a v2 initialize before opening a session on stable v1', async () => {
    const trace: AcpTrace = {
      meta: {
        protocolVersion: 2,
        constructed: true,
        sessionId: 'v2-session',
        model: 'm',
        capabilities: { mcpCapabilities: { http: true } },
        session: {
          sessionId: 'v2-session',
          configOptions: [
            {
              id: 'model',
              category: 'model',
              type: 'select',
              currentValue: 'm',
              options: [{ value: 'm', name: 'M' }],
            },
          ],
        },
      },
      frames: [],
    };
    const pair = memoryStreamPair();
    const record = emptyAgentRecord();
    const driver = new AcpRegistryDriver(
      {
        ...connection('/offline', '/offline/agy'),
        driver: 'gemini',
      },
      '/offline',
      () => pair.client,
    );
    fakeAcpAgent(trace, pair.agent, record);
    await expect(drive(driver, { modelId: 'm' }, policyFor(trace))).rejects.toMatchObject({
      code: 'LOCAL_AGENT_PROTOCOL_ERROR',
    });
    expect(record.calls).toContain('initialize');
    expect(record.calls).not.toContain('session/new');
  });
});
