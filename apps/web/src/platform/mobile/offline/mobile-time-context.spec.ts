import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultPreferenceNamespace } from '@memoflow/setting-contracts';
import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import { createTimeContext, createTimeFacade, type UserTimeContextPort } from '@memoflow/time';
import {
  createMobileTimeContextMonitor,
  createMobileUserTimeContextPort,
} from './mobile-time-context';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function preferences() {
  const regional = new Map<
    string,
    ReturnType<typeof createDefaultPreferenceNamespace<'regional'>>
  >();
  const getOptional = vi.fn(async (_sql: string, parameters: unknown[] = []) => {
    const identity = String(parameters[0]);
    const payload = regional.get(identity);
    return payload
      ? {
          id: identity,
          identity_id: identity,
          namespace: 'regional',
          payload: JSON.stringify(payload),
          revision: 1,
          created_at: '2026-12-26T00:00:00Z',
          updated_at: '2026-12-26T00:00:00Z',
        }
      : null;
  });
  return { regional, getOptional, db: { getOptional } as unknown as IElectronDatabaseTransaction };
}

describe('mobile local Product Time', () => {
  it('reads explicit per-identity preferences and applies Sunday and cross-day boundaries', async () => {
    const data = preferences();
    data.regional.set('A', {
      ...createDefaultPreferenceNamespace('regional'),
      timeZone: 'Asia/Tokyo',
      weekStartsOn: 0,
    });
    data.regional.set('B', {
      ...createDefaultPreferenceNamespace('regional'),
      timeZone: 'America/New_York',
      weekStartsOn: 1,
    });
    let identity = 'A';
    const port = createMobileUserTimeContextPort(data.db, () => identity);
    const context = await port.getUserTimeContext('A');
    expect(context).toEqual({ timeZone: 'Asia/Tokyo', weekStartsOn: 0 });
    const time = createTimeFacade({ context });
    const instant = Date.parse('2026-12-26T16:30:00Z');
    expect(time.calendar.toYmd(instant)).toBe('2026-12-27');
    expect(time.calendar.startOfWeek(instant)).toBe(Date.parse('2026-12-26T15:00:00Z'));
    expect(data.getOptional).toHaveBeenCalledWith(expect.stringContaining('identity_id = ?'), [
      'A',
      'regional',
    ]);
    identity = 'B';
    expect(await port.getUserTimeContext('B')).toEqual({
      timeZone: 'America/New_York',
      weekStartsOn: 1,
    });
    const calls = data.getOptional.mock.calls.length;
    await expect(port.getUserTimeContext('A')).rejects.toThrow('No matching identity');
    expect(data.getOptional).toHaveBeenCalledTimes(calls);
  });

  it('uses live system defaults when preferences are absent, and honors system after a preference update', async () => {
    const data = preferences();
    const options = Intl.DateTimeFormat().resolvedOptions();
    const zone = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ ...options, timeZone: 'UTC' });
    const port = createMobileUserTimeContextPort(data.db, () => 'A');
    expect(await port.getUserTimeContext('A')).toEqual({ timeZone: 'UTC', weekStartsOn: 1 });
    zone.mockReturnValue({ ...options, timeZone: 'Asia/Tokyo' });
    expect((await port.getUserTimeContext('A')).timeZone).toBe('Asia/Tokyo');
    data.regional.set('A', {
      ...createDefaultPreferenceNamespace('regional'),
      timeZone: 'UTC',
      weekStartsOn: 0,
    });
    expect(await port.getUserTimeContext('A')).toEqual({ timeZone: 'UTC', weekStartsOn: 0 });
    data.regional.set('A', {
      ...createDefaultPreferenceNamespace('regional'),
      timeZone: 'system',
      weekStartsOn: 0,
    });
    expect(await port.getUserTimeContext('A')).toEqual({ timeZone: 'Asia/Tokyo', weekStartsOn: 0 });
    zone.mockImplementation(() => {
      throw new Error('Device zone unavailable');
    });
    expect(await port.getUserTimeContext('A')).toEqual({ timeZone: 'UTC', weekStartsOn: 0 });
  });

  it('uses preference time math across short and long DST days', async () => {
    const data = preferences();
    data.regional.set('A', {
      ...createDefaultPreferenceNamespace('regional'),
      timeZone: 'America/New_York',
      weekStartsOn: 0,
    });
    const context = await createMobileUserTimeContextPort(data.db, () => 'A').getUserTimeContext(
      'A',
    );
    const time = createTimeFacade({ context });
    for (const [date, hours] of [
      ['2026-03-08T16:00:00Z', 23],
      ['2026-11-01T17:00:00Z', 25],
    ] as const) {
      const instant = Date.parse(date);
      expect(time.calendar.endOfDay(instant) - time.calendar.startOfDay(instant) + 1).toBe(
        hours * 3_600_000,
      );
    }
  });

  it('rejects a preference read that completes after identity ownership changes', async () => {
    let resolve!: (value: null) => void;
    let identity = 'A';
    const db = {
      getOptional: () =>
        new Promise<null>((done) => {
          resolve = done;
        }),
    } as unknown as IElectronDatabaseTransaction;
    const reading = createMobileUserTimeContextPort(db, () => identity).getUserTimeContext('A');
    identity = 'B';
    resolve(null);
    await expect(reading).rejects.toThrow('No matching identity');
  });

  it('does not hide database or malformed preference failures as defaults', async () => {
    const data = preferences();
    const failure = new Error('Local database unavailable');
    data.getOptional.mockRejectedValueOnce(failure);
    const port = createMobileUserTimeContextPort(data.db, () => 'A');
    await expect(port.getUserTimeContext('A')).rejects.toBe(failure);
    data.regional.set('A', {
      ...createDefaultPreferenceNamespace('regional'),
      weekStartsOn: 9 as never,
    });
    await expect(port.getUserTimeContext('A')).rejects.toThrow();
  });
});

