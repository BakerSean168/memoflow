import { assistedToolDescriptors, type GatewayAssistedToolName } from './assisted-tool-descriptors';
import {
  goalPlanToolDescriptors,
  type GatewayGoalPlanToolName,
} from './goal-plan-tool-descriptors';
import { readToolDescriptors, type GatewayReadToolName } from './read-tool-descriptors';
import { writeToolDescriptors, type GatewayWriteToolName } from './write-tool-descriptors';
import { workflowGuideToolDescriptor } from './workflow-guides';

/**
 * Single source of truth for the hosted MCP tool surface. Tool discovery
 * (`tools/list`), direct invocation prechecks (`tools/call`), plan/combination
 * admission and the per-write recheck all read the same catalog so a tool can
 * never be advertised under one rule and executed under another.
 *
 * `requiredScope` is derived from the descriptor the registered handler uses;
 * an `undefined` scope means a metadata-only tool that any authenticated
 * principal may see (workflow guides, plan validation).
 */
const descriptors = {
  ...goalPlanToolDescriptors,
  ...readToolDescriptors,
  ...writeToolDescriptors,
  ...assistedToolDescriptors,
  workflow_guide_get: workflowGuideToolDescriptor,
} as const;

/** Every hosted tool name the gateway knows how to admit or reject. */
export type GatewayToolName = keyof typeof descriptors;

/** Scope a tool requires; `undefined` only for metadata-only tools. */
export type GatewayToolScope = NonNullable<(typeof descriptors)[GatewayToolName]['requiredScope']>;

export function isGatewayTool(name: string): name is GatewayToolName {
  return Object.prototype.hasOwnProperty.call(descriptors, name);
}

/** Every hosted tool name in the catalog. */
export function gatewayToolNames(): GatewayToolName[] {
  return Object.keys(descriptors) as GatewayToolName[];
}

/**
 * Declares how a tool affects the owner. `read`/`metadata` never mutate;
 * `write` mutates one business object; `plan` writes a composed plan and needs
 * `goals:write` plus per-step scopes; `assisted` is retired and never served by
 * the hosted gateway (kept only so the catalog enumerates the full set).
 */
export type GatewayToolEffect = 'read' | 'write' | 'metadata' | 'plan' | 'assisted';

export interface GatewayToolAccess {
  /** Required credential scope, or `undefined` for metadata-only tools. */
  readonly scope: GatewayToolScope | undefined;
  /** Owner-facing effect class used for audit and write rechecks. */
  readonly effect: GatewayToolEffect;
}

const assistedNames = new Set<string>(Object.keys(assistedToolDescriptors));

/** Resolves the access class of a known tool, or `undefined` if unknown. */
export function gatewayToolAccess(name: string): GatewayToolAccess | undefined {
  if (!isGatewayTool(name)) return undefined;
  const scope = descriptors[name].requiredScope;
  if (assistedNames.has(name)) return { scope, effect: 'assisted' };
  if (name === 'workflow_guide_get' || name === 'goal_plan_validate')
    return { scope, effect: 'metadata' };
  if (name === 'goal_plan_apply') return { scope, effect: 'plan' };
  if (name in writeToolDescriptors) return { scope, effect: 'write' };
  return { scope, effect: 'read' };
}

/** True when the tool mutates the owner and therefore needs a write recheck. */
export function isGatewayWriteEffect(effect: GatewayToolEffect): boolean {
  return effect === 'write' || effect === 'plan';
}

/**
 * Scope a hosted step requires inside a composed plan. Knowledge bind is a
 * local owner step and never a separately advertised hosted tool.
 */
export function gatewayToolScope(name: string): GatewayToolScope | 'knowledge:write' | undefined {
  if (name === 'knowledge_note_bind') return 'knowledge:write';
  return isGatewayTool(name) ? descriptors[name].requiredScope : undefined;
}

export type {
  GatewayAssistedToolName,
  GatewayGoalPlanToolName,
  GatewayReadToolName,
  GatewayWriteToolName,
};
