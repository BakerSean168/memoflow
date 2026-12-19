import { it, expect, vi } from 'vitest';
import type { IResultIpcClient } from '@memoflow/ipc-client';
import { AIChannels, AIStreamChannels } from '@memoflow/desktop-contracts';
import { createT3Client } from './t3';

it('filters foreign updates and unsubscribes even when unmounted during startup', async () => {
  const bridge = { on: vi.fn(), off: vi.fn() };
  let ready!: () => void;
  const invoke = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          ready = () => resolve({ ok: true, data: null });
        }),
    )
    .mockResolvedValue({ ok: true, data: null });
  const client = createT3Client(
    { getBridge: () => bridge, invoke } as unknown as IResultIpcClient,
    'p_A',
  );
  const receive = vi.fn(),
    end = vi.fn();
  const stop = client.shell(receive, end);
  const { streamId } = invoke.mock.calls[0]![1];
  const listener = bridge.on.mock.calls[0]![1];
  listener({ streamId, profileId: 'p_B', data: {} });
  listener({ streamId: 'wrong', profileId: 'p_A', data: {} });
  expect(receive).not.toHaveBeenCalled();
  listener({ streamId, profileId: 'p_A', data: { threads: [] } });
  expect(receive).toHaveBeenCalledOnce();
  stop();
  stop();
  ready();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(bridge.off).toHaveBeenCalledWith(AIStreamChannels.T3_UPDATE, listener);
  expect(invoke).toHaveBeenLastCalledWith(AIChannels.T3_UNSUBSCRIBE, {
    streamId,
    profileId: 'p_A',
  });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(end).not.toHaveBeenCalled();
});
