/**
 * #1688 mobile SQLite verification self-test (minimal spike check only).
 *
 * Uses the three packages locked by the #1688 B1 decision:
 *   - `@powersync/capacitor 0.10.3` (beta)
 *   - `@powersync/web 2.7.2`
 *   - `@capacitor-community/sqlite 9.0.0`
 *
 * No task/business tables are touched: the schema below is a minimal fixture that exercises
 * the PowerSync client API (open, write, transaction + rollback, watch, reopen persistence).
 * The full `PowerSyncAppSchema` is deliberately NOT used here.
 *
 * Android semantics verified by the spike (#1688): writes go through `execute` without a
 * `RETURNING` clause; reads go through `getAll`/`getOptional`/`watch` with `SELECT` first.
 */
import { Capacitor } from '@capacitor/core';
import { PowerSyncDatabase } from '@powersync/capacitor';
import { column, Schema, Table } from '@powersync/web';

/** Default database filename used by the self-test page. */
export const SELFTEST_DB_FILENAME = 'memoflow-selftest-1688.sqlite';

/** Second filename used to prove multi-database filename isolation. */
export const SELFTEST_ISOLATION_DB_FILENAME = 'memoflow-selftest-1688-b.sqlite';

/** Marker row that survives a strong kill and lets the next launch check persistence. */
export const PERSISTENCE_ROW_LABEL = 'persist-after-kill';

const self_test_rows = new Table({
  label: column.text,
  value: column.integer,
  created_at: column.text,
});

const SelfTestSchema = new Schema({
  self_test_rows,
});

type SelfTestRow = {
  id: string;
  label: string;
  value: number;
  created_at: string;
};

export type SelfTestPhaseStatus = 'passed' | 'failed';

export type SelfTestPhaseKey =
  | 'open'
  | 'write'
  | 'rollback'
  | 'watch'
  | 'isolation'
  | 'persistence-after-close-reopen';

export interface SelfTestPhaseResult {
  key: SelfTestPhaseKey;
  label: string;
  status: SelfTestPhaseStatus;
  evidence: string;
  error?: string;
  ms: number;
}

export interface SelfTestRuntimeInfo {
  platform: string;
  isNativePlatform: boolean;
  sdkName: string;
  dbFilename: string;
  isolationDbFilename: string;
}

export interface SelfTestResult {
  runtime: SelfTestRuntimeInfo;
  phases: SelfTestPhaseResult[];
  totalMs: number;
  passed: boolean;
}

export interface SelfTestOptions {
  dbFilename?: string;
  isolationDbFilename?: string;
  /** Test hook: budget for the watch phase (default 5000 ms). */
  watchTimeoutMs?: number;
}

const PHASE_ORDER: ReadonlyArray<{ key: SelfTestPhaseKey; label: string }> = [
  { key: 'open', label: '建库（open + PowerSync schema 安装）' },
  { key: 'write', label: '写入（execute 无 RETURNING）' },
  { key: 'rollback', label: '事务回滚（写后回滚，行数不变）' },
  { key: 'watch', label: 'watch（首帧 + 写后触发）' },
  { key: 'isolation', label: '多库文件名隔离' },
  { key: 'persistence-after-close-reopen', label: '关库重开持久化（强杀后重进的核心核验点）' },
];

const PHASE_LABELS = Object.fromEntries(
  PHASE_ORDER.map((phase) => [phase.key, phase.label]),
) as Record<SelfTestPhaseKey, string>;

function nowIso(): string {
  return new Date().toISOString();
}

const ROLLBACK_MARKER = 'intentional rollback #1688';

function errorText(error: Error): string {
  const { name, message } = error;
  return name ? `${name}: ${message}` : message;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ? `${errorText(error)}\n${error.stack}` : errorText(error);
  }
  try {
    return typeof error === 'string' ? error : JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return errorText(error);
  try {
    return typeof error === 'string' ? error : JSON.stringify(error);
  } catch {
    return String(error);
  }
}

type WatchedRow = Record<string, unknown> & { id?: unknown; label?: unknown };

class WatchProbe {
  private count = 0;
  private triggerWaiters: Array<{
    rowId: string;
    resolve: () => void;
    reject: (e: Error) => void;
  }> = [];
  private firstFrameWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  private lastError: Error | null = null;
  private abort: AbortController | null = null;
  private startedAt = 0;
  private firstFrameAt: number | null = null;

  constructor(
    private readonly db: PowerSyncDatabase,
    private readonly sql: string,
  ) {}

  get triggerCount(): number {
    return this.count;
  }

  get timeToFirstFrameMs(): number | null {
    return this.firstFrameAt === null ? null : this.firstFrameAt - this.startedAt;
  }

