import { expect, it, vi } from 'vitest';
import { createWorkspaceTabReader } from './t3-workspace-tabs';

it('authorizes before enumeration, deduplicates keys and checks the live caller after owner reads', async () => {
  const controller = new AbortController();
  const caller = { threadId: 't', runId: 'r', agentId: 'a', signal: controller.signal };
  const key = { kind: 'goal' as const, id: 'g', route: 'private' };
  const steps: string[] = [];
  const authorize = vi.fn(
    async (_caller: unknown, _operation: string, work: () => Promise<unknown>) => {
      steps.push('authorize');
      return work();
    },
  );
  const snapshot = vi.fn(async () => {
    steps.push('snapshot');
    return [key, key, { ...key, id: 'hidden' }];
  });
  const readOwnedTitle = vi.fn(async (_caller: unknown, ref: { id: string }) =>
    ref.id === 'g' ? '发布' : null,
  );
  const read = createWorkspaceTabReader({
    isLive: () => true,
    authorize,
    snapshot,
    readOwnedTitle,
  });
  expect(await read('workspace_list_tabs', caller)).toEqual([
    { kind: 'goal', id: 'g', name: '发布', source: 'tab' },
  ]);
  expect(steps.slice(0, 2)).toEqual(['authorize', 'snapshot']);
  expect(readOwnedTitle).toHaveBeenCalledTimes(2);
  readOwnedTitle.mockImplementationOnce(async () => {
    controller.abort();
    return 'private';
  });
  await expect(read('workspace_get_active_tab', caller)).rejects.toThrow('FORBIDDEN');
});

it('does not enumerate tabs when authorization is denied', async () => {
  const controller = new AbortController();
  const caller = { threadId: 't', runId: 'r', agentId: 'a', signal: controller.signal };
  const snapshot = vi.fn(async () => []);
  const read = createWorkspaceTabReader({
    isLive: () => true,
    authorize: async () => {
      throw new Error('PERMISSION_DENIED');
    },
    snapshot,
    readOwnedTitle: async () => 'private',
  });
  await expect(read('workspace_list_tabs', caller)).rejects.toThrow('PERMISSION_DENIED');
  expect(snapshot).not.toHaveBeenCalled();
});
