import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  createTestServerStateRuntime,
  type ServerStateRuntime,
} from '@memoflow/app-vue/platform/server-state';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { composeLabel } from './compose-label';
import { boundIdentity } from './offline-context';
import { OfflineLocalRuntimeUnavailableError, createOfflineService } from './offline-service';
import { clearServerSelection, writeServerSelection } from '../server-selection';
import { initWebRuntime, resetWebRuntimeForTests } from '../runtime';
import {
  initMobileTaskOffline,
  shutdownMobileTaskOffline,
  LABEL_WATCH_TABLES,
  labelWatchSql,
  getMobileTaskOfflineRuntime,
} from './runtime';

/**
 * #1689 F1-b Label 离线装配闭环（compose-label）。
 *
 * 在真实 SQLite 上使用可脚本化 `watch` 帧的 PowerSyncDatabase 测试替身，
 * 覆盖：
 * 1. 访客打开目标页面（标签目录）时，标签请求 HTTP 次数为零；
 * 2. 断网创建标签并关联目标（Goal/Task 关联表），重启后仍可读取；
 * 3. 云端变更落库后，目录及关联表监听触发统一失效，刷新目录；
 * 4. 清理 A 的标签目录缓存，保留 B 的缓存；
 * 5. Label 局部初始化失败不拖垮五个核心域（Task/Goal/Schedule/Notification/Routine）。
 */

const owner = 'IdentityId_550e8400-e29b-41d4-a716-446655440001';
const other = 'IdentityId_550e8400-e29b-41d4-a716-446655440002';

type WatchHandle = {
  readonly sql: string;
  pushFrame(): void;
  end(): void;
};

const harness = vi.hoisted(() => ({
  watches: new Map<string, WatchHandle>(),
  failLabelCompose: false,
  fixture: null as ReturnType<typeof createPowerSyncSqliteFixture> | null,
  db: null as IElectronDatabase | null,
}));

function tableOf(sql: string): string {
  const match = /FROM\s+([a-z_]+)/i.exec(sql);
  return match?.[1] ?? sql;
}

vi.mock('@powersync/capacitor', () => ({
  PowerSyncDatabase: class {
    private fixture: ReturnType<typeof createPowerSyncSqliteFixture> | null = null;

    async init(): Promise<void> {
      const fixture = createPowerSyncSqliteFixture();
      this.fixture = fixture;
      harness.fixture = fixture;
      harness.db = fixture.db;
    }

    watch(sql: string, _parameters: unknown[], options?: { signal?: AbortSignal }) {
      // Validate the projection against the real schema-backed fixture so an
      // invalid watch SELECT (e.g. a column the table does not have) fails fast.
      this.fixture!.sql.prepare(sql);
      const table = tableOf(sql);
      const queue: Array<'frame' | 'end'> = [];
      let wake: (() => void) | null = null;
      let closed = false;
      const notify = () => {
        const current = wake;
        wake = null;
        current?.();
      };
      const end = () => {
        if (closed) return;
        closed = true;
        queue.push('end');
        notify();
      };
      options?.signal?.addEventListener('abort', end, { once: true });
      harness.watches.set(table, {
        sql,
        pushFrame: () => {
          if (closed) return;
          queue.push('frame');
          notify();
        },
        end,
      });
      return (async function* () {
        // The first frame settles without triggering invalidation.
        yield {};
        while (true) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
          const next = queue.shift();
          if (!next || next === 'end') return;
          yield {};
        }
      })();
    }

    async connect(): Promise<void> {}
    async disconnect(): Promise<void> {}
    async close(): Promise<void> {
      this.fixture?.close();
    }

    execute(sql: string, parameters?: unknown[]) {
      return this.fixture!.db.execute(sql, parameters as never);
    }

    getAll<T>(sql: string, parameters?: unknown[]) {
      return this.fixture!.db.getAll<T>(sql, parameters as never);
    }

    getOptional<T>(sql: string, parameters?: unknown[]) {
      return this.fixture!.db.getOptional<T>(sql, parameters as never);
    }

    get<T>(sql: string, parameters?: unknown[]) {
      return this.fixture!.db.get<T>(sql, parameters as never);
    }

    writeTransaction<T>(callback: (tx: unknown) => Promise<T>) {
      return this.fixture!.db.writeTransaction((tx) => callback(tx));
    }
  },
}));

vi.mock('@memoflow/powersync-schema', async () => {
  const actual = await vi.importActual<typeof import('@memoflow/powersync-schema')>(
    '@memoflow/powersync-schema',
  );
  return actual;
});

const serverStateModule = await import('../../server-state');

