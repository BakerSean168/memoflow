/**
 * Settings Section extension registry (Issue #1677, PR-6).
 *
 * The Settings hub used to hard-code its section list inside
 * `@memoflow/setting-ui` and reach every business domain through a hand-written
 * mirror port on `SettingUiHost`. This module defines the extension slot that
 * replaces both: each section is a self-describing descriptor contributed by its
 * owning surface and assembled once by the `app-vue` composition root.
 *
 * `SettingsSectionId` is a closed union on purpose. Adding a section is a
 * deliberate, reviewed edit to this contract; a new section id that is not part
 * of the union fails type-checking at the assembly site, so no surface can
 * register a section "by accident" outside the registry.
 *
 * The module is runtime-light: `createSettingsSectionRegistry` keeps an ordered
 * map in memory and imports Vue only for the `Component` type.
 *
 * @module settings-section-registry
 */
import type { Component, InjectionKey } from 'vue';

/**
 * Stable section identifier. Doubles as the `?tab=` deep-link value and the
 * `settings-tab-{id}` E2E selector contract.
 */
export type SettingsSectionId =
  | 'appearance'
  | 'shortcuts'
  | 'notifications'
  | 'account'
  | 'account-devices'
  | 'access-permissions'
  | 'access-apps'
  | 'access-mcp'
  | 'access-tokens'
  | 'access-activity'
  | 'knowledge'
  | 'data'
  | 'plugins'
  | 'startup'
  | 'performance'
  | 'mobile-pairing'
  | 'updates'
  | 'mobile-update';

/** Host capabilities a section may use to decide whether it is available. */
export interface SettingsSectionAvailability {
  /** True when the renderer exposes the desktop startup/window capability. */
  readonly desktopStartup: boolean;
  /** True when the renderer exposes the desktop memory-policy capability. */
  readonly desktopPerformance: boolean;
  /** True when the renderer exposes the desktop update capability. */
  readonly desktopUpdate: boolean;
  /** True when the bundled Android shell exposes the in-app self-update port. */
  readonly mobileUpdate?: boolean;
  /** True when the host exposes the external-agent port. */
  readonly externalAgents?: boolean;
}

/**
 * A single Settings section contributed to the registry.
 *
 * The default `component` is the surface every host can render. An optional
 * `desktopComponent` lets a section escalate to a richer view when a desktop
 * capability is present (the editable Knowledge section vs. the read-only web
 * fallback), keeping the platform decision with the contributing owner instead
 * of the Settings hub.
 */
export interface SettingsSectionDescriptor {
  /** Stable id (closed union; see {@link SettingsSectionId}). */
  readonly id: SettingsSectionId;
  /** i18n key for the navigation label and the breadcrumb. */
  readonly labelKey: string;
  /** Ascending navigation order; ties are broken by `id`. */
  readonly order: number;
  /** Optional navigation group key. */
  readonly group?: string;
  /** Optional i18n key for the navigation group label. */
  readonly groupLabelKey?: string;
  /** Optional icon component rendered next to the navigation item. */
  readonly icon?: Component;
  /** Whether the section uses the wider content layout. */
  readonly wide?: boolean;
  /** Surface rendered for this section by default. */
  readonly component: Component;
  /** Preferred surface when the host exposes the desktop capability. */
  readonly desktopComponent?: Component;
  /**
   * Host capability that must be present for {@link desktopComponent} to be
   * rendered. Without it the default `component` is always used, so the hub
   * never has to know which section it is rendering.
   */
  readonly desktopCapability?: keyof SettingsSectionAvailability;
  /** Whether the section is offered in the current host; omitted means always. */
  isAvailable?(availability: SettingsSectionAvailability): boolean;
}

/** Read-only lookup facade over the registered sections. */
export interface SettingsSectionRegistry {
  /** Register one descriptor; throws on a duplicate or already-taken id. */
  register(descriptor: SettingsSectionDescriptor): void;
  /** Register many descriptors atomically; throws before any is applied. */
  registerAll(descriptors: readonly SettingsSectionDescriptor[]): void;
  /** Available descriptors, sorted by `order` then `id`. */
  list(availability: SettingsSectionAvailability): readonly SettingsSectionDescriptor[];
  /** The descriptor for an id, if registered (ignores availability). */
  resolve(id: SettingsSectionId): SettingsSectionDescriptor | undefined;
  /** Number of registered descriptors. */
  readonly size: number;
}

/**
 * Settings hub navigation seam provided to the active section (#1677).
 *
 * A section that owns sub-pages (for example the Account group) keeps that state
 * inside its own package and asks the hub to move to another registered section
 * through this seam. The hub validates that the target is available before
 * switching, so sections never need to know the hub's section list.
 */
export interface SettingsSectionNavigation {
  navigate(id: SettingsSectionId): void;
}

/** Injection key for the Settings hub navigation seam. */
export const SETTINGS_SECTION_NAVIGATION_KEY: InjectionKey<SettingsSectionNavigation> = Symbol(
  'memoflow.settings.section-navigation',
);

/**
 * Create an empty Settings Section registry.
 *
 * Registration is validated up front: an empty id, a duplicate id in the same
 * batch, or an id already registered throws before any descriptor is applied, so
 * the composition root never observes a partially assembled section list.
 */
export function createSettingsSectionRegistry(): SettingsSectionRegistry {
  const byId = new Map<SettingsSectionId, SettingsSectionDescriptor>();

  function assertRegistrable(
    descriptor: SettingsSectionDescriptor,
    pending: Map<string, unknown>,
  ): void {
    if (!descriptor.id) {
      throw new Error('Settings section descriptor is missing an id.');
    }
    if (byId.has(descriptor.id) || pending.has(descriptor.id)) {
      throw new Error(`Duplicate settings section id: ${descriptor.id}`);
    }
  }

  return {
    register(descriptor) {
      assertRegistrable(descriptor, new Map());
      byId.set(descriptor.id, descriptor);
    },
    registerAll(descriptors) {
      const pending = new Map<string, unknown>();
      for (const descriptor of descriptors) {
        assertRegistrable(descriptor, pending);
        pending.set(descriptor.id, descriptor);
      }
      for (const descriptor of descriptors) {
        byId.set(descriptor.id, descriptor);
      }
    },
    list(availability) {
      return [...byId.values()]
        .filter((descriptor) => !descriptor.isAvailable || descriptor.isAvailable(availability))
        .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    },
    resolve(id) {
      return byId.get(id);
    },
    get size() {
      return byId.size;
    },
  };
}