  start(): void {
    this.abort = new AbortController();
    this.startedAt = performance.now();
    const iterable = this.db.watch(this.sql, [], { signal: this.abort.signal }) as AsyncIterable<{
      rows?: { _array?: readonly WatchedRow[] };
    }>;
    void (async () => {
      try {
        for await (const result of iterable) {
          this.count += 1;
          if (this.firstFrameAt === null) {
            this.firstFrameAt = performance.now();
            for (const waiter of this.firstFrameWaiters.splice(0)) waiter.resolve();
          }
          const rows = result.rows?._array ?? [];
          for (const waiter of this.triggerWaiters.slice()) {
            const visible = rows.some((row) => row.id === waiter.rowId);
            if (visible) {
              this.triggerWaiters = this.triggerWaiters.filter((entry) => entry !== waiter);
              waiter.resolve();
            }
          }
        }
      } catch (error) {
        if (this.abort?.signal.aborted) return;
        this.lastError = error instanceof Error ? error : new Error(String(error));
        for (const waiter of this.triggerWaiters.splice(0)) waiter.reject(this.lastError);
        for (const waiter of this.firstFrameWaiters.splice(0)) waiter.reject(this.lastError);
      }
    })();
  }

  stop(): void {
    this.abort?.abort();
  }

  waitForFirstFrame(timeoutMs: number): Promise<void> {
    if (this.firstFrameAt !== null) return Promise.resolve();
    if (this.lastError) return Promise.reject(this.lastError);
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`watch did not emit a first frame within ${timeoutMs} ms`));
      }, timeoutMs);
      this.firstFrameWaiters.push({
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  /** Waits until a post-subscription watch emission contains the given row id. */
  waitForRow(rowId: string, timeoutMs: number): Promise<void> {
    if (this.lastError) return Promise.reject(this.lastError);
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `watch did not show row "${rowId}" within ${timeoutMs} ms (count=${this.count})`,
          ),
        );
      }, timeoutMs);
      this.triggerWaiters.push({
        rowId,
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }
}

