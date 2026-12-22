import { describe, it, expect, vi } from 'vitest';
import { createApp, ref } from 'vue';
import { createPinia } from 'pinia';
import {
  DESKTOP_ACCESS_SNAPSHOT_KEY,
  GOAL_SERVICE_KEY,
  REPOSITORY_SERVICE_KEY,
  SCHEDULE_SERVICE_KEY,
  TASK_SERVICE_KEY,
} from '../../di/keys';
import type {
  IGoalService,
  IRepositoryService,
  IScheduleService,
  ITaskService,
} from '../../di/types';
import { useAppShellStore } from './useAppShellStore';
import { tabObject, useT3References } from './useT3References';
const tab = {
  module: 'goal',
  titleSource: 'object',
  route: '/goals/g-1?secret=hidden',
  id: 'window-tab',
  title: 'old',
  lastActiveAt: 1,
} as const;

function mountReferences(services: {
  goals?: Partial<IGoalService>;
  tasks?: Partial<ITaskService>;
  schedules?: Partial<IScheduleService>;
  notes?: Partial<IRepositoryService>;
}) {
  const access = ref({ unlockState: 'UNLOCKED', profile: { profileId: 'p_A' } });
  const openModule = vi.fn();
  const app = createApp({
    setup() {
      useT3References({ openModule } as never);
      return () => null;
    },
  });
  const pinia = createPinia();
  app.use(pinia);
  app.provide(DESKTOP_ACCESS_SNAPSHOT_KEY, access as never);
  if (services.goals) app.provide(GOAL_SERVICE_KEY, services.goals as never);
  if (services.tasks) app.provide(TASK_SERVICE_KEY, services.tasks as never);
  if (services.schedules) app.provide(SCHEDULE_SERVICE_KEY, services.schedules as never);
  if (services.notes) app.provide(REPOSITORY_SERVICE_KEY, services.notes as never);
  const store = useAppShellStore(pinia);
  store.$patch({
    tabs: [tab],
    activeTabId: tab.id,
    rightPanelOpen: true,
    panelSurface: 'business',
  });
  app.mount(document.createElement('div'));
  const lookup = (request: unknown, identity = 'owner') =>
    (
      window as Window & {
        memoFlowReferenceLookup: (r: unknown, identity: string) => Promise<unknown>;
      }
    ).memoFlowReferenceLookup(request, identity);
  return { access, openModule, store, app, lookup };
}

