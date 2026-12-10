import type { CapabilityId } from '@memoflow/plugin-contracts';
import { BusinessCapabilityCatalog, BusinessCapabilityError } from './business-capability-catalog';
import type { createGoalCapabilityFacade } from './goal-capability-facade';
import type { createTaskCapabilityFacade } from './task-capability-facade';
import type { createKnowledgeCapabilityFacade } from './knowledge-capability-facade';
import type { createContextCapabilityFacade } from './context-capability-facade';
import type { createRelationCapabilityFacade } from './relation-capability-facade';
import type { createNotificationCapabilityFacade } from './notification-capability-facade';

export interface BusinessCapabilityBindings {
  'memoflow.goal.read:selected': ReturnType<typeof createGoalCapabilityFacade>['readSelected'];
  'memoflow.task.propose': ReturnType<typeof createTaskCapabilityFacade>['propose'];
  'memoflow.knowledge.read:selected': ReturnType<
    typeof createKnowledgeCapabilityFacade
  >['readSelected'];
  'memoflow.knowledge.write:report': ReturnType<
    typeof createKnowledgeCapabilityFacade
  >['saveReport'];
  'memoflow.context.read:own': ReturnType<typeof createContextCapabilityFacade>['readOwn'];
  'memoflow.context.write:own': ReturnType<typeof createContextCapabilityFacade>['writeOwn'];
  'memoflow.relation.link:selected': ReturnType<
    typeof createRelationCapabilityFacade
  >['linkSelected'];
  'memoflow.notification.emit:self': ReturnType<
    typeof createNotificationCapabilityFacade
  >['emitSelf'];
}

/** Host-owned session. Never accept identity, grants or generation from a plugin request. */
export interface PluginCapabilitySession {
  readonly pluginId: string;
  readonly declared: ReadonlySet<CapabilityId>;
  /** Creation-time grants; used only when `currentGranted` is absent. */
  readonly granted: ReadonlySet<CapabilityId>;
  /**
   * Re-reads the effective grants at call time. The composition root supplies
   * this so a grants-UI write takes effect without restarting the plugin;
   * tests and minimal hosts may keep the static `granted` snapshot.
   */
  readonly currentGranted?: () => ReadonlySet<CapabilityId>;
  readonly generation: number;
  readonly currentGeneration: () => number;
  readonly enabled: () => boolean;
}

/** Binds only catalogued facade functions; repository and database handles never escape. */
export function createPluginCapabilityProxy(
  catalog: BusinessCapabilityCatalog,
  bindings: Partial<BusinessCapabilityBindings>,
  session: PluginCapabilitySession,
) {
  const declared = new Set(session.declared);
  const granted = new Set(session.granted);
  function guard(id: keyof BusinessCapabilityBindings) {
    if (!session.enabled() || session.currentGeneration() !== session.generation) {
      throw new BusinessCapabilityError('STALE_HANDLE', session.pluginId);
    }
    if (!declared.has(id)) throw new BusinessCapabilityError('NOT_DECLARED', id);
    // Grants are host policy, not session data: a revoke between two calls must
    // reject the second one even though this proxy was built earlier.
    const effective = session.currentGranted ? session.currentGranted() : granted;
    if (!effective.has(id)) throw new BusinessCapabilityError('NOT_AUTHORIZED', id);
    if (!catalog.get(id) || !bindings[id]) throw new BusinessCapabilityError('UNAVAILABLE', id);
  }
  function requireCapability<K extends keyof BusinessCapabilityBindings>(
    id: K,
  ): BusinessCapabilityBindings[K] {
    guard(id);
    // The index preserves the input/output correlation at the public API boundary.
    return (async (...args: Parameters<BusinessCapabilityBindings[K]>) => {
      guard(id);
      const call = bindings[id] as (...input: Parameters<BusinessCapabilityBindings[K]>) => unknown;
      const result = await call(...args);
      guard(id);
      return result;
    }) as BusinessCapabilityBindings[K];
  }
  return Object.freeze({
    require: requireCapability,
    optional<K extends keyof BusinessCapabilityBindings>(
      id: K,
    ): BusinessCapabilityBindings[K] | undefined {
      const effective = session.currentGranted ? session.currentGranted() : granted;
      if (!declared.has(id) || !effective.has(id) || !catalog.get(id) || !bindings[id])
        return undefined;
      return requireCapability(id);
    },
  });
}
