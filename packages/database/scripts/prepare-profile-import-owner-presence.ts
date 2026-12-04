import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { errorMessage } from '@memoflow/utils/shared';
import { loadWorkspaceEnv } from '../src/load-workspace-env';

async function main(): Promise<void> {
  loadWorkspaceEnv();
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required to prepare owner presence.');
  const db = new Client({ connectionString });
  await db.connect();
  try {
    const migration = new URL(
      '../../prisma/migrations/profile-import-owner-presence.sql',
      import.meta.url,
    );
    await db.query(await readFile(migration, 'utf8'));
    await db.query(
      await readFile(
        new URL('../../prisma/migrations/profile-import-account-revision.sql', import.meta.url),
        'utf8',
      ),
    );
    console.log(
      'Profile import presence and revision initialized; incomplete writer coverage remains unknown.',
    );
  } finally {
    await db.end();
  }
}

void main().catch((error) => {
  console.error(errorMessage(error));
  process.exitCode = 1;
});
