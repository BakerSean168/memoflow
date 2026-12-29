import { describe, expect, it } from 'vitest';
import {
  createSettingsSectionRegistry,
  type SettingsSectionDescriptor,
} from './settings-section-registry';
import type { Component } from 'vue';

const anyComponent = {} as Component;

function section(
  id: SettingsSectionDescriptor['id'],
  order: number,
  extra: Partial<SettingsSectionDescriptor> = {},
): SettingsSectionDescriptor {
  return { id, labelKey: `setting.groups.${id}`, order, component: anyComponent, ...extra };
}

const alwaysAvailable = { desktopStartup: true, desktopPerformance: true, desktopUpdate: true };

describe('createSettingsSectionRegistry', () => {
  it('returns available sections sorted by order regardless of registration order', () => {
    const registry = createSettingsSectionRegistry();
    registry.registerAll([
      section('account', 50),
      section('appearance', 20),
      section('shortcuts', 10),
    ]);

    expect(registry.list(alwaysAvailable).map((s) => s.id)).toEqual([
      'shortcuts',
      'appearance',
      'account',
    ]);
  });

  it('breaks order ties by id', () => {
    const registry = createSettingsSectionRegistry();
    registry.registerAll([section('updates', 10), section('data', 10)]);

    expect(registry.list(alwaysAvailable).map((s) => s.id)).toEqual(['data', 'updates']);
  });

  it('filters sections out through their availability predicate', () => {
    const registry = createSettingsSectionRegistry();
    registry.registerAll([
      section('shortcuts', 10),
      section('startup', 90, { isAvailable: (a) => a.desktopStartup }),
      section('updates', 100, { isAvailable: (a) => a.desktopUpdate }),
    ]);

    expect(
      registry
        .list({ desktopStartup: false, desktopPerformance: false, desktopUpdate: false })
        .map((s) => s.id),
    ).toEqual(['shortcuts']);
    expect(
      registry
        .list({ desktopStartup: true, desktopPerformance: false, desktopUpdate: false })
        .map((s) => s.id),
    ).toEqual(['shortcuts', 'startup']);
  });

  it('keeps the desktop component variant with the descriptor', () => {
    const desktop = {} as Component;
    const registry = createSettingsSectionRegistry();
    registry.register(
      section('knowledge', 60, { desktopComponent: desktop, desktopCapability: 'desktopStartup' }),
    );

    expect(registry.resolve('knowledge')?.desktopComponent).toBe(desktop);
    // The capability that unlocks the desktop variant travels with the descriptor,
    // so the Settings hub never has to know which section it renders.
    expect(registry.resolve('knowledge')?.desktopCapability).toBe('desktopStartup');
  });

  it('rejects a duplicate id from a single register call', () => {
    const registry = createSettingsSectionRegistry();
    registry.register(section('data', 70));

    expect(() => registry.register(section('data', 70))).toThrow(
      /Duplicate settings section id: data/,
    );
  });

  it('rejects a duplicate batch atomically without applying any descriptor', () => {
    const registry = createSettingsSectionRegistry();

    expect(() => registry.registerAll([section('account', 30), section('account', 31)])).toThrow(
      /Duplicate settings section id: account/,
    );
    expect(registry.size).toBe(0);
  });

  it('resolves a registered id and reports unknown ids as undefined', () => {
    const registry = createSettingsSectionRegistry();
    const descriptor = section('notifications', 40);
    registry.register(descriptor);

    expect(registry.resolve('notifications')).toBe(descriptor);
    expect(registry.resolve('plugins')).toBeUndefined();
  });
});
