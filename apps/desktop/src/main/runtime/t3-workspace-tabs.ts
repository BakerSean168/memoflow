import type { T3BusinessCaller } from './t3-business-tools';

type TabKey = { kind: 'goal' | 'task' | 'schedule' | 'note'; id: string };
type Operation = 'workspace_get_active_tab' | 'workspace_list_tabs';

/** The host supplies a window bound to this live caller, never a renderer-supplied window id. */
export function createWorkspaceTabReader(ports: {
  isLive(caller: T3BusinessCaller): boolean;
  authorize(caller: T3BusinessCaller, operation: Operation): Promise<boolean>;
  snapshot(caller: T3BusinessCaller, operation: Operation): Promise<readonly TabKey[]>;
  readOwnedTitle(caller: T3BusinessCaller, key: TabKey): Promise<string | null>;
}) {
  return async (operation: Operation, caller: T3BusinessCaller) => {
    const check = () => {
      if (caller.signal.aborted || !ports.isLive(caller)) throw new Error('FORBIDDEN');
    };
    check();
    if (!(await ports.authorize(caller, operation))) throw new Error('FORBIDDEN');
    check();
    const keys = await ports.snapshot(caller, operation);
    check();
    const tabs = [];
    const seen = new Set<string>();
    for (const { kind, id } of keys.slice(0, operation === 'workspace_get_active_tab' ? 1 : 30)) {
      const key = kind + ':' + id;
      if (seen.has(key)) continue;
      seen.add(key);
      const name = await ports.readOwnedTitle(caller, { kind, id });
      check();
      if (name?.trim())
        tabs.push({ kind, id, name: name.trim().slice(0, 160), source: 'tab' as const });
    }
    return tabs;
  };
}
