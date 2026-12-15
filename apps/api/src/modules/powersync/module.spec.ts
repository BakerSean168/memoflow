import { BusinessDataOwnerSchema } from '@memoflow/account-contracts';
import { executeConditionalProfileImport } from './profile-import-sync.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express, { Router } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseClient, IApiModuleContext } from '../../shared/contracts/api-module.js';
import { env } from '../../shared/infrastructure/config/env.js';
import { composePowerSyncApiModule } from './module.js';
import { PowerSyncRowVersionConflictError } from './row-version-guard.js';
import { computeProfileSnapshotKey } from './snapshot-storage.js';
import { PowerSyncPreferenceConflictError } from './user-preference-crud-executor.js';

const transactionId = 'a'.repeat(64);
const inboxReceipt = { createMany: async () => ({ count: 1 }) };
const TEST_IDENTITY_ID = '7e92ca52-b331-4cbb-9ecc-2b1f1471c370';

function binaryParser(
  res: NodeJS.ReadableStream & {
    data?: Buffer[];
    setEncoding: (encoding: string) => void;
    on: (event: string, listener: (...args: unknown[]) => void) => void;
  },
  callback: (error: Error | null, body: Buffer) => void,
): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  res.on('end', () => callback(null, Buffer.concat(chunks)));
  res.on('error', (error) => callback(error as Error, Buffer.alloc(0)));
}

function createSqliteBuffer(): Buffer {
  return Buffer.concat([Buffer.from('SQLite format 3\u0000', 'utf8'), Buffer.alloc(512)]);
}

async function createTestApp(database?: DatabaseClient): Promise<ReturnType<typeof express>> {
  const app = express();
  app.use(express.json());

  const router = Router();
  app.use('/api/v1', router);
  const db =
    database ??
    ({
      $transaction: async (callback: (tx: Record<string, unknown>) => Promise<void>) =>
        await callback({ inboxReceipt }),
    } as unknown as DatabaseClient);

  const context: IApiModuleContext = {
    app,
    router,
    middleware: {
      auth: (req, _res, next) => {
        const authenticated = req as typeof req & {
          user?: { identityId: string };
        };
        authenticated.user = { identityId: TEST_IDENTITY_ID };
        next();
      },
      requireRole: () => (_req, _res, next) => next(),
    },
  };

  // DB/config are bound by the factory closure; register receives the
  // transport-only context (no db).
  const module = composePowerSyncApiModule({ db });
  module.register(context);
  return app;
}

