import { Client } from 'pg';
import { loadWorkspaceEnv } from '../src/load-workspace-env';
import { errorMessage as toErrorMessage } from '@memoflow/utils/shared';

/**
 * Retire the derived AI note index and obsolete execution-engine state.
 *
 * The derived note cache and retired runtime checkpoint tables do
 * not contain MemoFlow product facts (Goal/Task/Reminder/Knowledge/Provider).
 * The operation is intentionally idempotent so db-push based deployments can
 * retire the tables before Prisma reconciles the vNext schema without needing
 * --accept-data-loss in production.
 */
async function main(): Promise<void> {
  loadWorkspaceEnv();
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required to retire legacy AI runtime state.');
  }

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    // A single simple query is atomic. RESTRICT aborts the entire cleanup for other vector consumers.
    await client.query(`
      DO $retire$
      BEGIN
        IF to_regclass('public.ai_knowledge_index_entries') IS NOT NULL THEN
          DROP TABLE public.ai_knowledge_index_entries RESTRICT;
          DROP EXTENSION IF EXISTS vector RESTRICT;
        END IF;
      END $retire$;
      DROP TABLE IF EXISTS "langgraph_checkpoint_writes";
      DROP TABLE IF EXISTS "langgraph_checkpoints";
      DROP TABLE IF EXISTS "agent_run_checkpoints";
    `);
    console.log('AI vNext runtime-state retirement: ready');
  } finally {
    await client.end();
  }
}

void main().catch((error) => {
  console.error(toErrorMessage(error));
  process.exitCode = 1;
});
