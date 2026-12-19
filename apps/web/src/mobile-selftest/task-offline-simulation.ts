/**
 * #1688 Task offline loop local evidence harness (Chromium + WASQLite).
 *
 * Exercises the real mobile Task chain without a device or server:
 * - PowerSyncAppSchema install on the locked @powersync/capacitor Web fallback
 * - Task module + offline TaskClientPort create/edit/complete
 * - watch refresh trigger
 * - close -> reopen persistence
 * - connector credentials + CRUD upload queue drain against a mocked server
 */
import { PowerSyncDatabase } from '@powersync/capacitor';
import type { Ymd } from '@memoflow/shared-primitives';
import {
  createTaskModule,
  createTaskPowerSyncRepositories,
  createTaskRuntimeContribution,
  type ITaskOccurrenceRepository,
  type ITaskPlanRepository,
  type TaskModuleInstance,
} from '@memoflow/task/mobile';
import type { IElectronDatabase, IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import type { TaskClientPort } from '@memoflow/task-client';
import { createTimeContext } from '@memoflow/time';

import { mobileDatabaseFilename } from '../platform/mobile/offline/db-filename';
import { MobilePowerSyncConnector } from '../platform/mobile/offline/connector';
import { createOfflineTaskClient } from '../platform/mobile/offline/offline-task-client';

const IDENTITY_ID = 'IdentityId_00000000-0000-4000-8000-000000000001';
const SERVER_URL = 'https://offline-test.example.com';
const PROFILE = 'default';

interface PhaseEvidence {
  key: string;
  passed: boolean;
  ms: number;
  evidence: string;
  error?: string;
}

interface TaskOfflineEvidence {
  passed: boolean;
  runtime: { platform: string; dbFilename: string; sdkName: string };
  timing: {
    dbOpenMs: number;
    taskFactoryMs: number;
    watchFirstFrameMs: number | null;
    reopenMs: number;
    totalMs: number;
    softBudgetMs: number;
  };
  phases: PhaseEvidence[];
  upload: {
    tokenAuthorization: string | null;
    crudRequests: Array<{
      opTypes: string[];
      transactionCount: number;
      operationCount: number;
      transactionIds: string[];
    }>;
    pendingBefore: number;
    pendingAfter: number;
  } | null;
  error?: string;
}

declare global {
  interface Window {
    __taskOfflineEvidence?: TaskOfflineEvidence;
  }
}

function asElectronDatabase(db: PowerSyncDatabase): IElectronDatabase {
  return {
    execute: (sql, parameters) => db.execute(sql, parameters),
    getAll: <T>(sql: string, parameters?: unknown[]) => db.getAll<T>(sql, parameters),
    getOptional: <T>(sql: string, parameters?: unknown[]) => db.getOptional<T>(sql, parameters),
    get: <T>(sql: string, parameters?: unknown[]) => db.get<T>(sql, parameters),
    writeTransaction: <T>(callback: (tx: IElectronDatabaseTransaction) => Promise<T>) =>
      db.writeTransaction((tx) => callback(tx as unknown as IElectronDatabaseTransaction)),
  };
}

function createTimePort() {
  const context = createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 });
  return {
    async getUserTimeContext() {
      return context;
    },
  };
}

function describeFailure(value: unknown): string {
  if (value instanceof Error) return value.name ? `${value.name}: ${value.message}` : value.message;
  return String(value);
}

async function composeTaskClient(
  db: PowerSyncDatabase,
  onMutation: () => void,
): Promise<{
  client: TaskClientPort;
  instance: TaskModuleInstance;
  planRepository: ITaskPlanRepository;
  occurrenceRepository: ITaskOccurrenceRepository;
}> {
  const repositories = createTaskPowerSyncRepositories(asElectronDatabase(db));
  const instance = createTaskModule({
    taskPlanRepository: repositories.taskPlanRepository,
    taskOccurrenceRepository: repositories.taskOccurrenceRepository,
    taskWriteTransactionRunner: repositories.taskWriteTransactionRunner,
    userTimeContextPort: createTimePort(),
    runtimeContributions: [createTaskRuntimeContribution()],
  });
  await instance.start();
  const client = createOfflineTaskClient({
    instance,
    planRepository: repositories.taskPlanRepository,
    occurrenceRepository: repositories.taskOccurrenceRepository,
    userTimeContextPort: createTimePort(),
    getIdentityId: () => IDENTITY_ID,
    onMutation,
  });
  return {
    client,
    instance,
    planRepository: repositories.taskPlanRepository,
    occurrenceRepository: repositories.taskOccurrenceRepository,
  };
}

