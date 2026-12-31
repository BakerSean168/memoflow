import { afterEach, expect, it, vi } from 'vitest';
import { PermissionSettingsSchema } from '@memoflow/ai-contracts';
import { createLocalAgentSqlite } from '../../testing/local-agent-sqlite';
import { authorize, executeAuthorized } from './authorize';
import { PERMISSION_OPERATIONS } from './operation-catalog';
import { migrateLegacyPermissions, selectApplicationAccess } from './permission-migration';
import { evaluatePermission } from './permission-policy';
import { PermissionLocalRepository } from './permission-powersync.repository';
import {
  PermissionRevisionConflictError,
  PermissionStorageInvalidError,
} from './permission.repository';
import { permissionId } from './permission-storage';

const profiles: ReturnType<typeof createLocalAgentSqlite>[] = [];
afterEach(() => profiles.splice(0).forEach((db) => db.close()));
function profile() {
  const db = createLocalAgentSqlite();
  profiles.push(db);
  return { db, repository: new PermissionLocalRepository(db) };
}
const owner = 'owner';
const input = {
  owner,
  agentId: 'agent',
  applicationId: 't3:agent',
  operationId: 'task.delete_permanent',
};
const create = { ...input, operationId: 'task.create' };
const legacy = { preset: 'full_auto', revision: 1, agentPresets: {} } as const;
const oldClientSchema = PermissionSettingsSchema.omit({ applicationAccess: true, migration: true });

it.each(['read_only', 'confirm_each', 'on_demand', 'full_auto', 'custom'] as const)(
  'upgrades an old %s database without adding automatic operations, including on restart and rollback',
  async (preset) => {
    const { db, repository } = profile();
    const original = {
      ...legacy,
      preset,
      revision: 7,
      customMatrix: { task: { create: 'allow', update: 'deny', read: 'deny' } },
    } as const;
    await db.execute(
      'CREATE TABLE ai_permission_settings_local (id TEXT PRIMARY KEY, identity_id TEXT, revision INTEGER, record_json TEXT, updated_at TEXT)',
    );
    await db.execute('INSERT INTO ai_permission_settings_local VALUES (?, ?, 7, ?, ?)', [
      permissionId(owner, 'settings'),
      owner,
      JSON.stringify(original),
      'old',
    ]);
    const migrated = await migrateLegacyPermissions(repository, owner);
    expect(migrated).toMatchObject({
      ...original,
      revision: 8,
      migration: { version: 1, scope: 'profile', sourceRevision: 7, origin: 'stored' },
    });
    expect(await migrateLegacyPermissions(new PermissionLocalRepository(db), owner)).toEqual(
      migrated,
    );
    const row = await db.get<{ record_json: string }>(
      'SELECT record_json FROM ai_permission_settings_local',
    );
    const fallback = oldClientSchema.parse(JSON.parse(row.record_json));
    const rules = await repository.listRules(owner);
    for (const { id: operationId } of PERMISSION_OPERATIONS) {
      const context = { agentId: input.agentId, operationId };
      const before = evaluatePermission({ ...original, ...context }).decision;
      const upgraded = await authorize(repository, { ...input, operationId });
      expect(upgraded.decision, operationId).toBe(before);
      const rolledBack = evaluatePermission({
        ...fallback,
        ...context,
        globalRules: rules,
      }).decision;
      if (before !== 'allow') expect(rolledBack, operationId).not.toBe('allow');
    }
  },
);

it('distinguishes provisioning from missing settings and keeps owner, Profile and application choices separate', async () => {
  const { repository } = profile();
  const other = profile().repository;
  expect((await migrateLegacyPermissions(repository, owner)).migration?.origin).toBe('implicit');
  expect((await authorize(repository, create)).decision).toBe('ask');
  await migrateLegacyPermissions(other, owner, undefined, 'new-identity');
  expect((await authorize(other, create)).decision).toBe('allow');
  expect((await authorize(other, input)).decision).toBe('ask');
  expect(
    (
      await authorize(other, {
        ...create,
        applicationId: 'gateway:other',
        preAuthorizedWrite: true,
      })
    ).decision,
  ).toBe('deny');
  expect((await authorize(other, { ...create, owner: 'other' })).decision).toBe('ask');
  await selectApplicationAccess(repository, owner, input.applicationId, 'full-access', 1);
  expect((await authorize(other, input)).decision).toBe('ask');
  expect((await authorize(repository, { ...input, applicationId: 't3:other' })).decision).toBe(
    'ask',
  );
});

