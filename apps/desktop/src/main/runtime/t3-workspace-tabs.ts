import { z } from 'zod';
import { GatewayReadError } from '@memoflow/agent-gateway';
import type { T3BusinessCaller } from './t3-business-tools';

export const tabKey = z.strictObject({
  kind: z.enum(['goal', 'task']),
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
});
type TabKey = z.infer<typeof tabKey>;
export const tabOperations = ['workspace_get_active_tab', 'workspace_list_tabs'] as const;
type Operation = (typeof tabOperations)[number];
type TabEntry = { kind: 'goal' | 'task'; id: string; name: string; source: 'tab' };
export interface WorkspaceWindow {
  isLive(threadId: string): boolean;
  snapshot(operation: Operation): Promise<readonly TabKey[]>;
}
export const workspaceWindows = new WeakMap<object, WorkspaceWindow>();

/** Called inside the authorized operation. The host supplies a window bound to this live caller, never a renderer-supplied window id. */
export function createWorkspaceTabReader(ports: {
  isLive(caller: T3BusinessCaller): boolean;
  /** Authorization gate awaited before any tab is enumerated, so a caller cannot read tabs without consent. */
  authorize(
    caller: T3BusinessCaller,
    operation: Operation,
    work: () => Promise<TabEntry[]>,
  ): Promise<TabEntry[]>;
  snapshot(caller: T3BusinessCaller, operation: Operation): Promise<readonly TabKey[]>;
  readOwnedTitle(caller: T3BusinessCaller, key: TabKey): Promise<string | null>;
}) {
  return async (operation: Operation, caller: T3BusinessCaller) => {
    const check = () => {
      if (caller.signal.aborted || !ports.isLive(caller)) throw new GatewayReadError('FORBIDDEN');
    };
    check();
    return ports.authorize(caller, operation, async () => {
      const keys = await ports.snapshot(caller, operation);
      check();
      const tabs: TabEntry[] = [];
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
    });
  };
}