describe('PowerSyncApiModule profile snapshot routes', () => {
  let snapshotRootDir: string;
  let previousSnapshotDir: string | undefined;

  beforeEach(async () => {
    snapshotRootDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'powersync-snapshot-api-'));
    previousSnapshotDir = env.POWERSYNC_SNAPSHOT_DIR;
    env.POWERSYNC_SNAPSHOT_DIR = snapshotRootDir;
  });

  afterEach(async () => {
    env.POWERSYNC_SNAPSHOT_DIR = previousSnapshotDir;
    await fs.promises.rm(snapshotRootDir, { recursive: true, force: true });
  });

  it.each(
    ['PUT', 'PATCH', 'DELETE'].flatMap((op) => [
      [op, 'notification_sync_events'],
      [op, 'notification_desktop_cutovers'],
      [op, 'profile_import_owner_presence'],
      [op, 'profile_import_account_revisions'],
      [op, 'profile_import_sync_receipts'],
    ]),
  )('rejects a generic sync %s for owner-authored %s', async (op, type) => {
    const app = await createTestApp();
    await request(app)
      .put('/api/v1/powersync/crud')
      .send({
        transactions: [{ transactionId, ops: [{ op, type, id: 'forged-event' }] }],
      })
      .expect(403);
  });

  it('requires a unique durable ID per ordinary local transaction', async () => {
    const app = await createTestApp();
    const ops = [{ op: 'PUT', type: 'schedules', id: 'schedule-1' }];
    await request(app)
      .put('/api/v1/powersync/crud')
      .send({ transactions: [{ ops }] })
      .expect(400);
    await request(app)
      .put('/api/v1/powersync/crud')
      .send({
        transactions: [
          { transactionId, ops },
          { transactionId, ops },
        ],
      })
      .expect(400);
  });

  it('quarantines an unmapped local-only upload instead of acknowledging a silent drop', async () => {
    // `task_goal_outbox` is local-only; a stale client must not have its queue
    // cleared by a success response for a row the server cannot store. The row
    // can never apply, so the API quarantines its transaction (422) instead of
    // returning a retryable 500 that wedges every later business edit.
    const app = await createTestApp();
    const response = await request(app)
      .put('/api/v1/powersync/crud')
      .send({
        transactions: [
          {
            transactionId,
            ops: [
              {
                op: 'PUT',
                type: 'task_goal_outbox',
                id: 'task-goal-apply:TaskOccurrence:occurrence-1:1796870857769',
                data: { status: 'DELIVERED' },
              },
            ],
          },
        ],
      })
      .expect(422);
    expect(response.body).toMatchObject({
      ok: false,
      code: 422,
      error: {
        code: 'VALIDATION_ERROR',
        context: {
          code: 'sync_transaction_rejected',
          operation: {
            op: 'PUT',
            type: 'task_goal_outbox',
            id: 'task-goal-apply:TaskOccurrence:occurrence-1:1796870857769',
          },
        },
      },
    });
  });

  it.each(['desktop_historic', 'desktopHistoric'])(
    'does not let sync upload write the server-owned %s projection',
    async (key) => {
      const app = await createTestApp();
      await request(app)
        .put('/api/v1/powersync/crud')
        .send({
          transactions: [
            {
              transactionId,
              ops: [{ op: 'PATCH', type: 'notifications', id: 'fact-1', data: { [key]: true } }],
            },
          ],
        })
        .expect(403);
    },
  );

  it('returns a machine-readable 409 without acknowledging a different canonical ID', async () => {
    const db = {
      $transaction: async () => {
        throw new PowerSyncPreferenceConflictError(
          'presentation',
          0,
          {
            namespace: 'presentation',
            revision: 1,
            preferences: { theme: 'dark', language: 'zh-CN' },
          },
          'canonical',
          'canonical_id_mismatch',
        );
      },
    } as unknown as DatabaseClient;
    const app = await createTestApp(db);
    const response = await request(app)
      .put('/api/v1/powersync/crud')
      .send({
        transactions: [
          {
            transactionId,
            ops: [
              {
                op: 'PUT',
                type: 'user_preference_records',
                id: 'pref-1',
                data: {
                  namespace: 'presentation',
                  payload: JSON.stringify({ theme: 'dark', language: 'zh-CN' }),
                  revision: 0,
                },
              },
            ],
          },
        ],
      });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'CONFLICT',
        context: {
          code: 'preference_revision_conflict',
          reason: 'canonical_id_mismatch',
          identityId: TEST_IDENTITY_ID,
          canonicalId: 'canonical',
          namespace: 'presentation',
          expectedRevision: 0,
          latest: { revision: 1, preferences: { theme: 'dark', language: 'zh-CN' } },
        },
      },
    });
  });

  it('returns a machine-readable 409 when a stale upload loses the row version race', async () => {
    const db = {
      $transaction: async () => {
        throw new PowerSyncRowVersionConflictError(
          'goals',
          'goal-1',
          'PATCH',
          2,
          3,
          'stale_version',
        );
      },
    } as unknown as DatabaseClient;
    const app = await createTestApp(db);
    const response = await request(app)
      .put('/api/v1/powersync/crud')
      .send({
        transactions: [
          {
            transactionId,
            ops: [
              {
                op: 'PATCH',
                type: 'goals',
                id: 'goal-1',
                data: { version: 2 },
              },
            ],
          },
        ],
      });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'CONFLICT',
        context: {
          code: 'row_version_conflict',
          reason: 'stale_version',
          identityId: TEST_IDENTITY_ID,
          table: 'goals',
          rowId: 'goal-1',
          operation: 'PATCH',
          incomingVersion: 2,
          currentVersion: 3,
        },
      },
    });
  });

  it('returns a machine-readable 422 rejection when an original transaction is permanently invalid', async () => {
    const db = {
      $transaction: async (work: (tx: Record<string, unknown>) => Promise<void>) =>
        work({
          inboxReceipt,
          keyResult: {
            upsert: async () => undefined,
            update: async () => undefined,
            deleteMany: async () => {
              throw Object.assign(new Error('Foreign key constraint failed'), {
                code: 'P2003',
                meta: { modelName: 'KeyResult' },
              });
            },
          },
        }),
    } as unknown as DatabaseClient;
    const app = await createTestApp(db);

    const response = await request(app)
      .put('/api/v1/powersync/crud')
      .send({
        transactions: [
          {
            transactionId,
            ops: [{ op: 'DELETE', type: 'key_results', id: 'kr-1' }],
          },
        ],
      });

    expect(response.status).toBe(422);
    expect(response.body).toMatchObject({
      ok: false,
      code: 422,
      error: {
        code: 'VALIDATION_ERROR',
        context: {
          code: 'sync_transaction_rejected',
          identityId: TEST_IDENTITY_ID,
          transactionIndex: 0,
          transactionCount: 1,
          operationIndex: 0,
          operation: { op: 'DELETE', type: 'key_results', id: 'kr-1' },
          prismaCode: 'P2003',
        },
      },
    });
  });

  it('returns available=false when no snapshot exists for the current identity', async () => {
    const app = await createTestApp();
    const response = await request(app).get('/api/v1/powersync/profile-snapshot');

    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.data).toEqual({
      available: false,
      version: null,
      downloadUrl: null,
      checksumSha256: null,
      generatedAt: null,
    });
  });

  it('returns manifest metadata and streams the sqlite snapshot for the current identity', async () => {
    const snapshotKey = computeProfileSnapshotKey(TEST_IDENTITY_ID);
    const snapshotDir = path.join(snapshotRootDir, snapshotKey);
    const sqliteBuffer = createSqliteBuffer();
    const checksumSha256 = await import('node:crypto').then(({ createHash }) =>
      createHash('sha256').update(sqliteBuffer).digest('hex'),
    );

    await fs.promises.mkdir(snapshotDir, { recursive: true });
    await fs.promises.writeFile(path.join(snapshotDir, 'powersync.sqlite'), sqliteBuffer);
    await fs.promises.writeFile(
      path.join(snapshotDir, 'manifest.json'),
      JSON.stringify(
        {
          version: '2026-05-18T00:00:00Z',
          checksumSha256,
          generatedAt: '2026-05-18T00:00:00Z',
        },
        null,
        2,
      ),
      'utf8',
    );

    const app = await createTestApp();
    const manifestResponse = await request(app).get('/api/v1/powersync/profile-snapshot');

    expect(manifestResponse.status).toBe(200);
    expect(manifestResponse.body.data).toEqual({
      available: true,
      version: '2026-05-18T00:00:00Z',
      checksumSha256,
      generatedAt: '2026-05-18T00:00:00Z',
      downloadUrl: `/api/v1/powersync/profile-snapshot/download/${snapshotKey}/${encodeURIComponent('2026-05-18T00:00:00Z')}`,
    });

    const downloadResponse = await request(app)
      .get(manifestResponse.body.data.downloadUrl)
      .buffer(true)
      .parse(binaryParser);
    expect(downloadResponse.status).toBe(200);
    expect(downloadResponse.headers['x-powersync-snapshot-version']).toBe('2026-05-18T00:00:00Z');
    expect(Buffer.compare(downloadResponse.body as Buffer, sqliteBuffer)).toBe(0);
  });
});