async function runPhase(
  key: SelfTestPhaseKey,
  fn: () => Promise<string>,
): Promise<SelfTestPhaseResult> {
  const startedAt = performance.now();
  try {
    const evidence = await fn();
    return {
      key,
      label: PHASE_LABELS[key],
      status: 'passed',
      evidence,
      ms: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  } catch (error) {
    console.error(`[mobile-selftest] phase "${key}" failed`, error);
    return {
      key,
      label: PHASE_LABELS[key],
      status: 'failed',
      evidence: '',
      error: describeError(error),
      ms: Math.round((performance.now() - startedAt) * 100) / 100,
    };
  }
}

function createDb(dbFilename: string): PowerSyncDatabase {
  return new PowerSyncDatabase({
    schema: SelfTestSchema,
    database: { dbFilename },
  });
}

/**
 * SDK name reported by the PowerSync database, when the installed SDK exposes it.
 * `@powersync/web` declares `sdkName` on its class but omits it from the `PowerSyncDatabase`
 * interface, so we read it structurally instead of depending on SDK internals.
 */
function sdkNameOf(db: PowerSyncDatabase): string {
  const value = (db as unknown as { sdkName?: unknown }).sdkName;
  return typeof value === 'string' ? value : '';
}

function releaseResource(resource: { close?: () => Promise<void> } | null): void {
  const closing = resource?.close?.();
  if (closing) void closing.catch(() => {});
}

async function readRows(db: PowerSyncDatabase): Promise<SelfTestRow[]> {
  return db.getAll<SelfTestRow>('SELECT id, label, value FROM self_test_rows ORDER BY id');
}

let running = false;

/**
 * Runs the minimal self-test against real PowerSync + SQLite (native Capacitor SQLite on
 * Android, WASQLite on the web fallback). Every phase reports its own evidence or raw error.
 */
export async function runMobileSelfTest(options: SelfTestOptions = {}): Promise<SelfTestResult> {
  if (running) {
    throw new Error('mobile self-test is already running');
  }
  running = true;
  const startedAt = performance.now();
  const dbFilename = options.dbFilename ?? SELFTEST_DB_FILENAME;
  const isolationDbFilename = options.isolationDbFilename ?? SELFTEST_ISOLATION_DB_FILENAME;
  const watchTimeoutMs = options.watchTimeoutMs ?? 5000;

  const runtime: SelfTestRuntimeInfo = {
    platform: Capacitor.getPlatform(),
    isNativePlatform: Capacitor.isNativePlatform(),
    sdkName: '',
    dbFilename,
    isolationDbFilename,
  };
  const phases: SelfTestPhaseResult[] = [];

  let db: PowerSyncDatabase | null = null;
  let isolationDb: PowerSyncDatabase | null = null;
  let watch: WatchProbe | null = null;

  const releaseWatchProbe = (): void => {
    if (watch === null) return;
    watch.stop();
    watch = null;
  };

  const finalize = (): SelfTestResult => {
    releaseWatchProbe();
    const closingIsolation = isolationDb;
    isolationDb = null;
    const closingDb = db;
    db = null;
    void closingIsolation?.close().catch(() => {});
    void closingDb?.close().catch(() => {});
    return {
      runtime,
      phases,
      totalMs: Math.round((performance.now() - startedAt) * 100) / 100,
      passed:
        phases.length === PHASE_ORDER.length && phases.every((phase) => phase.status === 'passed'),
    };
  };

  /** Marks phases that were not reached as failed with the reason, so the page never hides them. */
  const failRemaining = (reason: string): void => {
    const seen = new Set(phases.map((phase) => phase.key));
    for (const { key, label } of PHASE_ORDER) {
      if (seen.has(key)) continue;
      phases.push({
        key,
        label,
        status: 'failed',
        evidence: '',
        error: `未执行：${reason}`,
        ms: 0,
      });
    }
  };

  let openDb: PowerSyncDatabase;
  try {
    openDb = createDb(dbFilename);
    db = openDb;
  } catch (error) {
    phases.push({
      key: 'open',
      label: PHASE_LABELS.open,
      status: 'failed',
      evidence: '',
      error: describeError(error),
      ms: 0,
    });
    failRemaining('open phase failed');
    running = false;
    return finalize();
  }

  try {
    // 1. Open database: PowerSync init runs migrations, registers the core extension and the
    //    update hooks through the Capacitor SQLite driver (native) or WASQLite (web).
    const openResult = await runPhase('open', async () => {
      await openDb.init();
      runtime.sdkName = sdkNameOf(openDb);
      const { sqlite_version } = await openDb.get<{ sqlite_version: string }>(
        'SELECT sqlite_version() AS sqlite_version',
      );
      const existingRows = await readRows(openDb);
      const persistedMarkerBeforeWrite = existingRows.some(
        (row) => row.id === 'row-1' && row.label === PERSISTENCE_ROW_LABEL && row.value === 1,
      );
      return `dbFilename=${dbFilename} sdkName=${runtime.sdkName} sqlite_version=${sqlite_version} persistedMarkerBeforeWrite=${persistedMarkerBeforeWrite}`;
    });
    phases.push(openResult);

    if (openResult.status === 'passed') {
      // 2. Write the marker row (also the row checked after a strong kill on the next launch).
      phases.push(
        await runPhase('write', async () => {
          await openDb.execute(
            'INSERT OR REPLACE INTO self_test_rows (id, label, value, created_at) VALUES (?, ?, ?, ?)',
            ['row-1', PERSISTENCE_ROW_LABEL, 1, nowIso()],
          );
          const rows = await readRows(openDb);
          const marker = rows.find((row) => row.id === 'row-1');
          if (!marker || marker.label !== PERSISTENCE_ROW_LABEL || marker.value !== 1) {
            throw new Error(`marker row missing after write: ${JSON.stringify(rows)}`);
          }
          return `rows=${rows.length} marker=${marker.id}/${marker.label}/${marker.value}`;
        }),
      );

      // 3. Transaction rollback: write inside writeTransaction and throw; the row count before
      //    and after must match and the rolled-back row must not exist.
      phases.push(
        await runPhase('rollback', async () => {
          const before = await readRows(openDb);
          let caught: unknown = null;
          try {
            await openDb.writeTransaction(async (tx) => {
              await tx.execute(
                'INSERT INTO self_test_rows (id, label, value, created_at) VALUES (?, ?, ?, ?)',
                ['row-rollback', 'must-be-rolled-back', 999, nowIso()],
              );
              throw new Error(ROLLBACK_MARKER);
            });
          } catch (error) {
            // The rollback is proven by the exact phase-owned error (not a loose substring
            // match) plus the row-count check below. Only the sentinel is accepted as `caught`.
            if (!(error instanceof Error) || errorText(error) !== `Error: ${ROLLBACK_MARKER}`) {
              caught = null;
            } else {
              caught = error;
            }
          }
          if (caught === null) {
            throw new Error(
              'writeTransaction did not throw the rollback sentinel (or resolved unexpectedly)',
            );
          }
          const after = await readRows(openDb);
          const rolledBack = await openDb.getOptional<SelfTestRow>(
            'SELECT id FROM self_test_rows WHERE id = ?',
            ['row-rollback'],
          );
          if (after.length !== before.length || rolledBack !== null) {
            throw new Error(
              `rollback did not restore row count: before=${before.length} after=${after.length} rolledBackRow=${JSON.stringify(rolledBack)}`,
            );
          }
          return `rows before=${before.length} after=${after.length} rolledBackRow=null (caught: ${messageOf(caught)})`;
        }),
      );

      // 4. watch: first frame, then an execute write (no RETURNING) must trigger another
      //    emission carrying the new row. A failed prerequisite phase is reported as a failed
      //    watch phase instead of being silently skipped.
      phases.push(
        await runPhase('watch', async () => {
          const failedPrereq = phases.find(
            (phase) =>
              (phase.key === 'write' || phase.key === 'rollback') && phase.status === 'failed',
          );
          if (failedPrereq) throw new Error(`prerequisite phase "${failedPrereq.key}" failed`);
          const probe = new WatchProbe(
            openDb,
            'SELECT id, label, value FROM self_test_rows ORDER BY id',
          );
          watch = probe;
          probe.start();
          await probe.waitForFirstFrame(watchTimeoutMs);
          const countAfterFirstFrame = probe.triggerCount;
          const timeToFirstFrame = probe.timeToFirstFrameMs;
          const rowId = 'row-watch';
          const waitForWrite = probe.waitForRow(rowId, watchTimeoutMs);
          await openDb.execute(
            'INSERT OR REPLACE INTO self_test_rows (id, label, value, created_at) VALUES (?, ?, ?, ?)',
            [rowId, 'watch-trigger', 2, nowIso()],
          );
          await waitForWrite;
          const writeTriggered = probe.triggerCount - countAfterFirstFrame;
          return `triggers=${probe.triggerCount} firstFrame=${timeToFirstFrame === null ? 'n/a' : `${Math.round(timeToFirstFrame * 100) / 100} ms`} writeTriggered=+${writeTriggered} saw=${rowId}`;
        }),
      );
    }

    // 5. Multi-database filename isolation: a second PowerSync instance with another filename
    //    must not see the first database's rows (and the first must not see the second's).
    phases.push(
      await runPhase('isolation', async () => {
        if (openResult.status !== 'passed') throw new Error('open phase failed, isolation skipped');
        const second = createDb(isolationDbFilename);
        isolationDb = second;
        await second.init();
        // A strong-kill relaunch reuses the same app data directory, so the probe row
        // written by an earlier launch must not leak into this run's isolation check.
        await second.execute('DELETE FROM self_test_rows WHERE id = ?', ['row-b']);
        const bRowsBefore = await readRows(second);
        await second.execute(
          'INSERT OR REPLACE INTO self_test_rows (id, label, value, created_at) VALUES (?, ?, ?, ?)',
          ['row-b', 'isolation-b', 7, nowIso()],
        );
        const bRowsAfter = await readRows(second);
        const aRowsAfter = await readRows(openDb);
        const bVisibleInA = aRowsAfter.some((row) => row.id === 'row-b');
        if (bRowsBefore.length !== 0 || bRowsAfter.length !== 1 || bVisibleInA) {
          throw new Error(
            `isolation mismatch: bBefore=${bRowsBefore.length} bAfter=${bRowsAfter.length} bVisibleInA=${bVisibleInA}`,
          );
        }
        return `${isolationDbFilename}: before=${bRowsBefore.length} after=${bRowsAfter.length}; ${dbFilename}: rows=${aRowsAfter.length}, b row visible in a=${bVisibleInA}`;
      }),
    );
    releaseResource(isolationDb);
    isolationDb = null;

    // 6. Close -> reopen the same filename and check the marker row is still there. On a real
    //    device this is the launch after a force-kill; on web Chromium it is close/reopen.
    phases.push(
      await runPhase('persistence-after-close-reopen', async () => {
        if (openResult.status !== 'passed')
          throw new Error('open phase failed, persistence skipped');
        await openDb.close();
        db = null;
        const reopened = createDb(dbFilename);
        db = reopened;
        try {
          await reopened.init();
          const rows = await readRows(reopened);
          const marker = rows.find((row) => row.label === PERSISTENCE_ROW_LABEL && row.value === 1);
          if (!marker) {
            throw new Error(`persistence marker missing after reopen: ${JSON.stringify(rows)}`);
          }
          const ids = rows.map((row) => row.id).join(',');
          return `dbFilename=${dbFilename} rows=${rows.length} ids=${ids}`;
        } finally {
          await reopened
            .close()
            .catch((error: unknown) => console.error('[mobile-selftest] close reopen db', error));
          db = null;
        }
      }),
    );
  } finally {
    failRemaining('未执行');
    running = false;
    releaseWatchProbe();
  }
  releaseResource(isolationDb);
  isolationDb = null;
  releaseResource(db);
  db = null;
  return finalize();
}
