import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createMigrationCommands, hasPrismaMigrations, resolveDatabaseUrl } from './main';

describe('migrator interface', () => {
  it('constructs DATABASE_URL from DB fields without leaking encoding rules to Compose', () => {
    expect(
      resolveDatabaseUrl({
        DB_HOST: 'postgres',
        DB_PORT: '5432',
        DB_NAME: 'memo flow',
        DB_USER: 'memo@flow',
        DB_PASSWORD: 'p@ss',
      }),
    ).toBe('postgresql://memo%40flow:p%40ss@postgres:5432/memo%20flow?schema=public');
  });

  it('recognizes only standard Prisma migration directories', () => {
    const root = mkdtempSync(join(tmpdir(), 'memoflow-migrations-'));
    expect(hasPrismaMigrations(root)).toBe(false);
    const migration = join(root, '20260731_init');
    mkdirSync(migration);
    writeFileSync(join(migration, 'migration.sql'), 'SELECT 1;');
    expect(hasPrismaMigrations(root)).toBe(true);
  });

  it.each([false, true])('boots with only the base knowledge index (migrations: %s)', (tracked) => {
    const root = mkdtempSync(join(tmpdir(), 'memoflow-migrator-knowledge-'));
    if (tracked) {
      const migration = join(root, 'node_modules/@memoflow/database/prisma/migrations/001_init');
      mkdirSync(migration, { recursive: true });
      writeFileSync(join(migration, 'migration.sql'), 'SELECT 1;');
    }
    const commands = createMigrationCommands(root);
    expect(commands.map((command) => command.label)).toContain(
      tracked ? 'deploy Prisma migrations' : 'reconcile Prisma schema',
    );
    expect(commands[commands.length - 2]?.args).toEqual([
      expect.stringMatching(/bootstrap-ai-knowledge-index\.js$/),
      '--base-only',
    ]);
    expect(commands[commands.length - 1]?.args).toEqual([
      expect.stringMatching(/verify-ai-knowledge-index\.js$/),
    ]);
  });

  it('keeps schema reconciliation and smoke verification ordered', () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'memoflow-migrator-workspace-'));
    const commands = createMigrationCommands(workspaceRoot);
    const labels = commands.map((command) => command.label);
    expect(
      commands.find((command) => command.label === 'prepare Account and Setting canonical cutover')
        ?.timeoutMs,
    ).toBe(60000);
    expect(labels).toEqual([
      'prepare pgvector',
      'retire legacy AI runtime state',
      'prepare Goal start timeframe semantics',
      'prepare Account and Setting canonical cutover',
      'prepare goal-record source correlation',
      'backfill GoalRecord authorship',
      'prepare notification preference hierarchy',
      'prepare vNext unique constraints',
      'prepare stable Knowledge document identity cutover',
      'reconcile Prisma schema',
      'ensure GoalRecord authorship constraint',
      'prepare AI provider onboarding sessions',
      'prepare Agent Registry V2 and legacy Mastra cutover',
      'prepare AI provider default invariant',
      'backfill synchronized Profile import owner presence',
      'ensure Task goal-binding constraint',
      'bootstrap AI knowledge index',
      'verify AI knowledge index',
    ]);
  });
});
