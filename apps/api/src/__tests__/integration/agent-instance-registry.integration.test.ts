import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@memoflow/database';
import { AgentInstanceRegistry, createAIPrismaRepositories } from '@memoflow/ai';
import type { AgentInstance } from '@memoflow/ai-contracts';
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
const registry = new AgentInstanceRegistry(repository, 'web');
const executableInstance: AgentInstance = {
  instanceId: 'codex-work',
  driver: 'codex',
  name: 'Codex Work',
  accentColor: '#6469da',
  enabled: true,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
};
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
  // The historical Web constraint only admitted the retired driver. The
  // current fixture stores owner-scoped external Agent identities instead.
  await sql.query(
    'ALTER TABLE ai_agent_instances DROP CONSTRAINT IF EXISTS ai_agent_instances_web_driver_check',
  );
  await sql.query(`
    INSERT INTO ai_agent_instances (id, identity_id, instance_id, driver, name, accent_color, enabled, revision)
    VALUES ('instance-owner', 'owner', 'codex-work', 'codex', 'Archived', '#6469da', TRUE, 3),
           ('instance-other', 'other', 'codex-other', 'codex', 'Other', '#6469da', TRUE, 1);
    INSERT INTO ai_agent_instance_bindings (id, identity_id, instance_id, connection_id, model_id)
    VALUES ('binding-owner', 'owner', 'codex-work', 'provider', 'model');
    INSERT INTO ai_agent_conversation_bindings
      (id, identity_id, conversation_id, provider_id, model_id, instance_id)
    VALUES ('conversation-binding', 'owner', 'conversation', 'provider', 'model', 'codex-work');
  `);
});
afterAll(async () => {
  await prisma.$disconnect();
  await sql.end();
  if (created) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
  await admin.end();
});

it('reads the owner-scoped archive', async () => {
  expect(await repository.list('owner')).toEqual({
    instances: [
      {
        instanceId: 'codex-work',
        driver: 'codex',
        name: 'Archived',
        accentColor: '#6469da',
        enabled: true,
        revision: 3,
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    ],
    bindings: [{ instanceId: 'codex-work', connectionId: 'provider', modelId: 'model' }],
  });
  expect(await repository.list('other')).toEqual({
    instances: [
      {
        instanceId: 'codex-other',
        driver: 'codex',
        name: 'Other',
        accentColor: '#6469da',
        enabled: true,
        revision: 1,
        createdAt: expect.any(Number),
        updatedAt: expect.any(Number),
      },
    ],
    bindings: [],
  });
  expect(await repository.hasConversationBindings('owner', 'codex-work')).toBe(true);
  expect(await repository.hasConversationBindings('other', 'codex-work')).toBe(false);
  expect(await repository.hasConnectionBindings('owner', 'provider')).toBe(true);
  expect(await repository.hasConnectionBindings('other', 'provider')).toBe(false);
});

it('returns only the caller-owned conversation selection from the shared archive', async () => {
  expect(await repository.getConversationSelection('owner', 'conversation')).toEqual({
    agentInstanceId: 'codex-work',
    providerId: 'provider',
    modelId: 'model',
  });
  expect(await repository.getConversationSelection('other', 'conversation')).toBeNull();
  expect(
    await registry.execute('owner', {
      action: 'conversation_selection',
      conversationId: 'conversation',
    }),
  ).toEqual({ agentInstanceId: 'codex-work', providerId: 'provider', modelId: 'model' });
  expect(
    await registry.execute('other', {
      action: 'conversation_selection',
      conversationId: 'conversation',
    }),
  ).toBeNull();
});

it('keeps the Prisma/Web host a read-only archive for every execution mutation', async () => {
  expect(await registry.list('owner')).toEqual({ instances: [], bindings: [] });
  await expect(repository.create('owner', executableInstance)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(repository.replace('owner', executableInstance, 1)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(repository.remove('owner', 'codex-work', 3)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(
    registry.execute('owner', {
      action: 'create',
      instance: {
        instanceId: 'codex-work',
        driver: 'codex',
        name: 'Codex Work',
        accentColor: '#6469da',
        enabled: true,
      },
    }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(
    (await sql.query('SELECT instance_id, driver FROM ai_agent_instances ORDER BY id')).rows,
  ).toEqual([
    { instance_id: 'codex-other', driver: 'codex' },
    { instance_id: 'codex-work', driver: 'codex' },
  ]);
});