async function pendingCount(db: PowerSyncDatabase): Promise<number> {
  const row = await db.get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM ps_crud WHERE json_extract(data, '$.type') IN ('task_plans', 'task_occurrences', 'task_plan_history')",
  );
  return typeof row?.count === 'number' ? row.count : 0;
}

async function countRow(db: PowerSyncDatabase, table: string): Promise<number> {
  const row = await db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`);
  return typeof row?.count === 'number' ? row.count : 0;
}

class WatchProbe {
  frames = 0;
  firstFrameMs = -1;
  private startedAt = performance.now();
  private controller = new AbortController();
  private waiters: Array<{
    target: number;
    resolve: () => void;
    reject: (e: Error) => void;
    timer: number;
  }> = [];
  private error: Error | null = null;

  constructor(
    private readonly db: PowerSyncDatabase,
    private readonly sql: string,
  ) {}

  start(): void {
    void (async () => {
      try {
        for await (const _frame of this.db.watch(this.sql, [], {
          signal: this.controller.signal,
        })) {
          this.frames += 1;
          if (this.firstFrameMs < 0) this.firstFrameMs = performance.now() - this.startedAt;
          for (const waiter of this.waiters.slice()) {
            if (this.frames >= waiter.target) {
              clearTimeout(waiter.timer);
              this.waiters = this.waiters.filter((entry) => entry !== waiter);
              waiter.resolve();
            }
          }
        }
      } catch (error) {
        if (this.controller.signal.aborted) return;
        this.error = error instanceof Error ? error : new Error(String(error));
        for (const waiter of this.waiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.reject(this.error);
        }
      }
    })();
  }

  waitForFrames(target: number, timeoutMs: number): Promise<void> {
    if (this.frames >= target) return Promise.resolve();
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.waiters = this.waiters.filter((entry) => entry.timer !== timer);
        reject(new Error(`watch timeout after ${timeoutMs} ms (frames=${this.frames})`));
      }, timeoutMs);
      this.waiters.push({ target, resolve, reject, timer });
    });
  }

  stop(): void {
    this.controller.abort();
  }
}

async function run(): Promise<TaskOfflineEvidence> {
  const totalStartedAt = performance.now();
  const phases: PhaseEvidence[] = [];
  let uploadEvidence: TaskOfflineEvidence['upload'] = null;
  let db: PowerSyncDatabase | null = null;
  let instance: TaskModuleInstance | null = null;

  const runtime = {
    platform: 'web-wasqlite',
    dbFilename: '',
    sdkName: '',
  };
  const timing = {
    dbOpenMs: 0,
    taskFactoryMs: 0,
    watchFirstFrameMs: null as number | null,
    reopenMs: 0,
    totalMs: 0,
    softBudgetMs: 2500,
  };

  const phase = async (key: string, fn: () => Promise<string>) => {
    const startedAt = performance.now();
    try {
      const evidence = await fn();
      phases.push({
        key,
        passed: true,
        ms: Math.round((performance.now() - startedAt) * 100) / 100,
        evidence,
      });
    } catch (error) {
      phases.push({
        key,
        passed: false,
        ms: Math.round((performance.now() - startedAt) * 100) / 100,
        evidence: '',
        error: describeFailure(error),
      });
    }
  };

  try {
    runtime.dbFilename = await mobileDatabaseFilename({
      serverBaseUrl: SERVER_URL,
      profile: PROFILE,
      identityId: IDENTITY_ID,
    });
    const schemaModule = await import('@memoflow/powersync-schema');
    const dbOpenStartedAt = performance.now();
    db = new PowerSyncDatabase({
      schema: schemaModule.PowerSyncAppSchema,
      database: { dbFilename: runtime.dbFilename },
    } as unknown as ConstructorParameters<typeof PowerSyncDatabase>[0]);
    await phase('open-db-schema', async () => {
      await db!.init();
      runtime.sdkName = (db as unknown as { sdkName?: string }).sdkName ?? '';
      const version = await db!.get<{ sqlite_version: string }>(
        'SELECT sqlite_version() AS sqlite_version',
      );
      return `dbFilename=${runtime.dbFilename} sdkName=${runtime.sdkName} sqlite_version=${version.sqlite_version}`;
    });
    timing.dbOpenMs = Math.round((performance.now() - dbOpenStartedAt) * 100) / 100;

    const firstFrameProbe = new WatchProbe(db, 'SELECT id FROM task_plans ORDER BY id');
    firstFrameProbe.start();
    await firstFrameProbe.waitForFrames(1, 10_000);
    timing.watchFirstFrameMs = Math.round(firstFrameProbe.firstFrameMs * 100) / 100;
    firstFrameProbe.stop();

    const factoryStartedAt = performance.now();
    const composed = await composeTaskClient(db, () => undefined);
    instance = composed.instance;
    timing.taskFactoryMs = Math.round((performance.now() - factoryStartedAt) * 100) / 100;
    const { client } = composed;
    const today = new Date().toISOString().slice(0, 10) as Ymd;
    let planId = '';
    let occurrenceId = '';
    let editWatchResult: { frames: number; firstFrameMs: number } | null = null;

    await phase('offline-create-plan', async () => {
      const result = await client.createPlan({
        name: 'Offline Task',
        description: null,
        schedule: { kind: 'OneTime', date: today, timing: { kind: 'AllDay' } },
        reminderConfig: null,
        importance: 'Moderate',
        labelIds: [],
        goalBinding: null,
        checklist: [],
        completionPolicy: 'AllowCorrection',
      });
      if (!result.ok) throw new Error(`createPlan failed: ${describeFailure(result.error)}`);
      planId = String(result.data.plan.id);
      if (!planId.startsWith('ITaskPlanId_')) throw new Error('plan id missing prefix');
      if (result.data.occurrenceCount < 1) throw new Error('expected generated occurrence');
      const list = await client.listPlans({});
      if (!list.ok || list.data.plans.length !== 1)
        throw new Error('listPlans did not see local plan');
      return `planId=${planId} occurrenceCount=${result.data.occurrenceCount} listTotal=${list.data.total}`;
    });

    await phase('offline-edit-and-complete', async () => {
      const editWatch = new WatchProbe(db!, 'SELECT id, name, version FROM task_plans ORDER BY id');
      editWatch.start();
      await editWatch.waitForFrames(1, 8_000);
      const updated = await client.updatePlan(planId, { name: 'Offline Task Edited' });
      if (!updated.ok) throw new Error(`updatePlan failed: ${describeFailure(updated.error)}`);
      await editWatch.waitForFrames(2, 8_000);
      editWatchResult = { frames: editWatch.frames, firstFrameMs: editWatch.firstFrameMs };
      editWatch.stop();
      const occurrences = await client.listOccurrencesByDateRange(
        Date.parse(`${today}T00:00:00.000Z`),
        Date.parse(`${today}T23:59:59.999Z`),
        { includeOverdueOpen: true },
      );
      if (!occurrences.ok || occurrences.data.length < 1)
        throw new Error('occurrence not readable locally');
      occurrenceId = String(occurrences.data[0]!.id);
      const completed = await client.completeOccurrence(occurrenceId);
      if (!completed.ok)
        throw new Error(`completeOccurrence failed: ${describeFailure(completed.error)}`);
      if (completed.data.status !== 'Completed') throw new Error('occurrence not Completed');
      return `name=${updated.data.name} occurrenceId=${occurrenceId} status=${completed.data.status}`;
    });

    await phase('watch-triggered-refresh', async () => {
      if (!editWatchResult || editWatchResult.frames < 2)
        throw new Error('watch did not emit a write-triggered refresh');
      const row = await db!.get<{ name: string }>('SELECT name FROM task_plans WHERE id = ?', [
        planId,
      ]);
      if (row.name !== 'Offline Task Edited') throw new Error('watch snapshot missing edit');
      return `watchFrames=${editWatchResult.frames} writeTriggered=+${editWatchResult.frames - 1} name=${row.name} firstFrameMs=${editWatchResult.firstFrameMs.toFixed(2)}`;
    });

    const pendingBefore = await pendingCount(db);
    await phase('queue-pending-before-close', async () => {
      if (pendingBefore < 2) throw new Error(`expected queued CRUD ops, got ${pendingBefore}`);
      return `ps_crud_task_rows=${pendingBefore}`;
    });

    const reopenStartedAt = performance.now();
    await phase('close-reopen-persistence', async () => {
      await Promise.resolve(instance?.dispose() as unknown).catch(() => undefined);
      instance = null;
      await db!.close();
      db = null;
      const reopened = new PowerSyncDatabase({
        schema: schemaModule.PowerSyncAppSchema,
        database: { dbFilename: runtime.dbFilename },
      } as unknown as ConstructorParameters<typeof PowerSyncDatabase>[0]);
      await reopened.init();
      db = reopened;
      const composedReopened = await composeTaskClient(reopened, () => undefined);
      instance = composedReopened.instance;
      const list = await composedReopened.client.listPlans({});
      if (!list.ok || list.data.plans.length !== 1) throw new Error('plan lost after reopen');
      const plan = list.data.plans[0]!;
      if (plan.name !== 'Offline Task Edited') throw new Error('edited name lost after reopen');
      const occ = await composedReopened.client.getOccurrence(occurrenceId);
      if (!occ.ok || occ.data.status !== 'Completed')
        throw new Error('completion lost after reopen');
      const pendingAfterReopen = await pendingCount(reopened);
      return `name=${plan.name} occurrenceStatus=${occ.data.status} ps_crud_task_rows=${pendingAfterReopen} occurrences=${await countRow(reopened, 'task_occurrences')}`;
    });
    timing.reopenMs = Math.round((performance.now() - reopenStartedAt) * 100) / 100;

    await phase('connector-credentials-and-upload', async () => {
      const requests: Array<{ url: string; init?: RequestInit }> = [];
      const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        requests.push({ url, init });
        if (url.endsWith('/powersync/token')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: { token: 'ps-jwt', endpoint: 'https://sync.example.com', expiresIn: 300 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.endsWith('/powersync/crud')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            transactions?: Array<{ transactionId: string; ops: unknown[] }>;
          };
          const transactions = body.transactions ?? [];
          return new Response(
            JSON.stringify({
              ok: true,
              data: { transactionIds: transactions.map((t) => t.transactionId) },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch;
      const connector = new MobilePowerSyncConnector({
        apiBaseUrl: 'https://offline-test.example.com/api/v1',
        getAccessToken: async () => 'session-bearer-token',
        guardedTables: new Set(schemaModule.POWERSYNC_VERSION_GUARDED_TABLES),
        fetchImpl: mockFetch,
      });
      const credentials = await connector.fetchCredentials();
      if (credentials.token !== 'ps-jwt' || credentials.endpoint !== 'https://sync.example.com')
        throw new Error('credentials contract mismatch');
      const tokenRequest = requests.find((r) => r.url.endsWith('/powersync/token'));
      const authHeader = new Headers(tokenRequest?.init?.headers).get('authorization');
      if (authHeader !== 'Bearer session-bearer-token') throw new Error('Bearer token not sent');
      const pendingBeforeUpload = await pendingCount(db!);
      await connector.uploadData(db!);
      const pendingAfter = await pendingCount(db!);
      if (pendingAfter !== 0) throw new Error(`upload queue not drained: ${pendingAfter}`);
      const crudRequests = requests
        .filter((r) => r.url.endsWith('/powersync/crud'))
        .map((request) => {
          const body = JSON.parse(String(request.init?.body ?? '{}')) as {
            transactions?: Array<{ transactionId: string; ops: Array<{ type?: string }> }>;
          };
          const transactions = body.transactions ?? [];
          return {
            opTypes: [...new Set(transactions.flatMap((t) => t.ops.map((op) => op.type ?? '')))],
            transactionCount: transactions.length,
            operationCount: transactions.reduce((n, t) => n + t.ops.length, 0),
            transactionIds: transactions.map((t) => t.transactionId),
          };
        });
      if (crudRequests.length === 0) throw new Error('no CRUD upload request captured');
      uploadEvidence = {
        tokenAuthorization: authHeader,
        crudRequests,
        pendingBefore: pendingBeforeUpload,
        pendingAfter,
      };
      return `tokenAuth=${authHeader} crudRequests=${crudRequests.length} ops=${crudRequests.reduce((n, r) => n + r.operationCount, 0)} pending=${pendingBeforeUpload}->${pendingAfter}`;
    });
  } catch (error) {
    return {
      passed: false,
      runtime,
      timing,
      phases,
      upload: uploadEvidence,
      error: describeFailure(error),
    };
  } finally {
    await Promise.resolve(instance?.dispose() as unknown).catch(() => undefined);
    await db?.close().catch(() => undefined);
  }

  timing.totalMs = Math.round((performance.now() - totalStartedAt) * 100) / 100;
  const passed = phases.length >= 7 && phases.every((p) => p.passed);
  return { passed, runtime, timing, phases, upload: uploadEvidence };
}

void run().then((evidence) => {
  window.__taskOfflineEvidence = evidence;
  console.log('[task-offline-evidence]', JSON.stringify(evidence));
});