it('keeps pending approvals bound to a revision and cannot revive a revocation on rollback', async () => {
  const { db, repository } = profile();
  await repository.saveSettings(owner, legacy);
  expect((await authorize(repository, input)).decision).toBe('ask');
  const selected = await selectApplicationAccess(
    repository,
    owner,
    input.applicationId,
    'full-access',
    2,
  );
  expect(selected.applicationAccess?.grants[input.applicationId]).toEqual({
    mode: 'full-access',
    selectedAt: expect.any(Number),
    revision: 3,
  });
  const ask = vi.fn(async () => 'allow' as const);
  await expect(
    executeAuthorized(repository, { ...input, ask }, async () => 'deleted'),
  ).resolves.toBe('deleted');
  expect(ask).not.toHaveBeenCalled();
  await selectApplicationAccess(repository, owner, input.applicationId, 'auto', 3);
  const result = await authorize(repository, {
    ...input,
    ask: async () => {
      await selectApplicationAccess(repository, owner, input.applicationId, null, 4);
      return 'allow';
    },
  });
  expect(result).toMatchObject({ decision: 'deny', decidedBy: 'system' });
  await expect(repository.saveSettings(owner, { ...legacy, revision: 6 })).rejects.toBeInstanceOf(
    PermissionRevisionConflictError,
  );
  expect((await authorize(new PermissionLocalRepository(db), create)).decision).toBe('deny');
  expect((await authorize(repository, { ...input, operationId: 'task.read' })).decision).toBe(
    'deny',
  );
  const row = await db.get<{ record_json: string }>(
    'SELECT record_json FROM ai_permission_settings_local',
  );
  const fallback = oldClientSchema.parse(JSON.parse(row.record_json));
  expect(fallback.preset).toBe('read_only');
  const agentRules = (await repository.listRules(owner)).filter(
    (rule) => rule.agentId === input.agentId,
  );
  expect(
    evaluatePermission({
      ...fallback,
      agentRules,
      agentId: input.agentId,
      operationId: 'task.read',
    }).decision,
  ).toBe('deny');
  await selectApplicationAccess(repository, owner, input.applicationId, 'read-only', 5);
  expect((await authorize(repository, { ...input, operationId: 'task.read' })).decision).toBe(
    'allow',
  );
  expect((await authorize(repository, create)).decision).toBe('deny');
  await db.execute('UPDATE ai_permission_settings_local SET record_json = ?', [
    JSON.stringify(legacy),
  ]);
  await expect(authorize(repository, create)).rejects.toBeInstanceOf(PermissionStorageInvalidError);
});