function data<T>(result: { ok: true; data: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}

function installServerState(identityScope: string): ServerStateRuntime {
  const runtime = createTestServerStateRuntime();
  vi.spyOn(serverStateModule, 'getWebServerStateRuntime').mockReturnValue(runtime);
  return runtime;
}

afterEach(async () => {
  await shutdownMobileTaskOffline().catch(() => undefined);
  harness.watches.clear();
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  clearServerSelection();
  resetWebRuntimeForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function enterGuestRuntime() {
  vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
  writeServerSelection({ kind: 'guest', baseUrl: null });
  return initWebRuntime();
}

describe('compose-label (#1689 F1-b)', () => {
  it('guest opens the label catalog with zero HTTP label requests', async () => {
    const runtime = await enterGuestRuntime();
    expect(runtime.mode).toBe('bundled');
    expect(runtime.selection.kind).toBe('guest');
    const serverState = installServerState(owner);
    onTestFinished(() => serverState.dispose());
    const offline = await initMobileTaskOffline({ runtime, getIdentityId: () => owner });
    onTestFinished(() => shutdownMobileTaskOffline());
    expect(offline).not.toBeNull();

    const loadHttp = vi.fn(async () => ({
      listLabels: vi.fn(async () => {
        throw new Error('HTTP label request must not happen for guests');
      }),
    }));
    const service = createOfflineService(
      loadHttp,
      () => getMobileTaskOfflineRuntime()?.labelClient,
    );

    expect(data(await service.listLabels())).toEqual([]);
    const created = data(await service.createLabel({ name: 'Work' }));
    expect(data(await service.listLabels({ limit: 500 }))).toMatchObject([{ id: created.id }]);
    await Promise.resolve();
    expect(loadHttp).not.toHaveBeenCalled();
  });

  it('guest label requests stay off HTTP when the local runtime failed to initialize', async () => {
    await enterGuestRuntime();
    const loadHttp = vi.fn(async () => ({ listLabels: vi.fn(async () => []) }));
    const service = createOfflineService(loadHttp, () => undefined);
    expect(() => service.listLabels()).toThrow(OfflineLocalRuntimeUnavailableError);
    expect(() => service.createLabel({ name: 'Work' })).toThrow(
      'Guest local runtime unavailable for createLabel',
    );
    await Promise.resolve();
    expect(loadHttp).not.toHaveBeenCalled();
  });

  it('creates labels and links offline and still reads them after a restart', async () => {
    const fixture = createPowerSyncSqliteFixture();
    onTestFinished(() => fixture.close());
    const first = await composeLabel(
      fixture.db,
      { now: () => 1_700_000_000_000 },
      boundIdentity(owner, () => owner),
      vi.fn(),
    );
    const work = data(await first.client.createLabel({ name: 'Work', color: '#3b82f6' }));
    const health = data(await first.client.createLabel({ name: 'Health' }));
    await fixture.db.execute(
      'INSERT INTO goal_labels (id, identity_id, goal_id, label_id) VALUES (?, ?, ?, ?)',
      ['goal-label-1', owner, 'goal-1', work.id],
    );
    await fixture.db.execute(
      'INSERT INTO task_labels (id, identity_id, task_plan_id, label_id) VALUES (?, ?, ?, ?)',
      ['task-label-1', owner, 'task-1', health.id],
    );
    first.dispose();

    // 重启：对同一个 SQLite 文件重新装配组合根，之前的标签与关联仍可读取。
    const restarted = await composeLabel(
      fixture.db,
      { now: () => 1_800_000_000_000 },
      boundIdentity(owner, () => owner),
      vi.fn(),
    );
    onTestFinished(() => restarted.dispose());

    expect(data(await restarted.client.listLabels())).toMatchObject([
      { id: health.id, name: 'Health' },
      { id: work.id, name: 'Work' },
    ]);
    expect(
      fixture.sql.prepare('SELECT goal_id, label_id FROM goal_labels ORDER BY label_id').all(),
    ).toEqual([{ goal_id: 'goal-1', label_id: work.id }]);
    expect(
      fixture.sql.prepare('SELECT task_plan_id, label_id FROM task_labels ORDER BY label_id').all(),
    ).toEqual([{ task_plan_id: 'task-1', label_id: health.id }]);
  });

  it('refreshes the label catalog after a cloud change lands and the directory watch fires', async () => {
    const runtime = await enterGuestRuntime();
    const serverState = installServerState(owner);
    onTestFinished(() => serverState.dispose());
    const offline = await initMobileTaskOffline({ runtime, getIdentityId: () => owner });
    onTestFinished(() => shutdownMobileTaskOffline());
    expect(offline).not.toBeNull();
    const fixture = harness.fixture!;

    const catalogKey = ['server-state', 'label-catalog', owner] as const;
    let reads = 0;
    await serverState.queryClient.fetchQuery({
      queryKey: catalogKey,
      queryFn: async () => {
        reads += 1;
        return data(await offline!.labelClient!.listLabels({ limit: 500 }));
      },
    });
    expect(reads).toBe(1);

    // 云端变更经 PowerSync 落库后，目录表监听推送新帧。
    fixture.sql
      .prepare(
        `INSERT INTO labels (id, identity_id, name, normalized_name, color, created_at, updated_at)
         VALUES (?, ?, 'Cloud', 'cloud', NULL, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      )
      .run('cloud-label', owner);
    harness.watches.get('labels')!.pushFrame();

    await vi.waitFor(() =>
      expect(serverState.queryClient.getQueryState(catalogKey)?.isInvalidated).toBe(true),
    );
    expect(
      await serverState.queryClient.fetchQuery({
        queryKey: catalogKey,
        queryFn: async () => {
          reads += 1;
          return data(await offline!.labelClient!.listLabels({ limit: 500 }));
        },
      }),
    ).toMatchObject([{ id: 'cloud-label', name: 'Cloud' }]);
    expect(reads).toBe(2);
  }, 20_000);

  it('keeps the five core domains alive when label initialization fails', async () => {
    const runtime = await enterGuestRuntime();
    const serverState = installServerState(owner);
    onTestFinished(() => serverState.dispose());
    const labelModule = await import('@memoflow/label/mobile');
    const labelSpy = vi.spyOn(labelModule, 'LabelService', 'get').mockImplementation(() => {
      throw new Error('label init failed');
    });
    onTestFinished(() => labelSpy.mockRestore());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const offline = await initMobileTaskOffline({ runtime, getIdentityId: () => owner });
    onTestFinished(() => shutdownMobileTaskOffline());
    expect(offline).not.toBeNull();
    // Label 域局部降级，但五个核心域全部可用。
    expect(offline!.labelClient).toBeUndefined();
    expect(offline!.taskClient).toBeDefined();
    expect(offline!.goalClient).toBeDefined();
    expect(offline!.scheduleClient).toBeDefined();
    expect(offline!.notificationClient).toBeDefined();
    expect(offline!.routineClient).toBeDefined();
    for (const table of LABEL_WATCH_TABLES) {
      expect(harness.watches.has(table)).toBe(false);
    }
    expect(warn).toHaveBeenCalledWith(
      '[mobile-task-offline] Label offline initialization failed; existing modules remain available',
      expect.any(Error),
    );
    void warn;
  }, 20_000);

  it('clears identity A label catalog cache while preserving identity B cache', async () => {
    const runtime = createTestServerStateRuntime();
    onTestFinished(() => runtime.dispose());
    const keyA = ['server-state', 'label-catalog', 'identity-a'] as const;
    const keyB = ['server-state', 'label-catalog', 'identity-b'] as const;
    await runtime.queryClient.fetchQuery({ queryKey: keyA, queryFn: async () => ['a'] });
    await runtime.queryClient.fetchQuery({ queryKey: keyB, queryFn: async () => ['b'] });

    runtime.dispatcher.clearIdentity('identity-a');

    expect(runtime.queryClient.getQueryState(keyA)).toBeUndefined();
    expect(runtime.queryClient.getQueryData(keyB)).toEqual(['b']);
  });

  it('composes the label client through initMobileTaskOffline with directory watches', async () => {
    const runtime = await enterGuestRuntime();
    const serverState = installServerState(owner);
    onTestFinished(() => serverState.dispose());
    const offline = await initMobileTaskOffline({
      runtime,
      getIdentityId: () => owner,
    });
    onTestFinished(() => shutdownMobileTaskOffline());
    expect(offline).not.toBeNull();
    expect(getMobileTaskOfflineRuntime()).toBe(offline);
    expect(offline!.labelClient).toBeDefined();
    for (const table of LABEL_WATCH_TABLES) {
      const watch = harness.watches.get(table);
      expect(watch).toBeDefined();
      expect(watch!.sql).toBe(labelWatchSql(table));
    }
    expect(labelWatchSql('labels')).toContain('updated_at');
    expect(labelWatchSql('goal_labels')).not.toContain('updated_at');
    expect(labelWatchSql('task_labels')).not.toContain('updated_at');
    expect(other).not.toBe(owner);
  }, 20_000);
});
