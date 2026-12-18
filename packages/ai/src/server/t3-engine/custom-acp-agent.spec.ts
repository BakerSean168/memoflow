import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssistantRuntimeEvent, LocalAgentConnection } from '@memoflow/ai-contracts';
import { LocalAgentConnectionInputSchema } from '@memoflow/ai-contracts';
import { createLocalAgentSqlite } from '../../testing/local-agent-sqlite';
import { AgentInstancePowerSyncRepository } from '../infrastructure/adapters/powersync/agent-instance.repository';
import { LocalAgentRepository } from '../infrastructure/adapters/powersync/local-agent.repository';
import { AgentInstanceRegistry } from '../application/agent-instance/agent-instance.registry';
import { LocalAgentRuntime } from './runtime';
import {
  connectionFor,
  drive,
  fakeAcpAgent,
  loadAcpTrace,
  memoryStreamPair,
  policyFor,
} from './__testing__/acp-replay';
import { AcpRegistryDriver } from './provider-acp-registry/driver';
import { customAcpLaunch } from './drivers/custom-acp/launch';
import { createDefaultAgentProviderRegistry } from './drivers/agent-provider-registry';
import { AgentProviderRegistry } from './provider-core/provider-registry';

/**
 * User-added ACP Agent (#1325 slice 3): T3's `acpRegistry` driver.
 *
 * The oracle is T3's write-only split — a custom Agent's launch data and secret
 * are configured per instance, the secret lives in the host secret store, and
 * listing the instance never returns it. These tests exercise the real ACP
 * protocol through the shared replay harness, the real SQLite store and the real
 * registry, and assert the secret never lands in a persisted record.
 */