describe('T3 references', () => {
  it('uses the detail identity, never a shell id, a list or an unconfirmed title', () => {
    expect(tabObject(tab)).toEqual({ kind: 'goal', id: 'g-1' });
    expect(tabObject({ ...tab, titleSource: 'module' })).toBeNull();
    expect(tabObject({ ...tab, route: '/goals?goal=g-1' })).toBeNull();
    expect(tabObject({ ...tab, route: '/tasks/g-1' })).toBeNull();
  });
  it('keeps a fixed selection across tab changes and rejects deleted or locked resources', async () => {
    const access = ref({ unlockState: 'UNLOCKED', profile: { profileId: 'p_A' } });
    const getGoal = vi.fn(async (id: string) => ({
      ok: true,
      data: { id, identityId: 'owner', name: '发布', body: 'private' },
    }));
    const openModule = vi.fn();
    const app = createApp({
      setup() {
        useT3References({ openModule } as never);
        return () => null;
      },
    });
    const pinia = createPinia();
    app.use(pinia);
    app.provide(DESKTOP_ACCESS_SNAPSHOT_KEY, access as never);
    app.provide(GOAL_SERVICE_KEY, {
      getGoal,
      listGoals: async () => ({
        ok: true,
        data: {
          goals: [
            { id: 'g-1', identityId: 'owner', name: '发布' },
            { id: 'g-2', identityId: 'owner', name: '发布二' },
            { id: 'g-3', identityId: 'other', name: '发布三' },
          ],
        },
      }),
    } as never);
    const store = useAppShellStore(pinia);
    store.$patch({
      tabs: [tab],
      activeTabId: tab.id,
      rightPanelOpen: true,
      panelSurface: 'business',
    });
    app.mount(document.createElement('div'));
    const lookup = (r: unknown) =>
      (
        window as Window & {
          memoFlowReferenceLookup: (r: unknown, identity: string) => Promise<unknown>;
        }
      ).memoFlowReferenceLookup(r, 'owner');
    const key = { kind: 'goal', id: 'g-1' };
    expect(await lookup({ action: 'tabKeys' })).toEqual([key]);
    expect(await lookup({ action: 'activeKeys' })).toEqual([key]);
    expect(getGoal).not.toHaveBeenCalled();
    const goal = { ...key, name: '发布', source: 'tab' };
    expect(await lookup({ action: 'active' })).toEqual([goal]);
    expect(await lookup({ action: 'search', query: '发布' })).toEqual([
      goal,
      { ...goal, id: 'g-2', name: '发布二', source: 'search' },
    ]);
    store.rightPanelOpen = false;
    expect(await lookup({ action: 'active' })).toEqual([]);
    expect(await lookup({ action: 'resolve', keys: [key] })).toEqual([goal]);
    await lookup({ action: 'open', key });
    expect(openModule).toHaveBeenCalledWith('goal', '/goals/g-1');
    getGoal.mockResolvedValueOnce({ ok: false } as never);
    expect(await lookup({ action: 'resolve', keys: [key] })).toBeNull();
    const pending = lookup({ action: 'resolve', keys: [key] });
    access.value.unlockState = 'LOCKED';
    expect(await pending).toBeNull();
    app.unmount();
  });
  it('searches unopened schedules and notes, dedupes and revalidates removed objects', async () => {
    const getPlan = vi.fn(async (id: string) => ({
      ok: true,
      data: { id, identityId: 'owner', name: '发布任务', deletedAt: id === 't-del' ? 1 : null },
    }));
    const listPlans = vi.fn(async ({ page }: { page?: number } = {}) => ({
      ok: true,
      data:
        page === 1
          ? {
              total: 503,
              plans: Array.from({ length: 500 }, (_, i) => ({
                id: `t-${String(i).padStart(3, '0')}`,
                identityId: 'owner',
                name: `普通任务 ${i}`,
              })).concat([
                { id: 't-del', identityId: 'owner', name: '发布任务已删', deletedAt: 1 },
                { id: 't-other', identityId: 'other', name: '发布任务他人' },
              ]),
            }
          : {
              total: 503,
              plans: [
                { id: 't-501', identityId: 'owner', name: '发布任务后页' },
                { id: 't-502', identityId: 'owner', name: '发布任务末页' },
                { id: 't-999', identityId: 'owner', name: '发布任务第三页' },
              ],
            },
    }));
    const getSchedule = vi.fn(async () => ({ ok: false }) as never);
    const getSchedulesByAccount = vi.fn(async () => ({
      ok: true,
      data: [
        { id: 's-1', identityId: 'owner', title: '发布评审' },
        { id: 's-2', identityId: 'owner', title: '发布复盘' },
        { id: 's-3', identityId: 'owner', title: '其他日程' },
      ],
    }));
    const scanLocalVault = vi.fn(async () => ({
      ok: true,
      data: {
        notes: [
          { knowledgeDocumentId: 'n-1', title: '发布笔记' },
          { knowledgeDocumentId: 'n-x', title: '发布笔记旧' },
        ],
      },
    }));
    const listKnowledgeNotes = vi.fn(async () => ({
      ok: true,
      data: {
        items: [
          { documentId: 'n-1', title: '发布笔记' },
          { documentId: 'n-2', title: '发布笔记二' },
          { documentId: null, title: '发布笔记无ID' },
        ] satisfies Array<{ documentId: string | null; title: string }>,
      },
    }));
    const { lookup, store, app } = mountReferences({
      goals: {
        getGoal: async () => ({ ok: false }),
        listGoals: async () => ({ ok: true, data: { goals: [] } }),
      },
      tasks: { getPlan, listPlans },
      schedules: { getSchedule, getSchedulesByAccount },
      notes: { scanLocalVault, listKnowledgeNotes },
    });
    // No schedule/note tab is opened yet, so these come only from manual search.
    const search = (await lookup({ action: 'search', query: '发布' })) as Array<{
      kind: string;
      id: string;
      name: string;
      source: string;
    }>;
    expect(search).toEqual([
      { kind: 'task', id: 't-501', name: '发布任务后页', source: 'search' },
      { kind: 'task', id: 't-502', name: '发布任务末页', source: 'search' },
      { kind: 'task', id: 't-999', name: '发布任务第三页', source: 'search' },
      { kind: 'schedule', id: 's-1', name: '发布评审', source: 'search' },
      { kind: 'schedule', id: 's-2', name: '发布复盘', source: 'search' },
      { kind: 'note', id: 'n-1', name: '发布笔记', source: 'search' },
      { kind: 'note', id: 'n-2', name: '发布笔记二', source: 'search' },
    ]);
    expect(listPlans).toHaveBeenCalledWith({ page: 1, limit: 500 });
    expect(listPlans).toHaveBeenCalledWith({ page: 2, limit: 500 });
    expect(listKnowledgeNotes).toHaveBeenCalledWith(
      expect.objectContaining({ query: '发布', stableOnly: true }),
    );
    // Re-searching the same query yields the same deduped keys (note n-1 is not doubled).
    expect((await lookup({ action: 'search', query: '发布' })) as unknown[]).toHaveLength(
      search.length,
    );
    // Open a schedule detail tab, then resolve it from the tab identity.
    store.$patch({
      tabs: [
        ...store.tabs,
        {
          module: 'schedule',
          titleSource: 'object',
          route: '/schedule/calendar?entry=s-del',
          id: 'schedule-tab',
          title: '发布日程',
          lastActiveAt: 2,
        },
      ],
    });
    const scheduleKey = { kind: 'schedule', id: 's-del' };
    getSchedule.mockResolvedValueOnce({
      ok: true,
      data: { id: 's-del', identityId: 'owner', title: '发布日程' },
    } as never);
    expect(await lookup({ action: 'resolve', keys: [scheduleKey] })).toEqual([
      { kind: 'schedule', id: 's-del', name: '发布日程', source: 'tab' },
    ]);
    // Deleted schedules and schedules owned by another identity are rejected.
    getSchedule.mockResolvedValueOnce({ ok: false } as never);
    expect(await lookup({ action: 'resolve', keys: [scheduleKey] })).toBeNull();
    getSchedule.mockResolvedValueOnce({
      ok: true,
      data: { id: 's-del', identityId: 'other', title: '别人的日程' },
    } as never);
    expect(await lookup({ action: 'resolve', keys: [scheduleKey] })).toBeNull();
    // Notes resolve by stable document id and fail once the vault scan no longer has them.
    expect(await lookup({ action: 'resolve', keys: [{ kind: 'note', id: 'n-1' }] })).toEqual([
      { kind: 'note', id: 'n-1', name: '发布笔记', source: 'search' },
    ]);
    scanLocalVault.mockResolvedValueOnce({ ok: true, data: { notes: [] } } as never);
    expect(await lookup({ action: 'resolve', keys: [{ kind: 'note', id: 'n-x' }] })).toBeNull();
    app.unmount();
  });
  it('opens note and schedule references through their module routes', async () => {
    const schedule = { id: 's-1', identityId: 'owner', title: '发布评审' };
    const note = { knowledgeDocumentId: 'n-1', title: '发布笔记' };
    const { app, lookup, store, openModule } = mountReferences({
      tasks: {
        getPlan: async () => ({ ok: false }),
        listPlans: async () => ({ ok: true, data: { plans: [], total: 0 } }),
      },
      schedules: {
        getSchedule: async (id: string) => ({
          ok: id === 's-1',
          data: id === 's-1' ? schedule : null,
        }),
        getSchedulesByAccount: async () => ({ ok: true, data: [schedule] }),
      },
      notes: {
        scanLocalVault: async () => ({ ok: true, data: { notes: [note] } }),
        listKnowledgeNotes: async () => ({
          ok: true,
          data: { items: [{ documentId: 'n-1', title: '发布笔记' }] },
        }),
      },
    });
    openModule.mockImplementation(async (module: string) => {
      if (module === 'schedule') {
        store.$patch({
          tabs: [
            ...store.tabs,
            {
              module: 'schedule',
              titleSource: 'object',
              route: '/schedule/calendar?entry=s-1',
              id: 'schedule-tab',
              title: '发布评审',
              lastActiveAt: 2,
            },
          ],
        });
      }
    });
    const scheduleKey = { kind: 'schedule', id: 's-1' };
    expect(await lookup({ action: 'open', key: scheduleKey })).toEqual([
      { ...scheduleKey, name: '发布评审', source: 'tab' },
    ]);
    expect(openModule).toHaveBeenLastCalledWith('schedule', '/schedule/calendar?entry=s-1');
    const noteKey = { kind: 'note', id: 'n-1' };
    expect(await lookup({ action: 'open', key: noteKey })).toEqual([
      { ...noteKey, name: '发布笔记', source: 'search' },
    ]);
    expect(openModule).toHaveBeenLastCalledWith('note', '/repository?note=n-1');
    app.unmount();
  });
});
