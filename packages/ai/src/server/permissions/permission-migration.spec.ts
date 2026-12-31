import { authorize } from './authorize';
import { expect, it } from 'vitest';
import { createLocalAgentSqlite } from '../../testing/local-agent-sqlite';
import { PermissionPowerSyncRepository } from './permission-powersync.repository';
import { migrateLegacyPermissions } from './permission-migration';

it('imports legacy scopes once, keeps missing write scopes denied and defaults new owners to ask before writing', async () => {
  const db = createLocalAgentSqlite();
  const repository = new PermissionPowerSyncRepository(db);
  try {
    const agents = [
      {
        agentId: 'codex',
        writeScopes: ['goals:write'] as const,
      },
    ];
    await migrateLegacyPermissions(repository, 'owner', agents);
    expect(await repository.getSettings('owner')).toMatchObject({
      preset: 'confirm_each',
      agentPresets: {},
      migratedFrom: 'legacy-write-scopes-v2',
    });
    expect(await repository.listRules('owner')).toHaveLength(6);
    expect(await repository.listRules('owner')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'legacy:codex:task:create',
          agentId: 'codex',
          object: 'task',
          action: 'create',
          effect: 'deny',
        }),
      ]),
    );
    await migrateLegacyPermissions(repository, 'owner', [{ agentId: 'new', writeScopes: [] }]);
    expect(await repository.listRules('owner')).toHaveLength(6);
    await migrateLegacyPermissions(repository, 'new-owner', []);
    expect(await repository.getSettings('new-owner')).toMatchObject({
      preset: 'confirm_each',
      agentPresets: {},
      migratedFrom: 'new-default-v1',
    });
  } finally {
    db.close();
  }
});

it('keeps legacy limits until explicit selection and invalidates pending approval on rollback', async () => {
  const db = createLocalAgentSqlite();
  const repository = new PermissionPowerSyncRepository(db);
  try {
    const legacy = { preset: 'full_auto', revision: 1, agentPresets: {} } as const;
    const input = {
      owner: 'owner',
      agentId: 'agent',
      applicationId: 't3:agent',
      operationId: 'task.delete_permanent',
    };
    await repository.saveSettings('owner', legacy);
    await migrateLegacyPermissions(repository, 'owner', []);
    expect(await repository.getSettings('owner')).toEqual(legacy);
    expect((await authorize(repository, input)).decision).toBe('ask');
    await repository.saveSettings('owner', {
      ...legacy,
      revision: 2,
      applicationAccess: { version: 1, grants: { 't3:agent': { mode: 'auto', selectedAt: 1 } } },
    });
    const result = await authorize(repository, {
      ...input,
      ask: async () => {
        await repository.saveSettings('owner', { ...legacy, revision: 3 });
        return 'allow';
      },
    });
    expect(result).toMatchObject({ decision: 'deny', decidedBy: 'system' });
    expect((await authorize(repository, input)).decision).toBe('ask');
  } finally {
    db.close();
  }
});
