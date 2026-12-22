import { inject, onBeforeUnmount } from 'vue';
import {
  DESKTOP_ACCESS_SNAPSHOT_KEY,
  GOAL_SERVICE_KEY,
  TASK_SERVICE_KEY,
  SCHEDULE_SERVICE_KEY,
  REPOSITORY_SERVICE_KEY,
} from '../../di/keys';
import { useAppShellStore, type BusinessTab } from './useAppShellStore';
import type { useShellRouterSync } from './useShellRouterSync';

type Key = { kind: 'goal' | 'task' | 'schedule' | 'note'; id: string };
type Item = Key & { name: string; source: 'tab' | 'search' };
type Request =
  | { action: 'activeKeys' }
  | { action: 'tabKeys' }
  | { action: 'active' }
  | { action: 'search'; query: string }
  | { action: 'resolve'; keys: Key[] }
  | { action: 'open'; key: Key };

export function tabObject(tab?: BusinessTab | null): Key | null {
  if (tab?.titleSource !== 'object') return null;
  const match = /^\/(goals|tasks)\/([a-zA-Z0-9_-]+)\/?(?:[?#]|$)/.exec(tab.route);
  if (!match || !match[2] || match[1] !== tab.module + 's') return null;
  if (tab.module !== 'goal' && tab.module !== 'task') return null;
  return { kind: tab.module, id: match[2] };
}
function item(
  kind: Key['kind'],
  id: string,
  name: string,
  source: Item['source'] = 'search',
): Item {
  return { kind, id, name: name.trim().slice(0, 160), source };
}
export function useT3References(sync: ReturnType<typeof useShellRouterSync>) {
  const store = useAppShellStore();
  const access = inject(DESKTOP_ACCESS_SNAPSHOT_KEY, null);
  const goals = inject(GOAL_SERVICE_KEY, null);
  const tasks = inject(TASK_SERVICE_KEY, null);
  const schedules = inject(SCHEDULE_SERVICE_KEY, null);
  const notes = inject(REPOSITORY_SERVICE_KEY, null);
  const profile = () =>
    access?.value?.unlockState === 'UNLOCKED' && access.value.profile?.profileId;
  const active = () =>
    store.rightPanelOpen && store.panelSurface === 'business' ? tabObject(store.activeTab) : null;
  async function lookup(request: Request, identity: string): Promise<Key[] | null> {
    const owner = profile();
    const valid = (): boolean =>
      !!owner && owner === profile() && host.memoFlowReferenceLookup === lookup;
    if (!valid() || !identity) return null;
    if (request.action === 'activeKeys') {
      const key = active();
      return key ? [key] : [];
    }
    if (request.action === 'tabKeys')
      return store.tabs
        .map(tabObject)
        .filter((k): k is Key => !!k)
        .slice(0, 30);
    const owned = (row: { identityId: string; deletedAt?: number | null }) =>
      row.identityId === identity && row.deletedAt == null;
    let scan: ReturnType<NonNullable<typeof notes>['scanLocalVault']> | undefined;
    async function resolve({ kind, id }: Key): Promise<Item | null> {
      if (!valid()) return null;
      if (kind === 'note') {
        const result = await (scan ??= notes?.scanLocalVault());
        const matches = result?.ok
          ? result.data.notes.filter((n) => n.knowledgeDocumentId === id)
          : [];
        return matches.length === 1 ? item(kind, id, matches[0]!.title) : null;
      }
      const result = await (kind === 'goal'
        ? goals?.getGoal(id)
        : kind === 'task'
          ? tasks?.getPlan(id)
          : schedules?.getSchedule(id));
      if (!result?.ok || result.data?.id !== id || !owned(result.data)) return null;
      return item(kind, id, 'name' in result.data ? result.data.name : result.data.title, 'tab');
    }
    if (request.action === 'active') {
      const key = active();
      if (!key) return [];
      const ref = await resolve(key);
      const now = active();
      return valid() && now?.kind === key.kind && now.id === key.id && ref ? [ref] : [];
    }
    if (request.action === 'resolve' || request.action === 'open') {
      const refs = await Promise.all(
        (request.action === 'resolve' ? request.keys : [request.key]).map(resolve),
      );
      if (!valid() || refs.some((r) => !r)) return null;
      if (request.action === 'open') {
        const { kind, id } = request.key;
        const routes = {
          goal: '/goals/',
          task: '/tasks/',
          note: '/repository?note=',
          schedule: '/schedule/calendar?entry=',
        };
        await sync.openModule(kind, routes[kind] + encodeURIComponent(id));
        if (valid()) store.showBusinessSurface();
      }
      return valid() ? refs.filter((ref): ref is Item => !!ref) : null;
    }
    const query = request.query.trim();
    const matches = (ref: Item) => ref.name.toLowerCase().includes(query.toLowerCase());
    const keys = store.tabs.map(tabObject).filter((key): key is Key => !!key);
    const opened = await Promise.all(keys.map((k) => resolve(k).catch(() => null)));
    if (!valid()) return null;
    let found = opened.filter((ref): ref is Item => !!ref && matches(ref));
    if (query) {
      const pages = await Promise.allSettled([
        goals
          ?.listGoals({ query, pageSize: 10 })
          .then((r) =>
            r.ok ? r.data.goals.filter(owned).map((g) => item('goal', g.id, g.name)) : [],
          ),
        // The task client pages at most 500 plans; keep paging so search covers plans
        // past the first page instead of silently missing them.
        (async () => {
          const plans: Array<{
            id: string;
            name: string;
            identityId: string;
            deletedAt?: number | null;
          }> = [];
          let total = 0;
          for (let page = 1; page <= 20; page += 1) {
            const r = await tasks?.listPlans({ page, limit: 500 }).catch(() => null);
            if (!r?.ok) break;
            if (page === 1) total = r.data.total;
            plans.push(...r.data.plans);
            if (plans.length >= total || !r.data.plans.length) break;
          }
          return plans
            .filter(owned)
            .map((t) => item('task', t.id, t.name))
            .filter(matches)
            .slice(0, 10);
        })(),
        schedules?.getSchedulesByAccount().then((r) =>
          r.ok
            ? r.data
                .filter(owned)
                .map((s) => item('schedule', s.id, s.title))
                .filter(matches)
                .slice(0, 10)
            : [],
        ),
        notes
          ?.listKnowledgeNotes({ preview: true, stableOnly: true, query, limit: 10 })
          .then((r) =>
            r.ok
              ? r.data.items.flatMap((n) =>
                  n.documentId ? [item('note', n.documentId, n.title)] : [],
                )
              : [],
          ),
      ]);
      if (!valid()) return null;
      for (const page of pages)
        if (page.status === 'fulfilled' && page.value) found = found.concat(page.value);
    }
    const seen = new Set<string>();
    return valid()
      ? found
          .filter((ref) => {
            const key = ref.kind + ':' + ref.id;
            if (seen.has(key) || !ref.name) return false;
            seen.add(key);
            return true;
          })
          .slice(0, 60)
      : null;
  }
  const host = window as Window & { memoFlowReferenceLookup?: typeof lookup };
  host.memoFlowReferenceLookup = lookup;
  onBeforeUnmount(() => {
    if (host.memoFlowReferenceLookup === lookup) delete host.memoFlowReferenceLookup;
  });
}