describe('mobile time context refresh lifecycle', () => {
  const initial = createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 });
  const changed = createTimeContext({ timeZone: 'Asia/Tokyo', weekStartsOn: 0 });

  it('refreshes only after semantic changes and checks the live device while foreground', async () => {
    vi.useFakeTimers();
    let active = true;
    const read = vi.fn().mockResolvedValue(initial);
    const onChanged = vi.fn(async () => {});
    const monitor = createMobileTimeContextMonitor({
      initialContext: initial,
      port: { getUserTimeContext: read },
      getIdentityId: () => 'A',
      isActive: () => active,
      onChanged,
      onError: vi.fn(),
    });
    await monitor.refresh();
    expect(onChanged).not.toHaveBeenCalled();
    read.mockResolvedValue(changed);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onChanged).toHaveBeenCalledTimes(1);
    await monitor.refresh();
    expect(onChanged).toHaveBeenCalledTimes(1);
    active = false;
    const calls = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(calls);
    active = true;
    read.mockResolvedValue(initial);
    await monitor.refresh();
    expect(onChanged).toHaveBeenCalledTimes(2);
    await monitor.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['dispose', 'identity'] as const)(
    'rejects stale reads on %s and drains pending work',
    async (action) => {
      vi.useFakeTimers();
      let identity = 'A';
      let resolve!: (context: typeof initial) => void;
      const onChanged = vi.fn(async () => {});
      const port: UserTimeContextPort = {
        getUserTimeContext: () =>
          new Promise((done) => {
            resolve = done;
          }),
      };
      const monitor = createMobileTimeContextMonitor({
        initialContext: initial,
        port,
        getIdentityId: () => identity,
        isActive: () => true,
        onChanged,
        onError: vi.fn(),
      });
      const refreshing = monitor.refresh();
      await Promise.resolve();
      let disposed = false;
      const disposing =
        action === 'dispose'
          ? monitor.dispose().then(() => {
              disposed = true;
            })
          : Promise.resolve();
      if (action === 'identity') identity = 'B';
      await Promise.resolve();
      expect(disposed).toBe(false);
      resolve(changed);
      await Promise.all([refreshing, disposing]);
      expect(onChanged).not.toHaveBeenCalled();
      await monitor.dispose();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('reports read failures and retries on the next refresh', async () => {
    const failure = new Error('Preference read failed');
    const read = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(changed);
    const onChanged = vi.fn(async () => {});
    const onError = vi.fn();
    const monitor = createMobileTimeContextMonitor({
      initialContext: initial,
      port: { getUserTimeContext: read },
      getIdentityId: () => 'A',
      isActive: () => true,
      onChanged,
      onError,
    });
    try {
      await monitor.refresh();
      expect(onError).toHaveBeenCalledWith(failure);
      await monitor.refresh();
      expect(onChanged).toHaveBeenCalledTimes(1);
    } finally {
      await monitor.dispose();
    }
  });
});
