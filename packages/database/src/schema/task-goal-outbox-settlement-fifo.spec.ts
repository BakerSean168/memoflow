import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const schema = readFileSync(resolve(__dirname, '../../prisma/schema/task.prisma'), 'utf8');
const migration = readFileSync(
  resolve(__dirname, '../../prisma/migrations/task-goal-outbox-settlement-fifo.sql'),
  'utf8',
);

describe('TaskGoalOutbox settlement FIFO persistence', () => {
  it('keeps settlement key and occurrence time as required columns', () => {
    const model = schema.slice(schema.indexOf('model TaskGoalOutbox {'));
    expect(model).toContain('settlementKey  String');
    expect(model).toContain('occurredAtMs   BigInt');
    expect(model).toContain('@@index([settlementKey, occurredAtMs])');
  });

  it('ships a migration backfilling both columns from the payload', () => {
    expect(migration).toContain('ADD COLUMN IF NOT EXISTS settlement_key TEXT');
    expect(migration).toContain('ADD COLUMN IF NOT EXISTS occurred_at_ms BIGINT');
    expect(migration).toContain('SET NOT NULL');
    expect(migration).not.toContain('DROP COLUMN');
  });
});