const databases: ReturnType<typeof createLocalAgentSqlite>[] = [];
const homes: string[] = [];
afterEach(async () => {
  databases.splice(0).forEach((db) => db.close());
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function home() {
  const directory = await mkdtemp(join(tmpdir(), 'mf-custom-acp-'));
  homes.push(directory);
  return directory;
}

const customConnection = (overrides: Partial<LocalAgentConnection> = {}): LocalAgentConnection => ({
  id: 'custom-1',
  driver: 'custom-acp',
  name: 'My ACP Agent',
  executablePath: 'my-acp-agent',
  enabled: true,
  writeScopes: [],
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  acpLaunch: { args: ['--acp'], credentialEnvName: 'MY_AGENT_API_KEY' },
  ...overrides,
});

/** Minimal in-memory host vault: the only place a plaintext value may live. */
function memoryVault() {
  const values = new Map<string, string>();
  let sequence = 0;
  return {
    values,
    store: vi.fn(async ({ value }: { identityId: string; value: string }) => {
      const ref = `credential_custom_${++sequence}`;
      values.set(ref, value);
      return ref;
    }),
    resolve: vi.fn(async ({ credentialRef }: { credentialRef: string }) =>
      values.get(String(credentialRef)),
    ),
    revoke: vi.fn(async ({ credentialRef }: { credentialRef: string }) => {
      values.delete(String(credentialRef));
    }),
  };
}

describe('custom ACP Agent contract', () => {
  it('accepts a user-added Agent with its own command and ACP arguments', () => {
    const parsed = LocalAgentConnectionInputSchema.safeParse({
      driver: 'custom-acp',
      name: 'My Agent',
      executablePath: 'my-acp-agent',
      enabled: true,
      writeScopes: [],
      acpLaunch: { args: ['--acp', '--verbose'], credentialEnvName: 'MY_AGENT_API_KEY' },
    });
    expect(parsed.success).toBe(true);
  });

  it('requires its own command and rejects launch data on a built-in driver', () => {
    expect(
      LocalAgentConnectionInputSchema.safeParse({
        driver: 'custom-acp',
        name: 'My Agent',
        executablePath: '',
        enabled: true,
        writeScopes: [],
      }).success,
    ).toBe(false);
    expect(
      LocalAgentConnectionInputSchema.safeParse({
        driver: 'codex',
        name: 'Codex',
        executablePath: 'codex',
        enabled: true,
        writeScopes: [],
        acpLaunch: { args: ['--acp'] },
      }).success,
    ).toBe(false);
  });

  it('refuses an argument that could smuggle a shell command', () => {
    for (const args of [['--acp; rm -rf /'], ['--acp\nwhoami'], ['$(id)'], ['--acp && ls']])
      expect(
        LocalAgentConnectionInputSchema.safeParse({
          driver: 'custom-acp',
          name: 'My Agent',
          executablePath: 'my-acp-agent',
          enabled: true,
          writeScopes: [],
          acpLaunch: { args },
        }).success,
      ).toBe(false);
  });

  it('keeps a stored credential handle bound to its environment variable name', () => {
    expect(
      LocalAgentConnectionInputSchema.safeParse({
        driver: 'custom-acp',
        name: 'My Agent',
        executablePath: 'my-acp-agent',
        enabled: true,
        writeScopes: [],
        acpLaunch: { credential: { envName: 'X', credentialRef: 'r' } },
      }).success,
    ).toBe(false);
  });
});

describe('custom ACP Agent execution', () => {
  it('runs a real ACP turn through the shared protocol replay', async () => {
    const trace = loadAcpTrace('acp-gemini-session.ndjson');
    const pair = memoryStreamPair();
    fakeAcpAgent(trace, pair.agent);
    const connection = customConnection();
    const driver = new AcpRegistryDriver(
      connection,
      '/offline',
      () => pair.client,
      customAcpLaunch(connection),
    );
    const events = await drive(driver, { modelId: trace.meta.model }, policyFor(trace));
    expect(events.some((event) => event.type === 'session')).toBe(true);
    expect(events.some((event) => event.type === 'completed')).toBe(true);
    // The configured ACP entry arguments are the ones the Agent is launched with.
    expect(connection.acpLaunch?.args).toEqual(['--acp']);
  });

  it('resolves the credential only at spawn time and never puts it on the connection', async () => {
    const vault = memoryVault();
    const connection = customConnection({
      acpLaunch: {
        args: ['--acp'],
        credentialEnvName: 'MY_AGENT_API_KEY',
        credential: { envName: 'MY_AGENT_API_KEY', credentialRef: 'credential_custom_1' },
      },
    });
    vault.values.set('credential_custom_1', 'sk-secret-value');
    const launch = customAcpLaunch(
      connection,
      async (ref) => (await vault.resolve({ credentialRef: ref })) ?? null,
    );
    // Building the launch data reads no secret.
    expect(vault.resolve).not.toHaveBeenCalled();
    await expect(launch.environment?.()).resolves.toEqual({
      MY_AGENT_API_KEY: 'sk-secret-value',
    });
    // The connection record carries only the handle, never the value.
    expect(JSON.stringify(connection)).not.toContain('sk-secret-value');
  });

  it('fails closed as login_required when the credential handle is gone', async () => {
    const connection = customConnection({
      acpLaunch: {
        args: ['--acp'],
        credentialEnvName: 'MY_AGENT_API_KEY',
        credential: { envName: 'MY_AGENT_API_KEY', credentialRef: 'credential_missing' },
      },
    });
    const launch = customAcpLaunch(connection, async () => null);
    await expect(launch.environment?.()).rejects.toMatchObject({
      code: 'LOCAL_AGENT_LOGIN_REQUIRED',
    });
  });
});

describe('custom ACP Agent persistence and credential boundary', () => {
  it('persists the launch data and only the vault handle across reload', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const store = new LocalAgentRepository(db);
    const created = await store.createConnection('owner', {
      driver: 'custom-acp',
      name: 'My ACP Agent',
      instanceSlug: 'my-acp-agent',
      executablePath: 'my-acp-agent',
      enabled: true,
      writeScopes: [],
      acpLaunch: {
        args: ['--acp'],
        credentialEnvName: 'MY_AGENT_API_KEY',
        credential: { envName: 'MY_AGENT_API_KEY', credentialRef: 'credential_custom_1' },
      },
    });
    expect(created.acpLaunch).toEqual({
      args: ['--acp'],
      credentialEnvName: 'MY_AGENT_API_KEY',
      credential: { envName: 'MY_AGENT_API_KEY', credentialRef: 'credential_custom_1' },
    });
    // A reloaded host reads the same launch data and still no secret value.
    const reloaded = await new LocalAgentRepository(db).getConnection('owner', created.id);
    expect(reloaded.acpLaunch?.args).toEqual(['--acp']);
    expect(JSON.stringify(reloaded)).not.toContain('sk-');
  });

  it('lists the saved custom Agent as a selectable instance, never as an implicit default', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const registry = new AgentInstanceRegistry(new AgentInstancePowerSyncRepository(db), 'desktop');
    const before = await registry.list('owner');
    // No implicit custom-acp instance exists; the kind is user-added only.
    expect(before.instances.some((instance) => instance.driver === 'custom-acp')).toBe(false);

    await registry.execute('owner', {
      action: 'create',
      instance: {
        instanceId: 'my-acp-agent',
        driver: 'custom-acp',
        name: 'My ACP Agent',
        accentColor: '#6469da',
        enabled: true,
        nativeConfig: {
          executablePath: 'my-acp-agent',
          writeScopes: [],
          acpLaunch: { args: ['--acp'], credentialEnvName: 'MY_AGENT_API_KEY' },
        },
      },
    });
    const after = await registry.list('owner');
    const saved = after.instances.find((instance) => instance.instanceId === 'my-acp-agent');
    expect(saved).toMatchObject({ driver: 'custom-acp', name: 'My ACP Agent' });
    expect(saved?.nativeConfig?.acpLaunch).toMatchObject({
      args: ['--acp'],
      credentialEnvName: 'MY_AGENT_API_KEY',
    });
  });

  it('mints the credential into the vault and persists only its handle', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const vault = memoryVault();
    const registry = new AgentInstanceRegistry(
      new AgentInstancePowerSyncRepository(db),
      'desktop',
      undefined,
      vault,
    );
    const created = await registry.execute('owner', {
      action: 'create',
      instance: {
        instanceId: 'my-acp-agent',
        driver: 'custom-acp',
        name: 'My ACP Agent',
        accentColor: '#6469da',
        enabled: true,
        nativeConfig: {
          executablePath: 'my-acp-agent',
          writeScopes: [],
          acpLaunch: { args: ['--acp'], credentialEnvName: 'MY_AGENT_API_KEY' },
        },
      },
      credentialValue: 'sk-live-secret',
    });
    expect(created).toMatchObject({ instanceId: 'my-acp-agent' });
    const stored = (await new AgentInstancePowerSyncRepository(db).list('owner')).instances.find(
      (instance) => instance.instanceId === 'my-acp-agent',
    );
    // Only the minted handle is persisted; the plaintext went to the vault.
    expect(stored?.nativeConfig?.acpLaunch?.credential).toEqual({
      envName: 'MY_AGENT_API_KEY',
      credentialRef: 'credential_custom_1',
    });
    expect(JSON.stringify(stored)).not.toContain('sk-live-secret');
    expect(vault.values.get('credential_custom_1')).toBe('sk-live-secret');
    // The registry never returns the secret in its own result either.
    expect(JSON.stringify(created)).not.toContain('sk-live-secret');
  });

  it('drops a client-supplied handle instead of trusting it', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const vault = memoryVault();
    const registry = new AgentInstanceRegistry(
      new AgentInstancePowerSyncRepository(db),
      'desktop',
      undefined,
      vault,
    );
    const created = (await registry.execute('owner', {
      action: 'create',
      instance: {
        instanceId: 'my-acp-agent',
        driver: 'custom-acp',
        name: 'My ACP Agent',
        accentColor: '#6469da',
        enabled: true,
        nativeConfig: {
          executablePath: 'my-acp-agent',
          writeScopes: [],
          acpLaunch: {
            args: ['--acp'],
            credentialEnvName: 'MY_AGENT_API_KEY',
            credential: { envName: 'MY_AGENT_API_KEY', credentialRef: 'forged-handle' },
          },
        },
      },
      credentialValue: 'sk-live-secret',
    })) as { nativeConfig?: { acpLaunch?: { credential?: { credentialRef: string } } } };
    expect(created.nativeConfig?.acpLaunch?.credential?.credentialRef).toBe('credential_custom_1');
  });

  it('revokes the previous handle when a new credential replaces it', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const vault = memoryVault();
    const registry = new AgentInstanceRegistry(
      new AgentInstancePowerSyncRepository(db),
      'desktop',
      undefined,
      vault,
    );
    const created = (await registry.execute('owner', {
      action: 'create',
      instance: {
        instanceId: 'my-acp-agent',
        driver: 'custom-acp',
        name: 'My ACP Agent',
        accentColor: '#6469da',
        enabled: true,
        nativeConfig: {
          executablePath: 'my-acp-agent',
          writeScopes: [],
          acpLaunch: { args: ['--acp'], credentialEnvName: 'MY_AGENT_API_KEY' },
        },
      },
      credentialValue: 'sk-first',
    })) as { instanceId: string; revision: number };
    await registry.execute('owner', {
      action: 'update',
      instanceId: created.instanceId,
      expectedRevision: created.revision,
      patch: {},
      credentialValue: 'sk-second',
    });
    expect(vault.revoke).toHaveBeenCalledWith(
      expect.objectContaining({ credentialRef: 'credential_custom_1' }),
    );
    expect([...vault.values.values()]).toEqual(['sk-second']);
  });

  it('preserves acpLaunch and credential when an edit omits them, clears only explicitly', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const vault = memoryVault();
    const registry = new AgentInstanceRegistry(
      new AgentInstancePowerSyncRepository(db),
      'desktop',
      undefined,
      vault,
    );
    const created = (await registry.execute('owner', {
      action: 'create',
      instance: {
        instanceId: 'my-acp-agent',
        driver: 'custom-acp',
        name: 'My ACP Agent',
        accentColor: '#6469da',
        enabled: true,
        nativeConfig: {
          executablePath: 'my-acp-agent',
          writeScopes: [],
          acpLaunch: { args: ['--acp'], credentialEnvName: 'MY_AGENT_API_KEY' },
        },
      },
      credentialValue: 'sk-live-secret',
    })) as { instanceId: string; revision: number };
    // Editing another field with a nativeConfig that omits acpLaunch (the old
    // settings form shape) must not erase the launch or orphan the credential.
    const renamed = (await registry.execute('owner', {
      action: 'update',
      instanceId: created.instanceId,
      expectedRevision: created.revision,
      patch: {
        name: 'Renamed',
        nativeConfig: { executablePath: 'my-acp-agent-v2', writeScopes: [] },
      },
    })) as { revision: number; nativeConfig?: { acpLaunch?: unknown } };
    expect(renamed.nativeConfig?.acpLaunch).toEqual({
      args: ['--acp'],
      credentialEnvName: 'MY_AGENT_API_KEY',
      credential: { envName: 'MY_AGENT_API_KEY', credentialRef: 'credential_custom_1' },
    });
    expect(vault.revoke).not.toHaveBeenCalled();
    // Renaming the variable keeps the same handle under the new name.
    const repointed = (await registry.execute('owner', {
      action: 'update',
      instanceId: created.instanceId,
      expectedRevision: renamed.revision,
      patch: {
        nativeConfig: {
          acpLaunch: { args: ['--acp', '--verbose'], credentialEnvName: 'OTHER_API_KEY' },
        },
      },
    })) as { revision: number; nativeConfig?: { acpLaunch?: unknown } };
    expect(repointed.nativeConfig?.acpLaunch).toEqual({
      args: ['--acp', '--verbose'],
      credentialEnvName: 'OTHER_API_KEY',
      credential: { envName: 'OTHER_API_KEY', credentialRef: 'credential_custom_1' },
    });
    expect(vault.revoke).not.toHaveBeenCalled();
    // Dropping the variable name removes and revokes the credential.
    const unbound = (await registry.execute('owner', {
      action: 'update',
      instanceId: created.instanceId,
      expectedRevision: repointed.revision,
      patch: { nativeConfig: { acpLaunch: { args: ['--acp'] } } },
    })) as { revision: number; nativeConfig?: { acpLaunch?: unknown } };
    expect(unbound.nativeConfig?.acpLaunch).toEqual({ args: ['--acp'] });
    expect(vault.revoke).toHaveBeenCalledWith(
      expect.objectContaining({ credentialRef: 'credential_custom_1' }),
    );
    // Explicit null clears the whole launch.
    const cleared = (await registry.execute('owner', {
      action: 'update',
      instanceId: created.instanceId,
      expectedRevision: unbound.revision,
      patch: { nativeConfig: { acpLaunch: null } },
    })) as { nativeConfig?: { acpLaunch?: unknown } };
    expect(cleared.nativeConfig?.acpLaunch).toBeUndefined();
  });

  it('revokes the credential when the instance is removed', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const vault = memoryVault();
    const registry = new AgentInstanceRegistry(
      new AgentInstancePowerSyncRepository(db),
      'desktop',
      undefined,
      vault,
    );
    const created = (await registry.execute('owner', {
      action: 'create',
      instance: {
        instanceId: 'my-acp-agent',
        driver: 'custom-acp',
        name: 'My ACP Agent',
        accentColor: '#6469da',
        enabled: true,
        nativeConfig: {
          executablePath: 'my-acp-agent',
          writeScopes: [],
          acpLaunch: { args: ['--acp'], credentialEnvName: 'MY_AGENT_API_KEY' },
        },
      },
      credentialValue: 'sk-live-secret',
    })) as { instanceId: string; revision: number };
    await registry.execute('owner', {
      action: 'remove',
      instanceId: created.instanceId,
      expectedRevision: created.revision,
    });
    expect(vault.revoke).toHaveBeenCalledWith(
      expect.objectContaining({ credentialRef: 'credential_custom_1' }),
    );
    expect(vault.values.size).toBe(0);
  });
});

