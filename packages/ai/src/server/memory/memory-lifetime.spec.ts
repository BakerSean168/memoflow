import { getEventListeners } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { MEMORY_MAX_TTL_MS } from '@memoflow/ai-contracts';
import {
  checkResult,
  checkTime,
  failure,
  lifetime,
  protect,
  reject,
  Temporary,
  type Lifetime,
} from './memory-lifetime';

/**
 * The pending stores are internal to the memory services, so their listener
 * and value release cannot be observed through the service port. This spec
 * pins the release rules the services rely on.
 */
describe('memory lifetime', () => {
  it('releases the pending value and its listener when the lifetime expires', () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const store = new Temporary<Lifetime>();
      store.put('a', lifetime(1000), controller.signal);
      expect(store.size).toBe(1);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);

      vi.advanceTimersByTime(MEMORY_MAX_TTL_MS);
      expect(store.size).toBe(0);
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
      expect(() => store.get('a')).toThrow('expired');
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases the pending value and its listener when the scope is cancelled', () => {
    const controller = new AbortController();
    const store = new Temporary<Lifetime>();
    store.put('a', lifetime(1000), controller.signal);
    store.put('b', lifetime(1000), controller.signal);
    expect(store.size).toBe(2);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(2);

    controller.abort();
    expect(store.size).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('releases every pending value with its listener on demand', () => {
    const controller = new AbortController();
    const store = new Temporary<Lifetime>();
    store.put('a', lifetime(1000), controller.signal);
    store.put('b', lifetime(1000), controller.signal);

    store.release();
    expect(store.size).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
    expect(() => store.get('a')).toThrow('expired');
  });

  it('keeps the pending values of one store bounded', () => {
    const controller = new AbortController();
    const store = new Temporary<Lifetime>(2);
    store.put('a', lifetime(1000), controller.signal);
    store.put('b', lifetime(1000), controller.signal);
    store.put('c', lifetime(1000), controller.signal);

    expect(store.size).toBe(2);
    expect(() => store.get('a')).toThrow('expired');
    expect(store.get('c')).toBeDefined();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(2);
  });

  it('refuses a value outside its authorization window', () => {
    const value = lifetime(1000);
    expect(() => checkTime(value, 1000)).not.toThrow();
    expect(() => checkTime(value, 999)).toThrow('expired');
    expect(() => checkTime(value, value.expiresAt)).toThrow('expired');
  });

  it('maps every refusal onto the public failure shape', async () => {
    const refused = (() => {
      try {
        reject('unauthorized');
      } catch (error) {
        return error;
      }
      throw new Error('Expected a refusal');
    })();
    expect(failure(refused)).toEqual({ status: 'unauthorized' });
    expect(failure(new Error('boom'))).toEqual({ status: 'failed' });
    expect(checkResult({ status: 'ok', value: 1 })).toEqual({ status: 'ok', value: 1 });
    expect(() => checkResult({ status: 'conflict' })).toThrow('conflict');
    await expect(
      protect(async () => {
        reject('expired');
      }),
    ).resolves.toEqual({ status: 'expired' });
  });
});
