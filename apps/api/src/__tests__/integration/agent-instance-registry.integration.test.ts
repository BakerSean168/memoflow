import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@memoflow/database';
import { AgentInstanceRegistry, createAIPrismaRepositories } from '@memoflow/ai';
import { afterAll, beforeAll, expect, it } from 'vitest';

const databaseName = `memoflow_agent_registry_integration_${randomUUID().replaceAll('-', '')}`;
const sourceUrl = process.env.TEST_DATABASE_URL;
if (!sourceUrl) throw new Error('TEST_DATABASE_URL is required');
const admin = new Client({ connectionString: sourceUrl });
const url = new URL(sourceUrl);
url.pathname = `/${databaseName}`;
const sql = new Client({ connectionString: url.toString() });
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: url.toString() }) });
const repository = createAIPrismaRepositories(prisma).agentInstanceRepository;
const registry = new AgentInstanceRegistry(repository, 'desktop');
let created = false;
beforeAll(async () => {
  await admin.connect();
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  created = true;
  await sql.connect();
  await sql.query(`
    CREATE TABLE accounts (id TEXT PRIMARY KEY);
    CREATE TABLE ai_provider_configs (
      id TEXT PRIMARY KEY, identity_id TEXT NOT NULL REFERENCES accounts(id), name TEXT,
      credential_ref TEXT, default_model TEXT, available_models TEXT DEFAULT '[]',
      is_default BOOLEAN DEFAULT FALSE, is_active BOOLEAN DEFAULT TRUE,
      version INTEGER NOT NULL DEFAULT 1, deleted_at TIMESTAMP(3)
    );
    CREATE TABLE ai_conversations (id TEXT PRIMARY KEY, identity_id TEXT NOT NULL REFERENCES accounts(id));
    INSERT INTO accounts VALUES ('owner'), ('other');
    INSERT INTO ai_provider_configs (id,identity_id,name,credential_ref,default_model) VALUES ('provider','owner','Original','opaque-original-ref','model');
    INSERT INTO ai_conversations VALUES ('conversation','owner');
  `);
  await sql.query(
    readFileSync(
      resolve(
        import.meta.dirname,
        '../../../../../packages/database/prisma/migrations/add-ai-agent-instance-registry.sql',
      ),
      'utf8',
    ),
  );
  // This fixture exercises the Desktop registry with Prisma persistence. The
  // production migration above targets Web and deliberately forbids native
  // drivers; remove only that surface guard from this isolated test database.
  await sql.query(
    'ALTER TABLE ai_agent_instances DROP CONSTRAINT ai_agent_instances_web_driver_check',
  );
});
afterAll(async () => {
  await prisma.$disconnect();
  await sql.end();
  if (created) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
  await admin.end();
});

it('uses real Prisma transactions for Owner/CAS, mutable conversation selection, restart and deletion protection', async () => {
  for (const instanceId of ['codex-one', 'codex-two']) {
    await registry.execute('owner', {
      action: 'create',
      instance: {
        instanceId,
        driver: 'codex',
        name: instanceId,
        accentColor: '#6469da',
        enabled: true,
      },
    });
  }
  await expect(
    registry.execute('other', {
      action: 'update',
      instanceId: 'codex-one',
      expectedRevision: 1,
      patch: { name: 'Intruder' },
    }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  const saves = await Promise.allSettled(
    ['First', 'Second'].map((name) =>
      registry.execute('owner', {
        action: 'update',
        instanceId: 'codex-one',
        expectedRevision: 1,
        patch: { name },
      }),
    ),
  );
  expect(saves.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const failedSave = saves.find((result) => result.status === 'rejected');
  expect(failedSave).toMatchObject({ reason: { code: 'CONFLICT' } });
  expect(
    (await registry.list('owner')).instances.find((row) => row.instanceId === 'codex-one')
      ?.revision,
  ).toBe(2);
  const claims = await Promise.allSettled(
    ['codex-one', 'codex-two'].map((agentInstanceId) =>
      registry.assertTurnSelection({
        owner: 'owner',
        conversationId: 'conversation',
        agentInstanceId,
        providerId: 'provider',
        modelId: 'model',
      }),
    ),
  );
  // Agent configuration updates still use CAS above. A conversation selection
  // is now mutable between turns: both valid selections can commit, with exactly
  // one current binding. Runtime turn reservations prevent overlapping execution.
  expect(claims).toEqual([
    { status: 'fulfilled', value: undefined },
    { status: 'fulfilled', value: undefined },
  ]);
  const concurrentSelection = await repository.getConversationSelection('owner', 'conversation');
  expect(['codex-one', 'codex-two']).toContain(concurrentSelection?.agentInstanceId);
  expect(concurrentSelection).toMatchObject({ providerId: 'provider', modelId: 'model' });
  expect(
    (await sql.query('SELECT COUNT(*)::int AS count FROM ai_agent_conversation_bindings')).rows,
  ).toEqual([{ count: 1 }]);

  // Deterministic next-turn selection must survive process/repository recreation
  // without creating a second conversation or modifying Provider defaults.
  const agentInstanceId =
    concurrentSelection?.agentInstanceId === 'codex-one' ? 'codex-two' : 'codex-one';
  await registry.assertTurnSelection({
    owner: 'owner',
    conversationId: 'conversation',
    agentInstanceId,
    providerId: 'provider',
    modelId: 'model',
  });
  const reloaded = new AgentInstanceRegistry(
    createAIPrismaRepositories(prisma).agentInstanceRepository,
    'desktop',
  );
  expect(
    await reloaded.execute('owner', {
      action: 'conversation_selection',
      conversationId: 'conversation',
    }),
  ).toEqual({ agentInstanceId, providerId: 'provider', modelId: 'model' });
  expect(
    await reloaded.execute('other', {
      action: 'conversation_selection',
      conversationId: 'conversation',
    }),
  ).toBeNull();
  await expect(
    reloaded.assertTurnSelection({ owner: 'owner', conversationId: 'conversation' }),
  ).rejects.toMatchObject({ code: 'AI_CONFIGURATION_REQUIRED' });
  await expect(
    registry.execute('owner', {
      action: 'remove',
      instanceId: agentInstanceId,
      expectedRevision: agentInstanceId === 'codex-one' ? 2 : 1,
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(
    (await sql.query('SELECT credential_ref,default_model FROM ai_provider_configs')).rows,
  ).toEqual([{ credential_ref: 'opaque-original-ref', default_model: 'model' }]);
  expect((await sql.query('SELECT id,identity_id FROM ai_conversations')).rows).toEqual([
    { id: 'conversation', identity_id: 'owner' },
  ]);
});
