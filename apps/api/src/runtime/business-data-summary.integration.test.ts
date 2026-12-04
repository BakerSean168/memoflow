import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import {
  cleanAll,
  disconnectPrisma,
  getPrisma,
  seedAccount,
} from '@memoflow/test-utils/setup/integration-helpers';
import { getTestDatabaseUrl } from '@memoflow/test-utils/setup/database';
import { createDefaultUserPreferenceProfile } from '@memoflow/setting-contracts';
import { composeBusinessDataSummary } from './compose-business-data-summary';

beforeAll(async () => {
  const db = await getPrisma();
  await db.$executeRawUnsafe('CREATE SCHEMA IF NOT EXISTS mastra');
  for (const table of ['mastra_threads', 'mastra_messages', 'mastra_workflow_snapshot'])
    await db.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS mastra.${table} (id text PRIMARY KEY, "resourceId" text)`,
    );
});
const migrationFile = new URL(
  '../../../../packages/database/prisma/migrations/profile-import-owner-presence.sql',
  import.meta.url,
);

async function backfillPresence() {
  const sql = new Client({ connectionString: getTestDatabaseUrl() });
  await sql.connect();
  try {
    await sql.query(await readFile(migrationFile, 'utf8'));
  } finally {
    await sql.end();
  }
}

beforeEach(cleanAll);
afterAll(disconnectPrisma);

it('considers custom account/preferences empty but counts archived and recoverable Goal facts', async () => {
  const db = await getPrisma();
  const account = await seedAccount();
  const other = await seedAccount();
  const summary = composeBusinessDataSummary(db);
  await db.userPreferenceRecord.create({
    data: {
      identityId: account.id,
      namespace: 'regional',
      payload: createDefaultUserPreferenceProfile().regional,
    },
  });
  expect((await summary(account.id)).state).toBe('empty');
  await db.goal.create({
    data: {
      id: 'archived',
      identityId: account.id,
      name: 'Archived',
      status: 'Completed',
      archivedAt: new Date(),
      deletedAt: new Date(),
    },
  });
  expect((await summary(account.id)).state).toBe('non_empty');
  expect((await summary(other.id)).state).toBe('empty');
});

it('counts Knowledge bindings even when the ten portable capabilities have no business records', async () => {
  const db = await getPrisma();
  const account = await seedAccount();
  await db.knowledgeSpace.create({ data: { id: 'space-summary' } });
  await db.knowledgeRemoteBinding.create({
    data: {
      id: 'binding-summary',
      knowledgeSpaceId: 'space-summary',
      identityId: account.id,
      installationId: 'installation',
      repositoryId: 'repository-summary',
      repositoryFullNameSnapshot: 'owner/repo',
      connectedAt: new Date(),
      disconnectedAt: new Date(),
    },
  });
  expect(await composeBusinessDataSummary(db)(account.id)).toMatchObject({
    state: 'non_empty',
    owners: expect.arrayContaining([{ owner: 'repository', state: 'non_empty' }]),
  });
});

it('counts Mastra message history with no conversation shell and keeps identities isolated', async () => {
  const db = await getPrisma();
  const account = await seedAccount();
  const other = await seedAccount();
  try {
    await db.$executeRaw`INSERT INTO mastra.mastra_messages (id, "resourceId") VALUES ('summary-message', ${account.id})`;
    expect((await composeBusinessDataSummary(db)(account.id)).state).toBe('non_empty');
    expect((await composeBusinessDataSummary(db)(other.id)).state).toBe('empty');
  } finally {
    await db.$executeRaw`DELETE FROM mastra.mastra_messages WHERE id = 'summary-message'`;
  }
});

it('backfills all nine owner projections, keeps missing sources unknown, and tracks transactional writes', async () => {
  const db = await getPrisma();
  const account = await seedAccount();
  const other = await seedAccount();
  await db.$executeRaw`INSERT INTO mastra.mastra_messages (id, "resourceId") VALUES ('presence-existing', ${account.id})`;
  try {
    await backfillPresence();
    await backfillPresence();
    const rows = (identityId: string) =>
      db.profileImportOwnerPresence.findMany({
        where: { identityId },
        select: { owner: true, coverageVersion: true, present: true },
      });
    expect(await rows(account.id)).toHaveLength(9);
    const server = await composeBusinessDataSummary(db)(account.id);
    expect(server.owners).toEqual(
      expect.arrayContaining(
        (await rows(account.id)).map(({ owner, present }) => ({
          owner,
          state: present ? 'non_empty' : 'empty',
        })),
      ),
    );
    expect(await rows(account.id)).toEqual(
      expect.arrayContaining([
        { owner: 'ai', coverageVersion: 1, present: true },
        { owner: 'repository', coverageVersion: 1, present: false },
      ]),
    );
    expect(
      (await rows(other.id)).every((owner) => owner.coverageVersion === 1 && !owner.present),
    ).toBe(true);
    const newAccount = await seedAccount();
    expect(
      (await rows(newAccount.id)).every((owner) => owner.coverageVersion === 1 && !owner.present),
    ).toBe(true);

    await expect(
      db.$transaction(async (tx) => {
        await tx.goal.create({
          data: { id: 'presence-aborted', identityId: account.id, name: 'uncommitted' },
        });
        const row = await tx.profileImportOwnerPresence.findUniqueOrThrow({
          where: { identityId_owner: { identityId: account.id, owner: 'goal' } },
        });
        expect(row.present).toBe(true);
        throw new Error('forced rollback');
      }),
    ).rejects.toThrow('forced rollback');
    expect(await rows(account.id)).toContainEqual({
      owner: 'goal',
      coverageVersion: 1,
      present: false,
    });

    await db.knowledgeSpace.create({ data: { id: 'space-presence' } });
    await db.knowledgeRemoteBinding.create({
      data: {
        id: 'binding-presence',
        knowledgeSpaceId: 'space-presence',
        identityId: account.id,
        installationId: 'installation',
        repositoryId: 'repository-presence',
        repositoryFullNameSnapshot: 'owner/repo',
        connectedAt: new Date(),
        disconnectedAt: new Date(),
      },
    });
    expect(await rows(account.id)).toContainEqual({
      owner: 'repository',
      coverageVersion: 1,
      present: true,
    });
    await db.knowledgeWriteRequest.create({
      data: {
        id: 'request-presence',
        identityId: account.id,
        bindingId: 'binding-presence',
        knowledgeDocumentId: 'document-presence',
        requestId: 'create-presence',
        requestHash: 'isolated-test',
        relativePath: 'fixture.md',
      },
    });
    const factCount = async (owner: string) =>
      (
        await db.profileImportOwnerPresence.findUniqueOrThrow({
          where: { identityId_owner: { identityId: account.id, owner } },
          select: { factCount: true },
        })
      ).factCount;
    expect(await factCount('repository')).toBe(2n);
    await db.knowledgeWriteRequest.delete({ where: { id: 'request-presence' } });
    expect(await factCount('repository')).toBe(1n);
    await db.knowledgeRemoteBinding.delete({ where: { id: 'binding-presence' } });
    expect(await rows(account.id)).toContainEqual({
      owner: 'repository',
      coverageVersion: 1,
      present: false,
    });

    await Promise.all(
      ['presence-parallel-1', 'presence-parallel-2'].map(
        (id) => db.$executeRaw`
        INSERT INTO mastra.mastra_messages (id, "resourceId") VALUES (${id}, ${account.id})
      `,
      ),
    );
    await db.$executeRaw`DELETE FROM mastra.mastra_messages WHERE id IN ('presence-existing', 'presence-parallel-1')`;
    expect(await rows(account.id)).toContainEqual({
      owner: 'ai',
      coverageVersion: 1,
      present: true,
    });
    await db.$executeRaw`DELETE FROM mastra.mastra_messages WHERE id = 'presence-parallel-2'`;
    expect(await rows(account.id)).toContainEqual({
      owner: 'ai',
      coverageVersion: 1,
      present: false,
    });

    await db.aiProviderSecret.create({
      data: {
        id: 'secret-presence',
        identityId: account.id,
        encryptedValue: 'synthetic-test-only',
      },
    });
    expect(await rows(account.id)).toContainEqual({
      owner: 'ai',
      coverageVersion: 1,
      present: true,
    });
    await db.aiProviderSecret.delete({ where: { id: 'secret-presence' } });
    expect(await rows(account.id)).toContainEqual({
      owner: 'ai',
      coverageVersion: 1,
      present: false,
    });

    await db.$executeRaw`ALTER TABLE mastra.mastra_workflow_snapshot RENAME TO presence_temporarily_unavailable`;
    try {
      await backfillPresence();
      expect(await rows(other.id)).toContainEqual({
        owner: 'ai',
        coverageVersion: null,
        present: false,
      });
    } finally {
      await db.$executeRaw`ALTER TABLE mastra.presence_temporarily_unavailable RENAME TO mastra_workflow_snapshot`;
      await backfillPresence();
    }
  } finally {
    await db.$executeRaw`DELETE FROM mastra.mastra_messages WHERE id IN ('presence-existing', 'presence-parallel-1', 'presence-parallel-2')`;
  }
});
