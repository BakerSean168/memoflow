import { expect, it, vi } from 'vitest';
import { createOfflineService } from './offline-service';

it('keeps the Web HTTP client lazy and caches it independently', async () => {
  const load = vi.fn(async () => ({ read: async () => 'web' }));
  const service = createOfflineService(load, () => undefined);
  expect(load).not.toHaveBeenCalled();
  expect(await Promise.all([service.read(), service.read()])).toEqual(['web', 'web']);
  expect(load).toHaveBeenCalledTimes(1);
});

it('resolves even captured methods against the current bundled runtime on every call', async () => {
  const load = vi.fn(async () => ({ read: async () => 'web' }));
  let local: { read(): Promise<string> } | undefined = { read: async () => 'first' };
  const { read } = createOfflineService(load, () => local);
  expect(await read()).toBe('first');
  expect(load).not.toHaveBeenCalled();
  local = undefined;
  expect(await read()).toBe('web');
  local = { read: async () => 'second' };
  expect(await read()).toBe('second');
  expect(load).toHaveBeenCalledTimes(1);
});

it('does not retry rejected local operations over HTTP', async () => {
  const load = vi.fn(async () => ({ read: async () => 'web' }));
  const failure = new Error('local failure');
  const service = createOfflineService(load, () => ({
    read: async () => {
      throw failure;
    },
  }));
  await expect(service.read()).rejects.toBe(failure);
  expect(load).not.toHaveBeenCalled();
});