describe('custom ACP Agent through the runtime', () => {
  it('probes and runs the saved custom Agent through the provider registry', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const store = new LocalAgentRepository(db);
    const directory = await home();
    const executable = join(directory, 'my-acp-agent');
    await writeFile(executable, '', { mode: 0o700 });
    const trace = loadAcpTrace('acp-gemini-session.ndjson');
    const connection = await store.createConnection('owner', {
      driver: 'custom-acp',
      name: 'My ACP Agent',
      executablePath: executable,
      homePath: directory,
      enabled: true,
      writeScopes: [],
      acpLaunch: { args: ['--acp'] },
    });
    const runtime = new LocalAgentRuntime({
      store,
      cwd: directory,
      providers: createDefaultAgentProviderRegistry(),
      createDriver: (active) => {
        const pair = memoryStreamPair();
        fakeAcpAgent(trace, pair.agent);
        return new AcpRegistryDriver(active, directory, () => pair.client);
      },
    });
    const status = await runtime.probeConnection('owner', connection.id);
    expect(status.status).toBe('ready');
    const conversation = await runtime.createConversation('owner', {
      connectionId: connection.id,
      modelId: trace.meta.model,
      name: 'Custom Agent',
    });
    const events: AssistantRuntimeEvent[] = [];
    for await (const event of runtime.dispatchMessage({
      identityId: 'owner',
      conversationId: conversation.id,
      content: 'hello',
    })) {
      events.push(event);
      // Answer the Agent's own permission requests, as the composer does.
      if (event.type === 'assistant.request.required' && event.data.type === 'permission')
        runtime.respond('owner', {
          conversationId: conversation.id,
          runId: event.runId,
          requestId: event.data.requestId,
          response: { type: 'permission', decision: 'approve_once' },
        });
    }
    expect(events.some((event) => event.type === 'assistant.run.completed')).toBe(true);
    await runtime.dispose();
  });

  it('refuses to build a kind the host registry does not ship', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const store = new LocalAgentRepository(db);
    const directory = await home();
    const executable = join(directory, 'my-acp-agent');
    await writeFile(executable, '', { mode: 0o700 });
    const connection = await store.createConnection('owner', {
      driver: 'custom-acp',
      name: 'My ACP Agent',
      executablePath: executable,
      homePath: directory,
      enabled: true,
      writeScopes: [],
      acpLaunch: { args: ['--acp'] },
    });
    // A host that ships no custom Agent support must not silently build one.
    const restricted = new AgentProviderRegistry();
    restricted.register(createDefaultAgentProviderRegistry().get('codex')!);
    const runtime = new LocalAgentRuntime({
      store,
      cwd: directory,
      providers: restricted,
    });
    // Fails closed with the public unavailable failure; the factory is never
    // reached, so an unshipped kind cannot spawn anything.
    await expect(runtime.probeConnection('owner', connection.id)).rejects.toMatchObject({
      code: 'LOCAL_AGENT_UNAVAILABLE',
    });
    await runtime.dispose();
  });
});
