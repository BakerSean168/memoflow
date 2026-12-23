import { afterEach, expect, it, vi } from 'vitest';
import { OfflineLocalRuntimeUnavailableError, createOfflineService } from './offline-service';
import { initWebRuntime, resetWebRuntimeForTests } from '../runtime';
import { clearServerSelection, writeServerSelection } from '../server-selection';

afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  clearServerSelection();
  resetWebRuntimeForTests();
});

async function enterGuestRuntime() {
  vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
  writeServerSelection({ kind: 'guest', baseUrl: null });
  await initWebRuntime();
}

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

it('rejects a non-callable local member without loading HTTP', () => {
  const load = vi.fn(async () => ({ read: async () => 'web' }));
  const local = { read: async () => 'local' };
  const service = createOfflineService(load, () => local);
  Object.defineProperty(local, 'read', { value: null });
  expect(() => service.read()).toThrow('Offline service member read is not callable');
  expect(load).not.toHaveBeenCalled();
});

it('guest mode never falls back to HTTP when the local service is unavailable', async () => {
  await enterGuestRuntime();
  const load = vi.fn(async () => ({ read: async () => 'web' }));
  const service = createOfflineService(load, () => undefined);
  expect(() => service.read()).toThrow(OfflineLocalRuntimeUnavailableError);
  expect(() => service.read()).toThrow('Guest local runtime unavailable for read');
  await Promise.resolve();
  expect(load).not.toHaveBeenCalled();
});

it('guest mode uses the local client without loading HTTP', async () => {
  await enterGuestRuntime();
  const load = vi.fn(async () => ({ read: async () => 'web' }));
  const service = createOfflineService(load, () => ({ read: async () => 'local' }));
  expect(await service.read()).toBe('local');
  await Promise.resolve();
  expect(load).not.toHaveBeenCalled();
});
