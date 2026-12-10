import { describe, expect, it, vi } from 'vitest';

import { PowerSyncAppSchema } from '@memoflow/powersync-schema';
import { NON_SYNCABLE_LOCAL_CRUD_TABLES, serializeCrudTransaction } from '../powersync-crud';

describe('serializeCrudTransaction', () => {
  it('preserves the PowerSync SDK JSON shape', () => {
    const transaction = {
      crud: [
        {
          toJSON: vi.fn(() => ({
            op_id: 1,
            op: 'PUT',
            type: 'goals',
            id: 'goal-1',
            tx_id: 99,
            data: { title: 'Write tests' },
          })),
        },
      ],
    } as never;

    const result = serializeCrudTransaction(transaction);

    expect(result).toEqual([
      {
        op_id: 1,
        op: 'PUT',
        type: 'goals',
        id: 'goal-1',
        tx_id: 99,
        data: { title: 'Write tests' },
      },
    ]);
  });

  it('rejects malformed SDK JSON instead of forwarding an untyped payload', () => {
    const transaction = {
      crud: [
        {
          toJSON: vi.fn(() => ({ op: 'PUT', id: 'goal-1' })),
        },
      ],
    } as never;

    expect(() => serializeCrudTransaction(transaction)).toThrow(
      'PowerSync CRUD entry serialized without a table type',
    );
  });
});

describe('non-syncable CRUD classification', () => {
  it('purges only rows from tables the schema marks local-only', () => {
    for (const name of NON_SYNCABLE_LOCAL_CRUD_TABLES) {
      const table = PowerSyncAppSchema.props[name];
      expect(table, `${name} is missing from the PowerSync schema`).toBeDefined();
      // Purging a synced table leaves an un-acknowledged local row behind and
      // the SDK then refuses to apply any later checkpoint.
      expect(table.localOnly, `${name} is synced and must upload instead of being purged`).toBe(
        true,
      );
    }
  });

  it('keeps the bootstrap Account row local instead of syncable', () => {
    // Account is written before the first checkpoint. A synced declaration
    // leaves local data the SDK cannot reconcile, so the checkpoint never
    // applies. It remains listed for legacy queued rows from older builds.
    expect(PowerSyncAppSchema.props.accounts.localOnly).toBe(true);
    expect(NON_SYNCABLE_LOCAL_CRUD_TABLES).toContain('accounts');
  });

  it('purges the desktop task-goal outbox instead of uploading it', () => {
    // The server outbox is keyed by event_id; the generic upload path assumes
    // an `id` column. A queued outbox row blocked every later batch.
    expect(PowerSyncAppSchema.props.task_goal_outbox.localOnly).toBe(true);
    expect(NON_SYNCABLE_LOCAL_CRUD_TABLES).toContain('task_goal_outbox');
  });
});
