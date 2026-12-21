import { describe, it, expect, vi } from 'vitest';
import { createApp, ref } from 'vue';
import { createPinia } from 'pinia';
import { DESKTOP_ACCESS_SNAPSHOT_KEY, GOAL_SERVICE_KEY } from '../../di/keys';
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
});
