import { expect, it, vi } from 'vitest';
import { PermissionPrismaRepository } from './permission-prisma.repository';
import { authorize, executeAuthorized } from './authorize';

function fixture() {
  const db = {
    $transaction: vi.fn(async (work) => work(db)),
    aiPermissionSetting: {
      findMany: vi.fn().mockResolvedValue([]),
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    aiPermissionRule: { findMany: vi.fn(async () => []), upsert: vi.fn(), deleteMany: vi.fn() },
    aiPermissionAudit: {
      create: vi.fn(),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(),
    },
  };
  return { db, repository: new PermissionPrismaRepository(db as never) };
}

it('queries only the authenticated owner and persists validated records with owner-separated ids', async () => {
  const { db, repository } = fixture();
  await repository.saveSettings('owner-a', { preset: 'on_demand', agentPresets: {}, revision: 1 });
  await repository.saveSettings('owner-b', { preset: 'read_only', agentPresets: {}, revision: 1 });
  expect(db.aiPermissionSetting.createMany.mock.calls[0][0].data.id).not.toBe(
    db.aiPermissionSetting.createMany.mock.calls[1][0].data.id,
  );
  await executeAuthorized(
    repository,
    {
      owner: 'owner-a',
      agentId: 'external-mcp:pat',
      operationId: 'goal.create',
      ask: async () => 'allow',
    },
    async () => 'created',
  );
  expect(db.aiPermissionSetting.findMany).toHaveBeenCalledWith({
    where: { identityId: 'owner-a' },
    take: 2,
  });
  expect(db.aiPermissionRule.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { identityId: 'owner-a' } }),
  );
  const audit = db.aiPermissionAudit.create.mock.calls[0][0].data;
  expect(audit.identityId).toBe('owner-a');
  expect(JSON.parse(audit.recordJson)).toMatchObject({
    agentId: 'external-mcp:pat',
    decision: 'allow',
  });
  await repository.removeRule('owner-b', 'rule');
  expect(db.aiPermissionRule.deleteMany).toHaveBeenCalledWith({
    where: { id: expect.any(String), identityId: 'owner-b' },
  });
  await repository.listAudit('owner-b', 1000);
  expect(db.aiPermissionAudit.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { identityId: 'owner-b' }, take: 500 }),
  );
});

it('falls back on Prisma missing-table errors, while ordinary DB failures block execution', async () => {
  const { db, repository } = fixture();
  db.aiPermissionSetting.findMany.mockRejectedValue({ code: 'P2021' });
  db.aiPermissionAudit.create.mockRejectedValue({ code: 'P2021' });
  const input = { owner: 'owner-a', agentId: 'external-mcp:pat', operationId: 'goal.create' };
  await expect(executeAuthorized(repository, input, async () => 'created')).rejects.toThrow(
    'not authorized',
  );
  expect(await authorize(repository, { ...input, operationId: 'goal.update' })).toMatchObject({
    decision: 'deny',
  });
  db.aiPermissionSetting.findMany.mockRejectedValue(new Error('connection failed'));
  const work = vi.fn();
  await expect(executeAuthorized(repository, input, work)).rejects.toThrow('connection failed');
  expect(work).not.toHaveBeenCalled();
});

it('does not infer missing permission storage from an arbitrary error message', async () => {
  const { db, repository } = fixture();
  db.aiPermissionSetting.findMany.mockRejectedValue(
    new Error('no such table: ai_permission_settings'),
  );
  await expect(
    authorize(repository, { owner: 'owner', agentId: 'assistant', operationId: 'goal.create' }),
  ).rejects.toThrow('no such table');
});

it('conditions cloud updates on the previous revision and the authenticated owner', async () => {
  const { db, repository } = fixture();
  db.aiPermissionSetting.updateMany.mockResolvedValueOnce({ count: 0 });
  await expect(
    repository.saveSettings('owner-a', { preset: 'read_only', revision: 4, agentPresets: {} }),
  ).rejects.toThrow('Reload');
  expect(db.aiPermissionSetting.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ identityId: 'owner-a', revision: 3, accessJson: null }),
    }),
  );
});

it('blocks business writes during a rolling deployment with the old schema', async () => {
  const { db, repository } = fixture();
  db.aiPermissionSetting.findMany.mockRejectedValue({ code: 'P2022' });
  const work = vi.fn();
  await expect(
    executeAuthorized(
      repository,
      {
        owner: 'owner-a',
        agentId: 'external',
        operationId: 'goal.create',
        preAuthorizedWrite: true,
      },
      work,
    ),
  ).rejects.toThrow('not authorized');
  expect(work).not.toHaveBeenCalled();
});