describe('PowerSyncApiModule schema route (residual 629)', () => {
  it('returns HttpResponse ok envelope for GET /powersync/schema', async () => {
    const app = await createTestApp();
    const res = await request(app).get('/api/v1/powersync/schema');

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.code).toBe(200);
    expect(res.body.data).toEqual({
      powersync_url: expect.any(String),
      configured: expect.any(Boolean),
    });
    expect(typeof res.body.timestamp).toBe('number');
    expect(res.body).not.toHaveProperty('success');
  });
});

it('requires complete empty owner evidence inside the revision transaction before any fresh import write', async () => {
  const owners = BusinessDataOwnerSchema.options.map((owner) => ({
    owner,
    coverageVersion: 1 as number | null,
    present: false,
  }));
  const input = {
    profileImport: {
      protocolVersion: 1 as const,
      batchId: 'empty-check',
      expectedRevision: '1',
      sourceDigest: 'a'.repeat(64),
    },
    transactions: [
      {
        ops: [
          {
            op: 'PUT',
            type: 'goals',
            id: 'sample',
            data: { name: 'sample', status: 'Planned', version: 1 },
          },
        ],
      },
    ],
  } satisfies Parameters<typeof executeConditionalProfileImport>[2];
  for (const [presence, code] of [
    [owners.slice(1), 'TARGET_UNKNOWN'],
    [owners.map((row, i) => (i ? row : { ...row, coverageVersion: null })), 'TARGET_UNKNOWN'],
    [owners.map((row, i) => (i ? row : { ...row, present: true })), 'TARGET_NOT_EMPTY'],
  ] as const) {
    const calls: string[] = [];
    const tx = {
      $queryRaw: async () => {
        calls.push('lock');
        return [{ id: TEST_IDENTITY_ID, installed: true, revision: '1' }];
      },
      profileImportSyncReceipt: { findUnique: async () => null },
      profileImportOwnerPresence: {
        findMany: async (query: { where: { identityId: string } }) => {
          expect(query.where.identityId).toBe(TEST_IDENTITY_ID);
          calls.push('presence');
          return presence;
        },
      },
    };
    const db = {
      $transaction: <T>(run: (transaction: unknown) => Promise<T>) => run(tx),
    } as Parameters<typeof executeConditionalProfileImport>[0];
    await expect(
      executeConditionalProfileImport(db, TEST_IDENTITY_ID, input),
    ).rejects.toMatchObject({ code });
    expect(calls).toEqual(['lock', 'lock', 'lock', 'presence']);
  }
});
