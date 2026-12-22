import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { LeaseCoordinatorPort } from '@memoflow/patterns/lease';
import {
  createScheduleModule,
  type ScheduleModuleInstance,
  type ScheduleRuntimeContributionsInput,
} from './schedule.module';

import { createSchedulePowerSyncRepositories } from './powersync-repositories';

export {
  createSchedulePowerSyncRepositories,
  PowerSyncScheduleRepository,
  type SchedulePowerSyncRepositories,
} from './powersync-repositories';

export function createSchedulePowerSyncModule(
  db: IElectronDatabase,
  leaseCoordinator: LeaseCoordinatorPort,
  runtimeContributions?: ScheduleRuntimeContributionsInput,
): ScheduleModuleInstance {
  const repositories = createSchedulePowerSyncRepositories(db);
  return createScheduleModule({
    scheduleRepository: repositories.scheduleRepository,
    leaseCoordinator,
    runtimeContributions,
  });
}
