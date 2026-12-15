import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexDriver } from '../../local-agent/codex/driver';
import { NativeRpcTransport } from '../../local-agent/native-rpc-transport';
import { afterEach, describe, expect, it } from 'vitest';
import { createLocalAgentSqlite } from '../../../testing/local-agent-sqlite';
import { AgentInstanceRegistry } from './agent-instance.registry';
import { AgentInstancePowerSyncRepository } from '../../infrastructure/adapters/powersync/agent-instance.repository';
import { LocalAgentRepository } from '../../infrastructure/adapters/powersync/local-agent.repository';
import { LocalAgentRuntime } from '../../local-agent/local-agent-runtime';
import type { NativeAgentEvent } from '../../local-agent/native-events';
const databases: ReturnType<typeof createLocalAgentSqlite>[] = [];
afterEach(() => databases.splice(0).forEach((db) => db.close()));
function setup(host: 'desktop' | 'web' = 'desktop') {
  const db = createLocalAgentSqlite();
  databases.push(db);
  return {
    db,
    registry: new AgentInstanceRegistry(new AgentInstancePowerSyncRepository(db), host),
  };
}
const instance = {
  instanceId: 'codex-anyrouter',
  driver: 'codex' as const,
  name: 'AnyRouter',
  accentColor: '#6469da',
  enabled: true,
};
const defaultInstanceIds = ['codex', 'dsh'];
it('seeds ordinary supervised connections just once, even with concurrent reads and deleting both', async () => {
  const { db, registry } = setup();
  const open = () => new AgentInstanceRegistry(new AgentInstancePowerSyncRepository(db), 'desktop');
  const local = new LocalAgentRepository(db);
  await Promise.all([local.initializeNewProfile('a'), local.initializeNewProfile('a')]);
  const [a, b] = await Promise.all([registry.list('a'), open().list('a')]);
  expect(a).toEqual(b);
  expect(a.instances.map((i) => i.instanceId).sort()).toEqual(defaultInstanceIds);
  for (const item of a.instances) {
    expect(item).toMatchObject({
      revision: 1,
      enabled: true,
      legacyConnectionId: expect.any(String),
      nativeConfig: {
        executablePath: item.driver,
        writeScopes: [],
        nativePermissionMode: 'supervised',
      },
    });
    await registry.execute('a', {
      action: 'remove',
      instanceId: item.instanceId,
      expectedRevision: item.revision,
    });
    expect((await open().list('a')).instances.some((other) => other.driver === item.driver)).toBe(
      false,
    );
  }
  expect((await open().list('a')).instances).toEqual([]);
  await open().execute('a', { action: 'create', instance: { ...instance, instanceId: 'codex' } });
  const [added] = (await open().list('a')).instances;
  expect(added.instanceId).toBe('codex');
  expect(added.legacyConnectionId).not.toBe(
    a.instances.find((i) => i.driver === 'codex')?.legacyConnectionId,
  );
});
it('adopts existing configurations without injecting defaults even after the last deletion', async () => {
  const { db, registry } = setup();
  const local = new LocalAgentRepository(db);
  await local.createConnection('a', {
    driver: 'pi',
    instanceSlug: 'personal',
    name: 'Pi',
    enabled: false,
    executablePath: 'pi',
    writeScopes: [],
  });
  await local.initializeNewProfile('a');
  expect((await registry.list('a')).instances.map((i) => i.instanceId)).toEqual(['personal']);
  await registry.execute('a', { action: 'remove', instanceId: 'personal', expectedRevision: 1 });
  expect(
    (await new AgentInstanceRegistry(new AgentInstancePowerSyncRepository(db), 'desktop').list('a'))
      .instances,
  ).toEqual([]);
});
describe('Agent registry with real SQLite persistence', () => {
  it('seeds local defaults and persists a created instance across reload', async () => {
    const { db, registry } = setup();
    await new LocalAgentRepository(db).initializeNewProfile('a');
    expect((await registry.list('a')).instances.map((item) => item.instanceId).sort()).toEqual(
      defaultInstanceIds,
    );
    expect(await db.getAll('SELECT * FROM ai_agent_instances')).toEqual([]);
    await registry.execute('a', { action: 'create', instance });
    const reloaded = new AgentInstanceRegistry(new AgentInstancePowerSyncRepository(db), 'desktop');
    expect((await reloaded.list('a')).instances).toContainEqual(expect.objectContaining(instance));
    expect((await reloaded.list('b')).instances).toEqual([]);
    const web = setup('web').registry;
    expect((await web.list('a')).instances).toEqual([]);
    await expect(web.execute('a', { action: 'create', instance })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
  it('rejects Web deletion before owner lookup while Desktop hides cross-owner instances', async () => {
    const { db, registry } = setup();
    await registry.execute('a', { action: 'create', instance });
    const web = new AgentInstanceRegistry(new AgentInstancePowerSyncRepository(db), 'web');
    const remove = {
      action: 'remove' as const,
      instanceId: instance.instanceId,
      expectedRevision: 1,
    };
    for (const owner of ['a', 'b']) {
      await expect(web.execute(owner, remove)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await web.list(owner)).toEqual({ instances: [], bindings: [] });
    }
    await expect(registry.execute('b', remove)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await registry.list('a')).instances).toContainEqual(expect.objectContaining(instance));
  });
  it('guards edits to persisted presets with revision checks', async () => {
    const { db, registry } = setup();
    await new LocalAgentRepository(db).initializeNewProfile('a');
    expect((await registry.list('a')).instances.map((item) => item.instanceId).sort()).toEqual(
      defaultInstanceIds,
    );
    await registry.execute('a', {
      action: 'create',
      instance: { ...instance, instanceId: 'codex-work', driver: 'codex' },
    });
    await registry.execute('a', {
      action: 'update',
      instanceId: 'codex',
      expectedRevision: 1,
      patch: {
        name: 'Personal',
        enabled: false,
        nativeConfig: {
          executablePath: '/custom/codex',
          homePath: '/custom/home',
          writeScopes: ['goals:write'],
        },
      },
    });
    expect(
      (await new LocalAgentRepository(db).listConnections('a')).find(
        (entry) => entry.instanceSlug === 'codex',
      ),
    ).toMatchObject({ name: 'Personal', enabled: false });
    expect(
      (await registry.list('a')).instances.filter((item) => item.instanceId === 'codex'),
    ).toEqual([expect.objectContaining({ name: 'Personal', enabled: false, revision: 2 })]);
    expect(
      (await registry.list('a')).instances.some((item) => item.instanceId === 'codex-work'),
    ).toBe(true);
    await expect(
      registry.execute('a', {
        action: 'update',
        instanceId: 'codex',
        expectedRevision: 0,
        patch: { name: 'Stale' },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      registry.execute('a', { action: 'remove', instanceId: 'codex', expectedRevision: 1 }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await registry.execute('a', { action: 'reset', instanceId: 'codex', expectedRevision: 2 });
    expect(
      (await new LocalAgentRepository(db).listConnections('a')).find(
        (entry) => entry.instanceSlug === 'codex',
      ),
    ).toMatchObject({
      enabled: true,
      executablePath: 'codex',
      writeScopes: [],
    });
    expect(
      (await new LocalAgentRepository(db).listConnections('a')).find(
        (entry) => entry.instanceSlug === 'codex',
      )?.homePath,
    ).toBeUndefined();
    expect(
      (await registry.list('a')).instances.find((item) => item.instanceId === 'codex')?.revision,
    ).toBe(3);
  });
  it('protects a claim committed after the deletion precheck', async () => {
    const { db, registry } = setup();
    const repository = new AgentInstancePowerSyncRepository(db);
    await registry.execute('owner', { action: 'create', instance });
    expect(await repository.hasConversationBindings('owner', instance.instanceId)).toBe(false);
    await repository.claimConversationInstance('owner', 'racing-chat', instance.instanceId);
    await expect(repository.remove('owner', instance.instanceId, 1)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(
      (await registry.list('owner')).instances.some(
        (row) => row.instanceId === instance.instanceId,
      ),
    ).toBe(true);
  });

  it('rejects a claim committed after deletion without creating an orphan', async () => {
    const { db, registry } = setup();
    const repository = new AgentInstancePowerSyncRepository(db);
    await registry.execute('owner', { action: 'create', instance });
    await repository.remove('owner', instance.instanceId, 1);
    await expect(
      repository.claimConversationInstance('owner', 'racing-chat', instance.instanceId),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await repository.getConversationInstance('owner', 'racing-chat')).toBeNull();
  });

  it('switches enabled local instances within one conversation and rejects invalid targets without changing selection', async () => {
    const { db, registry } = setup('desktop');
    const repository = new AgentInstancePowerSyncRepository(db);
    await db.execute(
      'INSERT INTO ai_provider_configs (id, identity_id, default_model, available_models, is_active) VALUES (?, ?, ?, ?, ?)',
      ['provider-1', 'owner', 'model-1', '[{"id":"model-1"}]', 1],
    );
    for (const instanceId of ['first', 'second']) {
      await registry.execute('owner', { action: 'create', instance: { ...instance, instanceId } });
    }
    const selection = {
      owner: 'owner',
      conversationId: 'same-chat',
      providerId: 'provider-1',
      modelId: 'model-1',
    };
    await registry.assertTurnSelection({ ...selection, agentInstanceId: 'first' });
    await registry.assertTurnSelection({ ...selection, agentInstanceId: 'second' });
    expect(await repository.getConversationSelection('owner', 'same-chat')).toEqual({
      agentInstanceId: 'second',
      providerId: 'provider-1',
      modelId: 'model-1',
    });
    await expect(
      registry.assertTurnSelection({
        ...selection,
        agentInstanceId: 'first',
        providerId: 'missing',
      }),
    ).rejects.toMatchObject({ code: 'AI_CONFIGURATION_REQUIRED' });
    expect(await repository.getConversationInstance('owner', 'same-chat')).toBe('second');
    expect(await repository.getConversationInstance('other-owner', 'same-chat')).toBeNull();
  });

  it('claims a new conversation to one enabled local instance and refuses cross-agent fallback', async () => {
    const { db, registry } = setup('desktop');
    await db.execute(
      'INSERT INTO ai_provider_configs (id, identity_id, default_model, available_models, is_active) VALUES (?, ?, ?, ?, ?)',
      ['provider-1', 'owner', 'model-1', '[{"id":"model-1"}]', 1],
    );
    await registry.execute('owner', { action: 'create', instance });
    await registry.assertTurnSelection({ owner: 'owner', conversationId: 'legacy' });
    expect(
      await new AgentInstancePowerSyncRepository(db).getConversationInstance('owner', 'legacy'),
    ).toBeNull();
    const valid = {
      owner: 'owner',
      conversationId: 'new',
      agentInstanceId: 'codex-anyrouter',
      providerId: 'provider-1',
      modelId: 'model-1',
    };
    await expect(
      registry.assertTurnSelection({ ...valid, providerId: 'provider-other' }),
    ).rejects.toMatchObject({ code: 'AI_CONFIGURATION_REQUIRED' });
    await expect(registry.assertTurnSelection({ ...valid, modelId: '' })).rejects.toMatchObject({
      code: 'AI_CONFIGURATION_REQUIRED',
    });
    await expect(
      registry.assertTurnSelection({ ...valid, agentInstanceId: 'mastra' }),
    ).rejects.toMatchObject({ code: 'AI_CONFIGURATION_REQUIRED' });
    await registry.assertTurnSelection(valid);
    await registry.assertTurnSelection(valid);
    expect(
      await registry.execute('owner', { action: 'conversation_selection', conversationId: 'new' }),
    ).toEqual({
      agentInstanceId: 'codex-anyrouter',
      providerId: 'provider-1',
      modelId: 'model-1',
    });
    expect(
      await registry.execute('someone', {
        action: 'conversation_selection',
        conversationId: 'new',
      }),
    ).toBeNull();
    const reopened = new AgentInstanceRegistry(new AgentInstancePowerSyncRepository(db), 'desktop');
    expect(
      await new AgentInstancePowerSyncRepository(db).getConversationInstance('owner', 'new'),
    ).toBe('codex-anyrouter');
    expect(
      await new AgentInstancePowerSyncRepository(db).getConversationInstance('someone', 'new'),
    ).toBeNull();
    await expect(
      reopened.assertTurnSelection({ owner: 'owner', conversationId: 'new' }),
    ).rejects.toMatchObject({ code: 'AI_CONFIGURATION_REQUIRED' });
    await expect(
      reopened.assertTurnSelection({ ...valid, agentInstanceId: 'mastra' }),
    ).rejects.toMatchObject({ code: 'AI_CONFIGURATION_REQUIRED' });
    const snapshot = await registry.list('owner');
    const agent = snapshot.instances.find((value) => value.instanceId === 'codex-anyrouter')!;
    await registry.execute('owner', {
      action: 'update',
      instanceId: agent.instanceId,
      expectedRevision: agent.revision,
      patch: { enabled: false },
    });
    await expect(reopened.assertTurnSelection(valid)).rejects.toMatchObject({
      code: 'AI_CONFIGURATION_REQUIRED',
    });
    const current = (await registry.list('owner')).instances.find(
      (entry) => entry.instanceId === 'codex-anyrouter',
    )!;
    await expect(
      registry.execute('owner', {
        action: 'remove',
        instanceId: current.instanceId,
        expectedRevision: current.revision,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await db.getAll('SELECT instance_id FROM ai_agent_conversation_bindings')).toEqual([
      { instance_id: 'codex-anyrouter' },
    ]);
  });

  it('rejects retired drivers without writing execution configuration', async () => {
    const { db, registry } = setup();
    await expect(
      registry.execute('a', {
        action: 'create',
        instance: { ...instance, driver: 'mastra' },
      } as never),
    ).rejects.toThrow();
    expect(await db.getAll('SELECT * FROM ai_agent_instances')).toEqual([]);
    expect(await new LocalAgentRepository(db).listConnections('a')).toEqual([]);
  });
  it('rejects provider binding on an external instance without changing its revision', async () => {
    const { db, registry } = setup();
    await new LocalAgentRepository(db).initializeNewProfile('a');
    await expect(
      registry.execute('a', {
        action: 'bind',
        instanceId: 'codex',
        expectedRevision: 1,
        connectionId: 'provider',
        modelId: 'model',
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(
      (await registry.list('a')).instances.find((entry) => entry.instanceId === 'codex'),
    ).toMatchObject({ revision: 1 });
  });
  it('projects legacy default-slug connection as canonical default rather than duplicating it', async () => {
    const { db, registry } = setup();
    const legacyStore = new LocalAgentRepository(db);
    const saved = await legacyStore.createConnection('owner', {
      driver: 'codex',
      name: 'Original default',
      instanceSlug: 'codex-default',
      executablePath: 'codex',
      enabled: true,
      writeScopes: [],
    });
    const list = (await registry.list('owner')).instances;
    expect(list.filter((value) => value.instanceId === 'codex')).toHaveLength(1);
    expect(list.find((value) => value.instanceId === 'codex')).toMatchObject({
      name: 'Original default',
      legacyConnectionId: saved.id,
    });
    expect(list.some((value) => value.instanceId === 'codex-default')).toBe(false);
  });
  it('persists native instances via the existing LocalAgentConnection authority', async () => {
    const { db, registry } = setup();
    const saved = await registry.execute('owner', {
      action: 'create',
      instance: { ...instance, instanceId: 'codex-work', driver: 'codex' },
    });
    expect(saved).toMatchObject({ instanceId: 'codex-work', driver: 'codex', revision: 1 });
    const local = new LocalAgentRepository(db);
    const records = await local.listConnections('owner');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ instanceSlug: 'codex-work', driver: 'codex' });
    expect(
      (await registry.list('owner')).instances.filter((item) => item.instanceId === 'codex-work'),
    ).toHaveLength(1);
  });

  it('isolates Profile databases and owners and preserves native UUID/session/history', async () => {
    const { db, registry } = setup();
    const legacyStore = new LocalAgentRepository(db);
    const legacy = await legacyStore.createConnection('a', {
      driver: 'codex',
      name: 'Existing',
      executablePath: 'codex',
      enabled: true,
      writeScopes: [],
      instanceSlug: 'codex-work',
    });
    const chat = await legacyStore.createConversation('a', {
      connectionId: legacy.id,
      modelId: 'model',
      name: 'Old chat',
    });
    await legacyStore.bindSession('a', chat.id, 'native-session');
    const imported = (await registry.list('a')).instances.find(
      (item) => item.instanceId === 'codex-work',
    )!;
    expect(imported.legacyConnectionId).toBe(legacy.id);
    await registry.execute('a', {
      action: 'update',
      instanceId: imported.instanceId,
      expectedRevision: imported.revision,
      patch: { name: 'Renamed', enabled: false },
    });
    expect(await legacyStore.getConnection('a', legacy.id)).toMatchObject({
      id: legacy.id,
      name: 'Renamed',
      enabled: false,
    });
    expect(await legacyStore.getConversation('a', chat.id)).toMatchObject({
      connectionId: legacy.id,
      nativeSessionId: 'native-session',
    });
    expect((await registry.list('b')).instances.some((item) => item.legacyConnectionId)).toBe(
      false,
    );
    expect(
      (await setup().registry.list('a')).instances.some((item) => item.legacyConnectionId),
    ).toBe(false);
    await expect(
      registry.execute('b', {
        action: 'update',
        instanceId: 'codex-work',
        expectedRevision: imported.revision,
        patch: { name: 'Intrusion' },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
  it('removes an unreferenced native instance with CAS but protects its existing conversation', async () => {
    const { db, registry } = setup();
    const local = new LocalAgentRepository(db);
    const created = await local.createConnection('owner', {
      driver: 'codex',
      name: 'Work',
      instanceSlug: 'codex-work',
      executablePath: 'codex',
      enabled: true,
      writeScopes: [],
    });
    await registry.execute('owner', {
      action: 'remove',
      instanceId: 'codex-work',
      expectedRevision: 1,
    });
    expect(await local.listConnections('owner')).toEqual([]);
    const protectedConnection = await local.createConnection('owner', {
      driver: 'codex',
      name: 'Work',
      instanceSlug: 'codex-work',
      executablePath: 'codex',
      enabled: true,
      writeScopes: [],
    });
    await local.createConversation('owner', {
      connectionId: protectedConnection.id,
      modelId: 'm',
      name: 'Keep',
    });
    await expect(
      registry.execute('owner', {
        action: 'remove',
        instanceId: 'codex-work',
        expectedRevision: 1,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await local.listConnections('owner'))[0]?.id).toBe(protectedConnection.id);
    expect(protectedConnection.id).not.toBe(created.id);
  });

  it('projects colliding old default slugs into distinct stable identities without losing UUIDs', async () => {
    const { db, registry } = setup();
    const local = new LocalAgentRepository(db);
    const input = {
      driver: 'codex' as const,
      name: 'Same',
      executablePath: 'codex',
      enabled: true,
      writeScopes: [],
    };
    const first = await local.createConnection('owner', { ...input, instanceSlug: 'codex' });
    const second = await local.createConnection('owner', {
      ...input,
      instanceSlug: 'codex-default',
    });
    const snapshot = await registry.list('owner');
    const native = snapshot.instances.filter((entry) => entry.legacyConnectionId);
    expect(native).toHaveLength(2);
    expect(new Set(native.map((entry) => entry.instanceId)).size).toBe(2);
    expect(native.find((entry) => entry.instanceId === 'codex')?.legacyConnectionId).toBe(first.id);
    expect(native.map((entry) => entry.legacyConnectionId).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    expect(await registry.list('owner')).toEqual(snapshot);
    const secondIdentity = native.find(
      (entry) => entry.legacyConnectionId === second.id,
    )?.instanceId;
    await registry.execute('owner', { action: 'reset', instanceId: 'codex', expectedRevision: 1 });
    expect(
      (await registry.list('owner')).instances.find(
        (entry) => entry.legacyConnectionId === second.id,
      )?.instanceId,
    ).toBe(secondIdentity);
  });
});

it('materializes AGY with its canonical ACP executable and preserves owner isolation', async () => {
  const { db, registry } = setup();
  expect((await registry.list('owner')).instances.some((i) => i.driver === 'antigravity')).toBe(
    false,
  );
  await registry.execute('owner', {
    action: 'create',
    instance: {
      ...instance,
      driver: 'antigravity',
      instanceId: 'antigravity',
      name: 'Antigravity (AGY)',
    },
  });
  const local = new LocalAgentRepository(db);
  const connections = (await local.listConnections('owner')).filter(
    (c) => c.driver === 'antigravity',
  );
  expect(connections).toHaveLength(1);
  expect(connections[0]).toMatchObject({
    driver: 'antigravity',
    executablePath: 'agy_acp_server',
    enabled: true,
  });
  await registry.execute('owner', {
    action: 'reset',
    instanceId: 'antigravity',
    expectedRevision: 1,
  });
  expect((await local.listConnections('owner')).find((c) => c.driver === 'antigravity')?.id).toBe(
    connections[0].id,
  );
  expect(await local.listConnections('other-owner')).toHaveLength(0);
  const web = setup('web').registry;
  await expect(
    web.execute('owner', {
      action: 'create',
      instance: {
        instanceId: 'agy',
        driver: 'antigravity',
        name: 'AGY',
        accentColor: '#6469da',
        enabled: true,
      },
    }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

it('stops a live native turn once disabling its instance through the Registry commits', async () => {
  const db = createLocalAgentSqlite();
  databases.push(db);
  const store = new LocalAgentRepository(db);
  const connection = await store.createConnection('owner', {
    driver: 'codex',
    name: 'Codex',
    instanceSlug: 'codex',
    executablePath: '/fake/codex',
    enabled: true,
    writeScopes: [],
  });
  const conversation = await store.createConversation('owner', {
    connectionId: connection.id,
    modelId: 'model',
    name: 'Chat',
  });
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let cancelled = false;
  const runtime = new LocalAgentRuntime({
    store,
    cwd: '/tmp',
    createDriver: () => ({
      async *run(): AsyncGenerator<NativeAgentEvent> {
        yield { type: 'delta', content: 'partial' };
        await Promise.race([wait, new Promise((resolve) => setTimeout(resolve, 250))]);
        yield { type: 'completed' };
      },
      cancel() {
        cancelled = true;
        release();
      },
      async close() {
        release();
      },
      respond: () => false,
      async probe() {
        return { status: 'ready' as const, models: [{ id: 'model', name: 'Model' }] };
      },
    }),
  });
  const registry = new AgentInstanceRegistry(new AgentInstancePowerSyncRepository(db), 'desktop', {
    cancelConnection: (owner, id) => runtime.cancelConnection(owner, id),
  });
  const stream = runtime.dispatchMessage({
    identityId: 'owner',
    conversationId: conversation.id,
    content: 'Hello',
  });
  const events = [];
  const started = await stream.next();
  events.push(started.value);
  await registry.execute('owner', {
    action: 'update',
    instanceId: 'codex',
    expectedRevision: 1,
    patch: { enabled: false },
  });
  for await (const event of stream) events.push(event);
  expect(cancelled).toBe(true);
  expect(events.some((event) => event?.type === 'assistant.run.cancelled')).toBe(true);
  expect(events.some((event) => event?.type === 'assistant.run.completed')).toBe(false);
  await runtime.dispose();
});

it('keeps a live native turn running when a stale Registry write loses the revision CAS', async () => {
  const db = createLocalAgentSqlite();
  databases.push(db);
  const store = new LocalAgentRepository(db);
  const connection = await store.createConnection('owner', {
    driver: 'codex',
    name: 'Codex',
    instanceSlug: 'codex',
    executablePath: '/fake/codex',
    enabled: true,
    writeScopes: [],
  });
  const conversation = await store.createConversation('owner', {
    connectionId: connection.id,
    modelId: 'model',
    name: 'Chat',
  });
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let cancelled = false;
  const runtime = new LocalAgentRuntime({
    store,
    cwd: '/tmp',
    createDriver: () => ({
      async *run(): AsyncGenerator<NativeAgentEvent> {
        yield { type: 'delta', content: 'partial' };
        await wait;
        yield { type: 'completed' };
      },
      cancel() {
        cancelled = true;
        release();
      },
      async close() {},
      respond: () => false,
      async probe() {
        return { status: 'ready' as const, models: [{ id: 'model', name: 'Model' }] };
      },
    }),
  });
  const repository = new AgentInstancePowerSyncRepository(db);
  // A second writer commits between the Registry's snapshot read and its write,
  // so the repository CAS (not the Registry pre-check) rejects the stale write.
  const racing = Object.create(repository) as AgentInstancePowerSyncRepository;
  racing.replace = async (owner, next, expectedRevision) => {
    await repository.replace(owner, { ...next, name: 'Concurrent' }, expectedRevision);
    return repository.replace(owner, next, expectedRevision);
  };
  const registry = new AgentInstanceRegistry(racing, 'desktop', {
    cancelConnection: (owner, id) => runtime.cancelConnection(owner, id),
  });
  const stream = runtime.dispatchMessage({
    identityId: 'owner',
    conversationId: conversation.id,
    content: 'Hello',
  });
  const events = [(await stream.next()).value];
  await expect(
    registry.execute('owner', {
      action: 'update',
      instanceId: 'codex',
      expectedRevision: 1,
      patch: { enabled: false },
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(cancelled).toBe(false);
  release();
  for await (const event of stream) events.push(event);
  expect(events.some((event) => event?.type === 'assistant.run.completed')).toBe(true);
  expect(events.some((event) => event?.type === 'assistant.run.cancelled')).toBe(false);
  await runtime.dispose();
});

it('isolates two native Homes and retires only the edited instance authorization', async () => {
  const { db } = setup();
  const root = await mkdtemp(join(tmpdir(), 'mf-native-home-isolation-'));
  const homeA = join(root, 'home-a');
  const homeB = join(root, 'home-b');
  const script = join(root, 'codex-fixture.cjs');
  const store = new LocalAgentRepository(db);
  const repository = new AgentInstancePowerSyncRepository(db);
  const authA = JSON.stringify({ tokens: { account_id: 'fixture-a' } });
  const authB = JSON.stringify({ tokens: { account_id: 'fixture-b' } });
  const changes: unknown[] = [];
  const runtime = new LocalAgentRuntime({
    store,
    cwd: root,
    onSnapshotChange(change) {
      changes.push(change);
    },
    createDriver: (connection) =>
      new CodexDriver(
        connection,
        root,
        (options) =>
          new NativeRpcTransport({
            ...options,
            executable: options.executable,
            args: [script],
            requestTimeoutMs: 2_000,
          }),
      ),
  });
  const registry = new AgentInstanceRegistry(repository, 'desktop', {
    cancelConnection: (owner, id) => runtime.cancelConnection(owner, id),
  });
  try {
    await Promise.all([mkdir(homeA), mkdir(homeB)]);
    await Promise.all([
      writeFile(join(homeA, 'auth.json'), authA),
      writeFile(join(homeB, 'auth.json'), authB),
    ]);
    await writeFile(
      script,
      `
      const home=process.env.CODEX_HOME;
      const isA=home===${JSON.stringify(homeA)};
      if(!isA&&home!==${JSON.stringify(homeB)})process.exit(9);
      const send=frame=>process.stdout.write(JSON.stringify(frame)+'\\n');
      const model=isA?'model-a':'model-b';
      require('readline').createInterface({input:process.stdin}).on('line',line=>{
        const m=JSON.parse(line);
        const reply=result=>send({id:m.id,result});
        if(m.method==='initialize')reply({userAgent:'codex/0.154.0 (fixture)'});
        if(m.method==='account/read')reply({account:isA?{type:'chatgpt',email:'owner-a@example.test',planType:'team'}:null,requiresOpenaiAuth:false});
        if(m.method==='model/list')reply({data:[{id:model,model,displayName:model}],nextCursor:null});
        if(m.method==='thread/start')reply({thread:{id:'fixture-thread'}});
        if(m.method==='turn/interrupt')reply({});
        if(m.method==='turn/start'){
          reply({turn:{id:'fixture-turn'}});
          send({method:'turn/started',params:{threadId:'fixture-thread',turn:{id:'fixture-turn'}}});
          send({method:'item/agentMessage/delta',params:{threadId:'fixture-thread',turnId:'fixture-turn',itemId:'m',delta:'Partial'}});
          send({id:900,method:'item/commandExecution/requestApproval',params:{threadId:'fixture-thread',turnId:'fixture-turn',itemId:'cmd',command:'pwd',reason:'Fixture',grantRoot:home}});
        }
      });
    `,
    );
    const identityA = 'codex-home-a';
    const identityB = 'codex-home-b';
    for (const [instanceId, homePath] of [
      [identityA, homeA],
      [identityB, homeB],
    ]) {
      await registry.execute('a', {
        action: 'create',
        instance: {
          ...instance,
          instanceId,
          nativeConfig: {
            executablePath: process.execPath,
            homePath,
            writeScopes: instanceId === identityA ? [] : ['goals:write'],
            nativePermissionMode: instanceId === identityA ? 'supervised' : 'auto-approve',
          },
        },
      });
    }
    const [a, b] = await Promise.all(
      [identityA, identityB].map(async (slug) => {
        const result = (await registry.list('a')).instances.find(
          (item) => item.instanceId === slug,
        )!;
        return store.getConnection('a', result.legacyConnectionId!);
      }),
    );
    expect(a.id).not.toBe(b.id);
    expect(a).toMatchObject({
      homePath: homeA,
      writeScopes: [],
      nativePermissionMode: 'supervised',
    });
    expect(b).toMatchObject({
      homePath: homeB,
      writeScopes: ['goals:write'],
      nativePermissionMode: 'auto-approve',
    });
    expect(a.executablePath).toBe(b.executablePath);
    const [observedA, observedB] = await Promise.all([
      runtime.probeConnection('a', a.id),
      runtime.probeConnection('a', b.id),
    ]);
    expect(observedA).toMatchObject({
      status: 'ready',
      models: [{ id: 'model-a' }],
      account: { email: 'owner-a@example.test' },
      modelVisibilityContext: expect.stringMatching(/^mvc1:/),
    });
    expect(observedB).toMatchObject({ status: 'ready', models: [{ id: 'model-b' }] });
    expect(observedB).not.toHaveProperty('account');
    expect(observedB).not.toHaveProperty('modelVisibilityContext');
    expect(changes.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(changes)).not.toContain('owner-a@example.test');
    expect(await runtime.cachedCatalogConnection('other', a.id)).toBeNull();
    const conversation = await store.createConversation('a', {
      connectionId: a.id,
      modelId: 'model-a',
      name: 'Test',
    });
    const stream = runtime.dispatchMessage({
      identityId: 'a',
      conversationId: conversation.id,
      content: 'Fixture request',
    });
    const eventTypes = [];
    for await (const event of stream) {
      eventTypes.push(event.type);
      if (event.type !== 'assistant.request.required') continue;
      const response = {
        runId: event.runId,
        conversationId: conversation.id,
        requestId: event.data.requestId,
        response: { type: 'permission' as const, decision: 'approve_once' as const },
      };
      expect(runtime.respond('other', response)).toBe(false);
      await registry.execute('a', {
        action: 'update',
        instanceId: identityA,
        expectedRevision: a.revision,
        patch: { nativeConfig: { nativePermissionMode: 'auto-approve' } },
      });
      expect(runtime.respond('a', response)).toBe(false);
    }
    expect(eventTypes).toContain('assistant.request.required');
    expect(eventTypes).toContain('assistant.run.cancelled');
    expect(eventTypes).not.toContain('assistant.run.completed');
    expect(await runtime.cachedCatalogConnection('a', a.id)).toBeNull();
    expect(await runtime.cachedCatalogConnection('a', b.id)).toEqual(observedB);
    expect(await store.getConversation('a', conversation.id)).toMatchObject({ connectionId: a.id });
    await registry.execute('a', {
      action: 'remove',
      instanceId: identityB,
      expectedRevision: b.revision,
    });
    expect((await registry.list('a')).instances.map((item) => item.instanceId)).toEqual([
      identityA,
    ]);
    expect(await readFile(join(homeA, 'auth.json'), 'utf8')).toBe(authA);
    expect(await readFile(join(homeB, 'auth.json'), 'utf8')).toBe(authB);
  } finally {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
