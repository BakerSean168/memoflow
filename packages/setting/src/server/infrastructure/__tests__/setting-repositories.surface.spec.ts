import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveTimeZonePreference } from '@memoflow/setting-contracts';
import { asInstant, createSystemTimeZoneSource, instantToYmdInTimeZone } from '@memoflow/time';
import type { PrismaClient } from '@memoflow/database';
import {
  createSettingPrismaRepositories,
  createSettingPowerSyncRepositories,
  createSettingPrismaModule,
  createSettingPowerSyncModule,
  createSettingRuntimeContribution,
  type SettingPrismaRepositorySet,
  type SettingPowerSyncRepositorySet,
  type SettingModuleInstance,
  type IUserPreferenceRepository,
} from '../../../../src';

describe('canonical setting repository factories', () => {
  const fakePrisma = {} as unknown as PrismaClient;
  const fakeElectronDb = {
    getOptional: async () => null,
    getAll: async () => [],
    get: async () => {
      throw new Error('not found');
    },
    execute: async () => ({ rowsAffected: 0 }),
  };

  it('Prisma and PowerSync expose only userPreferenceRepository', () => {
    const prisma = createSettingPrismaRepositories(fakePrisma);
    const powersync = createSettingPowerSyncRepositories(fakeElectronDb);
    const typedPrisma: SettingPrismaRepositorySet = prisma;
    const typedPowerSync: SettingPowerSyncRepositorySet = powersync;

    expect(Object.keys(prisma)).toEqual(['userPreferenceRepository']);
    expect(Object.keys(powersync)).toEqual(['userPreferenceRepository']);
    expect(typeof typedPrisma.userPreferenceRepository.compareAndSwap).toBe('function');
    expect(typeof typedPowerSync.userPreferenceRepository.compareAndSwap).toBe('function');
  });

  it('module factories expose canonical API, time and portability seams only', () => {
    for (const instance of [
      createSettingPrismaModule(fakePrisma),
      createSettingPowerSyncModule(fakeElectronDb),
    ]) {
      const typed: SettingModuleInstance = instance;
      expect(typeof typed.api.getPreferenceProfile).toBe('function');
      expect(typeof typed.api.getPreferenceNamespace).toBe('function');
      expect(typeof typed.api.exportSettings).toBe('function');
      expect(typeof typed.api.importSettings).toBe('function');
      expect(typed.api).not.toHaveProperty('getUserSetting');
      expect(typed).not.toHaveProperty('userSettingRepository');
      expect(typed.portableCapability).toMatchObject({ key: 'preferences', schemaVersion: 3 });
      expect(typed.userTimeContextPort).toBeDefined();
    }
  });

  it('runtime contribution stays reversible', () => {
    const runtime = createSettingRuntimeContribution();
    expect(() => runtime.start()).not.toThrow();
    expect(() => runtime.stop()).not.toThrow();
  });

  it('root barrels do not leak concrete adapters or the deleted legacy repository port', async () => {
    const forbidden = [
      'UserSettingPrismaRepository',
      'UserSettingPowerSyncRepository',
      'UserPreferencePrismaRepository',
      'UserPreferencePowerSyncRepository',
      'IUserSettingRepository',
      'createSettingPrismaRepository',
    ];
    for (const file of ['../../../index.ts', '../index.ts']) {
      const source = readFileSync(resolve(__dirname, file), 'utf8');
      for (const name of forbidden) expect(source).not.toMatch(new RegExp(`\\b${name}\\b`));
    }
    const root = await import('../../../../src');
    for (const name of forbidden) expect(Object.keys(root)).not.toContain(name);
  });

  it('type-exports the surviving preference repository port', () => {
    const compileLock = (_repo: IUserPreferenceRepository) => undefined;
    expect(typeof compileLock).toBe('function');
  });

  it('keeps follow-system desktop and renderer dates aligned while API uses UTC', async () => {
    const options = Intl.DateTimeFormat().resolvedOptions();
    const zone = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions');
    try {
      zone.mockReturnValue({ ...options, timeZone: 'Asia/Shanghai' });
      const desktop = createSettingPowerSyncModule(fakeElectronDb);
      const api = createSettingPrismaModule({
        userPreferenceRecord: { findMany: async () => [] },
      } as unknown as PrismaClient);
      const rendererZone = resolveTimeZonePreference(
        'system',
        createSystemTimeZoneSource().currentTimeZoneId,
      );
      const local = await desktop.userTimeContextPort.getUserTimeContext('identity-1');
      const remote = await api.userTimeContextPort.getUserTimeContext('identity-1');
      const instant = asInstant(Date.parse('2026-12-13T16:30:00Z'));
      expect(local.timeZone).toBe(rendererZone);
      expect(instantToYmdInTimeZone(instant, local.timeZone)).toBe('2026-12-14');
      expect(remote.timeZone).toBe('UTC');
      expect(instantToYmdInTimeZone(instant, remote.timeZone)).toBe('2026-12-13');
      zone.mockReturnValue({ ...options, timeZone: 'America/New_York' });
      expect((await desktop.userTimeContextPort.getUserTimeContext('identity-1')).timeZone).toBe(
        'America/New_York',
      );
    } finally {
      zone.mockRestore();
    }
  });

  it('passes a pinned IANA time zone through the server time seam unchanged', async () => {
    const { PreferenceUserTimeContextAdapter } = await import('../../preferences');
    const preferences = {
      getPreferenceProfile: async () => ({
        presentation: { theme: 'auto', language: 'zh-CN' },
        regional: {
          timeZone: 'Asia/Tokyo',
          dateStyle: 'medium',
          timeStyle: '24h',
          weekStartsOn: 0,
        },
      }),
    } as never;
    const context = await new PreferenceUserTimeContextAdapter(preferences, {
      currentTimeZoneId: () => {
        throw new Error('Pinned zone must bypass device lookup');
      },
    }).getUserTimeContext('identity-1');
    expect(context).toEqual({ timeZone: 'Asia/Tokyo', weekStartsOn: 0 });
  });
});
