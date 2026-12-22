import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import {
  createScheduleEventApi,
  createSchedulePowerSyncRepositories,
  createScheduleUseCases,
  ScheduleEventController,
} from '@memoflow/schedule/mobile';
import { createOfflineScheduleApiClient } from './offline-schedule-client';

export async function composeSchedule(
  db: IElectronDatabase,
  getIdentityId: () => string,
  requestSync: () => void,
) {
  const { createScheduleClientService } = await import('@memoflow/schedule-client');
  const repositories = createSchedulePowerSyncRepositories(db);
  const useCases = createScheduleUseCases(repositories);
  const api = createScheduleEventApi(useCases);
  const controller = new ScheduleEventController(api);
  const apiClient = createOfflineScheduleApiClient(controller, getIdentityId, requestSync);
  return {
    client: createScheduleClientService(apiClient),
    dispose: () => undefined,
  };
}