it('rolls back an interrupted scope import, then imports exactly once under concurrent startup', async () => {
  const { db, repository } = profile();
  const agents = [{ agentId: input.agentId, writeScopes: ['goals:write'] }];
  await repository.getSettings(owner);
  await db.execute(`CREATE TRIGGER interrupt_import BEFORE INSERT ON ai_permission_rules_local
    WHEN (SELECT COUNT(*) FROM ai_permission_rules_local) = 2 BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  await expect(migrateLegacyPermissions(repository, owner, agents)).rejects.toThrow('interrupted');
  expect(await repository.listRules(owner)).toEqual([]);
  expect(await repository.getSettings(owner)).toBeNull();
  await db.execute('DROP TRIGGER interrupt_import');
  const upgrade = () => migrateLegacyPermissions(repository, owner, agents);
  const [one, two] = await Promise.all([upgrade(), upgrade()]);
  expect(one).toEqual(two);
  expect(one.migration?.origin).toBe('legacy-scopes');
  expect(await repository.listRules(owner)).toHaveLength(18);
  await selectApplicationAccess(repository, owner, input.applicationId, 'full-access', 1);
  expect((await authorize(repository, create)).decision).toBe('deny');
  expect((await authorize(repository, { ...create, operationId: 'goal.create' })).decision).toBe(
    'allow',
  );
});

it('keeps stricter agent, conversation and custom limits and ignores expired allows', async () => {
  const { repository } = profile();
  await repository.saveSettings(owner, {
    ...legacy,
    preset: 'custom',
    agentPresets: { restricted: 'read_only' },
    customMatrix: { task: { update: 'deny' } },
  });
  await repository.saveRule(owner, {
    id: 'expired',
    agentId: null,
    object: 'task',
    action: 'create',
    source: 'user',
    effect: 'allow',
    expiresAt: 1,
  });
  expect((await authorize(repository, create)).decision).toBe('ask');
  await selectApplicationAccess(repository, owner, input.applicationId, 'full-access', 2);
  expect((await authorize(repository, { ...create, agentId: 'restricted' })).decision).toBe('deny');
  expect(
    (await authorize(repository, { ...create, conversationPreset: 'confirm_each' })).decision,
  ).toBe('ask');
  expect((await authorize(repository, { ...create, operationId: 'task.update' })).decision).toBe(
    'deny',
  );
});

it.each(['{', '{}', '{"preset":"future","revision":1}', '{"preset":"full_auto","revision":2}'])(
  'never treats a damaged row as an installation (%s)',
  async (record) => {
    const { db, repository } = profile();
    await repository.saveSettings(owner, legacy);
    await db.execute('UPDATE ai_permission_settings_local SET record_json = ?', [record]);
    const work = vi.fn();
    await expect(executeAuthorized(repository, create, work)).rejects.toBeInstanceOf(
      PermissionStorageInvalidError,
    );
    expect(work).not.toHaveBeenCalled();
  },
);

it('reads scopes from the same offline Profile and ignores other owners and disabled grants', async () => {
  const { db, repository } = profile();
  for (const [id, identity, enabled] of [
    ['agent', owner, false],
    ['other', 'foreign', true],
  ] as const) {
    await db.execute(
      'INSERT INTO ai_local_agent_connections (id, identity_id, record_json) VALUES (?,?,?)',
      [
        id,
        identity,
        JSON.stringify({
          id,
          driver: 'codex',
          name: 'fixture',
          executablePath: '/bin/codex',
          enabled,
          writeScopes: ['tasks:write'],
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
        }),
      ],
    );
  }
  const settings = await migrateLegacyPermissions(repository, owner, undefined, 'new-identity');
  expect(settings.migration?.origin).toBe('legacy-scopes');
  expect((await repository.listRules(owner)).every((rule) => rule.agentId === 'agent')).toBe(true);
  expect((await authorize(repository, create)).decision).toBe('deny');
});

it('keeps new audit detail separate from strict legacy records across execution updates', async () => {
  const { db, repository } = profile();
  await db.execute(
    'CREATE TABLE ai_permission_audit_local (id TEXT PRIMARY KEY, identity_id TEXT, record_json TEXT, occurred_at TEXT)',
  );
  await selectApplicationAccess(repository, owner, input.applicationId, 'full-access', 1);
  await executeAuthorized(
    repository,
    { ...input, operationId: 'knowledge.note.update', overwritesExistingContent: true },
    async () => true,
  );
  const { record_json } = await db.get<{ record_json: string }>(
    'SELECT record_json FROM ai_permission_audit_local',
  );
  expect(record_json).not.toContain('accessMode');
  expect(record_json).not.toContain('overwrite');
  expect(await repository.listAudit(owner)).toMatchObject([
    { execution: 'succeeded', accessMode: 'full-access', risks: ['overwrite'] },
  ]);
});
