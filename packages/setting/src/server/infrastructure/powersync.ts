/** Canonical Setting PowerSync composition helpers. */
import { createSystemTimeZoneSource } from '@memoflow/time';
import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';
import type { IUserPreferenceRepository } from '../preferences';
import { createSettingModule, type SettingModuleInstance } from './setting.module';
import { UserPreferencePowerSyncRepository } from './adapters/powersync/user-preference-powersync.repository';

export interface SettingPowerSyncRepositorySet {
  readonly userPreferenceRepository: IUserPreferenceRepository;
}

export function createSettingPowerSyncRepositories(
  dbConnection: IElectronDatabaseTransaction,
): SettingPowerSyncRepositorySet {
  return { userPreferenceRepository: new UserPreferencePowerSyncRepository(dbConnection) };
}

export function createSettingPowerSyncModule(
  dbConnection: IElectronDatabaseTransaction,
  options?: { keepImplicitDefaults?: boolean },
): SettingModuleInstance {
  const repositories = createSettingPowerSyncRepositories(dbConnection);
  return createSettingModule({
    systemTimeZone: createSystemTimeZoneSource(),
    userPreferenceRepository: repositories.userPreferenceRepository,
    portability: options,
  });
}
