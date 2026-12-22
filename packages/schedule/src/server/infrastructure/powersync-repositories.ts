import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { IScheduleRepository } from '../domain';
import { PowerSyncScheduleRepository } from './adapters/powersync/schedule-powersync.repository';

export interface SchedulePowerSyncRepositories {
  readonly scheduleRepository: IScheduleRepository;
}

export function createSchedulePowerSyncRepositories(
  db: IElectronDatabase,
): SchedulePowerSyncRepositories {
  return {
    scheduleRepository: new PowerSyncScheduleRepository(db),
  };
}

export { PowerSyncScheduleRepository };
