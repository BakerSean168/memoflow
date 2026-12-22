import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import type { Result } from '@memoflow/transport-contracts/result';
import { expect, it, onTestFinished, vi } from 'vitest';
import { composeRoutine } from './compose-routine';
import { boundIdentity } from './offline-context';
import { createOfflineService } from './offline-service';

const owner = 'IdentityId_550e8400-e29b-41d4-a716-446655440001';

function data<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.data;
}

function setup(watch?: IElectronDatabase['watch']) {
  const fixture = createPowerSyncSqliteFixture();
  onTestFinished(() => fixture.close());
  let identity = owner;
  const sync = vi.fn();
  const invalidate = vi.fn();
  const routine = composeRoutine(
    { ...fixture.db, watch },
    boundIdentity(owner, () => identity),
    sync,
    invalidate,
  );
  onTestFinished(() => routine.dispose());
  const loadHttp = vi.fn(async () => routine.client);
  const client = createOfflineService(loadHttp, () => routine.client);
  return {
    client,
    routine,
    sync,
    invalidate,
    loadHttp,
    sql: fixture.sql,
    setIdentity: (value: string) => {
      identity = value;
    },
  };
}

it('reads the local definition immediately, preserves versions and never retries over HTTP', async () => {
  const { client, sync, invalidate, loadHttp } = setup();
  const { id } = data(await client.createRoutine({ name: 'Walk', profileIds: [] }));
  const snapshot = data(await client.getConfigurationSnapshot());
  expect(snapshot.definitions).toMatchObject([{ id, name: 'Walk' }]);
  const expectedVersion = snapshot.definitions[0]!.version;
  const edited = data(await client.updateRoutine(id, { expectedVersion, name: 'Run' }));
  const conflict = await client.updateRoutine(id, { expectedVersion, name: 'Stale' });
  expect(conflict).toMatchObject({
    ok: false,
    error: { code: 'CONFLICT', message: `Routine '${id}' version conflict` },
  });
  expect(
    data(await client.getConfigurationSnapshot()).definitions.find((item) => item.id === id),
  ).toMatchObject({ name: 'Run', version: edited.version });
  data(await client.deleteRoutine(id, { expectedVersion: edited.version }));
  expect(data(await client.getConfigurationSnapshot()).definitions).toEqual([]);
  expect(sync).toHaveBeenCalledTimes(3);
  expect(invalidate).toHaveBeenCalledTimes(3);
  expect(loadHttp).not.toHaveBeenCalled();
});

it('binds requests to the database owner and rejects switched, empty and disposed sessions', async () => {
  const { client, routine, sql, setIdentity, loadHttp } = setup();
  const input = { identityId: 'other', name: 'Stretch', profileIds: [] };
  data(await client.createRoutine(input));
  expect(sql.prepare('SELECT identity_id FROM routine_definitions').get()).toMatchObject({
    identity_id: owner,
  });
  const denied = { ok: false, error: { code: 'UNAUTHORIZED' } };
  for (const value of ['other', '']) {
    setIdentity(value);
    expect(await client.getConfigurationSnapshot()).toMatchObject(denied);
    expect(await client.createRoutine(input)).toMatchObject(denied);
  }
  setIdentity(owner);
  routine.dispose();
  expect(await client.getConfigurationSnapshot()).toMatchObject(denied);
  expect(loadHttp).not.toHaveBeenCalled();
});

it('selects local service after the first HTTP lookup, even for retained methods', async () => {
  const { routine } = setup();
  const http = vi.fn(routine.client.getConfigurationSnapshot);
  let local = false;
  const read = createOfflineService(
    async () => ({ ...routine.client, getConfigurationSnapshot: http }),
    () => (local ? routine.client : undefined),
  ).getConfigurationSnapshot;
  data(await read());
  local = true;
  data(await read());
  expect(http).toHaveBeenCalledTimes(1);
});

it('invalidates routine-upcoming on definition changes and reconnect, skipping initial frames', async () => {
  const changed = Promise.withResolvers<void>();
  const { routine, invalidate } = setup(async function* (sql) {
    yield {};
    if (sql.includes('FROM routine_definitions ')) {
      await changed.promise;
      yield {};
    }
  });
  expect(invalidate).not.toHaveBeenCalled();
  changed.resolve();
  await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith('routine-upcoming', 'powersync'));
  routine.reconnect();
  expect(invalidate.mock.calls).toEqual([
    ['routine-upcoming', 'powersync'],
    ['routine-upcoming', 'reconnect'],
  ]);
});

it('aborts already registered watches if a later registration fails', () => {
  let signal: AbortSignal | undefined;
  expect(() =>
    setup((_sql, _params, options) => {
      if (signal) throw new Error('watch registration failed');
      signal = options?.signal;
      return (async function* () {
        yield {};
      })();
    }),
  ).toThrow('watch registration failed');
  expect(signal?.aborted).toBe(true);
});
