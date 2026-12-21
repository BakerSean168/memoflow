import { expect, it, vi } from 'vitest';
import { createWorkspaceTabReader } from './t3-workspace-tabs';
it('checks tab disclosure before enumeration, then each owner and the live caller after reads', async () => {
  const controller = new AbortController();
  const caller = { threadId: 't', runId: 'r', agentId: 'a', signal: controller.signal };
  const key = { kind: 'goal' as const, id: 'g', route: 'private' };
  const snapshot = vi.fn(async () => [key, key, { ...key, id: 'hidden' }]);
  const authorize = vi.fn(async () => false);
  const readOwnedTitle = vi.fn(async (_caller: unknown, ref: { id: string }) =>
    ref.id === 'g' ? '发布' : null,
  );
  const read = createWorkspaceTabReader({
    isLive: () => true,
    authorize,
    snapshot,
    readOwnedTitle,
  });
  await expect(read('workspace_list_tabs', caller)).rejects.toThrow('FORBIDDEN');
  expect(snapshot).not.toHaveBeenCalled();
  authorize.mockResolvedValue(true);
  expect(await read('workspace_list_tabs', caller)).toEqual([
    { kind: 'goal', id: 'g', name: '发布', source: 'tab' },
  ]);
  expect(readOwnedTitle).toHaveBeenCalledTimes(2);
  readOwnedTitle.mockImplementationOnce(async () => {
    controller.abort();
    return 'private';
  });
  await expect(read('workspace_get_active_tab', caller)).rejects.toThrow('FORBIDDEN');
});
