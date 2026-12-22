import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  createInMemoryRoutineRuntimeContextStore,
  createRoutineCoachCommandService,
  createRoutineConfigurationQueryService,
  createRoutinePowerSyncRepositories,
} from '@memoflow/routine/mobile';
import { createOfflineRoutineClient } from './offline-routine-client';

export function composeRoutine(
  db: IElectronDatabase,
  getIdentityId: () => string,
  requestSync: () => void,
  invalidate: (target: 'routine-upcoming', source: 'powersync' | 'reconnect') => void,
) {
  const stores = createRoutinePowerSyncRepositories(db);
  const options = {
    routineProfileStore: stores.routineProfileStore,
    routinePreferencesStore: stores.routinePreferencesStore,
    temporaryOverrideStore: stores.routineTemporaryOverrideStore,
    occurrenceTruthStore: stores.routineOccurrenceTruthStore,
    protocolSessionStore: stores.protocolSessionStore,
    runtimeContextStore: createInMemoryRoutineRuntimeContextStore(),
  };
  const abort = new AbortController();
  const identity = () => (abort.signal.aborted ? '' : getIdentityId());
  const refresh = (source: 'powersync' | 'reconnect') => {
    if (identity()) invalidate('routine-upcoming', source);
  };
  const client = createOfflineRoutineClient(
    createRoutineCoachCommandService(options),
    createRoutineConfigurationQueryService(options),
    identity,
    () => {
      refresh('powersync');
      requestSync();
    },
  );

  async function observe(frames: ReturnType<NonNullable<IElectronDatabase['watch']>>) {
    let first = true;
    try {
      for await (const _frame of frames) {
        if (abort.signal.aborted) break;
        if (!first) refresh('powersync');
        first = false;
      }
    } catch (cause) {
      if (!abort.signal.aborted) console.warn('Routine watch failed', cause);
    }
  }

  try {
    if (db.watch) {
      for (const table of [
        'routine_definitions',
        'routine_preferences',
        'routine_profiles',
        'routine_profile_memberships',
        'routine_temporary_overrides',
        'routine_occurrences',
      ]) {
        void observe(
          db.watch(`SELECT id, updated_at FROM ${table} ORDER BY id`, [], { signal: abort.signal }),
        );
      }
    }
    return { client, reconnect: () => refresh('reconnect'), dispose: () => abort.abort() };
  } catch (cause) {
    abort.abort();
    throw cause;
  }
}
