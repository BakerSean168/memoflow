import { createHash } from 'node:crypto';
import type {
  GatewayGoalPlan,
  GatewayGoalPlanApprovalDecision,
  GatewayGoalPlanStepTool,
  GatewayGoalPlanSummary,
} from '../contracts/goal-plan';
import { GatewayGoalPlanSummarySchema } from '../contracts/goal-plan';
import type { GatewayWriteAuthority, GatewayWritePort } from '../ports';
import type { ReadToolCall } from './register-read-tools';

/**
 * Canonical, order-independent digest of a reviewed plan. Any content change,
 * including reordering, produces a different digest so an aggregate approval
 * can never be reused for a different preview.
 */
export function goalPlanDigest(plan: GatewayGoalPlan): string {
  const canonical = {
    target: plan.target,
    keyResults: [...plan.keyResults].sort((a, b) => a.ref.localeCompare(b.ref)),
    existingKeyResults: [...plan.existingKeyResults].sort((a, b) => a.ref.localeCompare(b.ref)),
    tasks: [...plan.tasks].sort((a, b) => a.ref.localeCompare(b.ref)),
    relations: plan.relations,
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** Credential scope that authorizes each plan step, shared with apply. */
export const goalPlanStepScopes = {
  goal_create: 'goals:write',
  goal_key_result_create: 'goals:write',
  task_plan_create: 'tasks:write',
  knowledge_note_bind: 'knowledge:write',
  relation_create: 'relations:write',
} as const satisfies Record<GatewayGoalPlanStepTool, Parameters<ReadToolCall>[1]>;

/**
 * Operation base of the shared plan precheck: only the write surface and the
 * credential scopes are inspected, never owner state, so both `goal_plan_apply`
 * and the read-only `goal_plan_validate` can reuse it without side effects.
 */
export interface GoalPlanPrecheckOptions {
  writes: GatewayWritePort;
  authority: Pick<GatewayWriteAuthority, 'scopes'>;
}

/**
 * Deterministic prerequisites a parsed plan still lacks, in the same order the
 * apply step checks them: write surface, every required scope, then the write
 * port each scope can only work through. An absent entry means the utility
 * surface cannot honor that step at all.
 */
export function missingGoalPlanPrerequisites(
  plan: GatewayGoalPlan | undefined,
  options: GoalPlanPrecheckOptions | undefined,
): string[] {
  if (!options) return ['WRITE_PORT_UNAVAILABLE'];
  const { writes, authority } = options;
  const missing: string[] = [];
  const needScope = (scope: string) => {
    if (!authority.scopes.includes(scope) && !missing.includes(scope)) missing.push(scope);
  };
  needScope('goals:write');
  // No parsed plan means nothing beyond the write surface can be checked.
  if (!plan) return missing;
  if (plan.tasks.length) needScope('tasks:write');
  if (plan.relations.length) {
    needScope('relations:write');
    if (!writes.relationCreate) missing.push('RELATION_CREATE_PORT_UNAVAILABLE');
    // A note candidate writes a stable identity marker into real Markdown:
    // that is a Knowledge mutation, not part of the relation grant.
    if (plan.relations.some((relation) => 'candidate' in relation.to)) {
      needScope('knowledge:write');
      if (!writes.knowledgeEnsureIdentity)
        missing.push('KNOWLEDGE_ENSURE_IDENTITY_PORT_UNAVAILABLE');
    }
  }
  return missing;
}

/** Distinct credential scopes a plan actually needs, in first-use order. */
export function requiredGoalPlanScopes(plan: GatewayGoalPlan): string[] {
  const scopes: string[] = [goalPlanStepScopes.goal_create];
  if (plan.tasks.length) scopes.push(goalPlanStepScopes.task_plan_create);
  if (plan.relations.length) {
    scopes.push(goalPlanStepScopes.relation_create);
    if (plan.relations.some((relation) => 'candidate' in relation.to))
      scopes.push(goalPlanStepScopes.knowledge_note_bind);
  }
  return [...new Set(scopes)];
}

/** Required scopes the current credential does not carry. */
export function missingGoalPlanScopes(
  plan: GatewayGoalPlan,
  options: Pick<GoalPlanPrecheckOptions, 'authority'>,
): string[] {
  return requiredGoalPlanScopes(plan).filter((scope) => !options.authority.scopes.includes(scope));
}

/**
 * Deterministic preview of a parsed plan: real references, object counts, the
 * create/modify/delete ranges, required scopes and the two sensitive signals
 * evaluated apart from ordinary creation — writing a stable identity marker
 * into a Vault note, and a versioned update of an existing Goal.
 */
export function describeGoalPlan(plan: GatewayGoalPlan): GatewayGoalPlanSummary {
  const keyResults = [...plan.keyResults].sort((a, b) => a.ref.localeCompare(b.ref));
  const tasks = [...plan.tasks].sort((a, b) => a.ref.localeCompare(b.ref));
  const creates: GatewayGoalPlanSummary['effects']['creates'] = [];
  const modifies: GatewayGoalPlanSummary['effects']['modifies'] = [];
  // Only references and counts are listed: owner bodies, titles and note
  // content stay out of the preview and its approval prompt.
  if (plan.target.mode === 'create') {
    creates.push({ kind: 'goal', ref: 'goal' });
  } else {
    modifies.push({
      kind: 'goal',
      ref: plan.target.goalId,
      reason: 'versioned_update',
    });
  }
  for (const item of keyResults) creates.push({ kind: 'key_result', ref: item.ref });
  for (const task of tasks) creates.push({ kind: 'task', ref: task.ref });
  const objects: GatewayGoalPlanSummary['objects'] = [];
  if (plan.target.mode === 'existing')
    objects.push({
      kind: 'goal',
      ref: plan.target.goalId,
      id: plan.target.goalId,
      expectedVersion: plan.target.expectedVersion,
    });
  for (const item of plan.existingKeyResults)
    objects.push({ kind: 'key_result', ref: item.ref, id: item.keyResultId });
  let noteCandidates = 0;
  plan.relations.forEach((relation, index) => {
    creates.push({ kind: 'relation', ref: `relation:${index}` });
    if ('candidate' in relation.to) {
      objects.push({
        kind: 'note',
        ref: relation.to.candidate.relativePath,
        id: relation.to.candidate.documentId ?? null,
      });
      noteCandidates += 1;
      modifies.push({
        kind: 'note',
        ref: relation.to.candidate.relativePath,
        reason: 'identity_marker',
      });
    }
  });
  return GatewayGoalPlanSummarySchema.parse({
    digest: goalPlanDigest(plan),
    target:
      plan.target.mode === 'create'
        ? { mode: 'create' }
        : {
            mode: 'existing',
            goalId: plan.target.goalId,
            expectedVersion: plan.target.expectedVersion,
          },
    counts: {
      goals: plan.target.mode === 'create' ? 1 : 0,
      keyResults: plan.keyResults.length,
      existingKeyResults: plan.existingKeyResults.length,
      tasks: plan.tasks.length,
      relations: plan.relations.length,
      noteCandidates,
    },
    requiredScopes: requiredGoalPlanScopes(plan),
    effects: { creates, modifies, deletes: [] },
    writesNoteIdentity: noteCandidates > 0,
    objects,
  });
}

export interface GoalPlanApprovalRequest {
  readonly summary: GatewayGoalPlanSummary;
  readonly missingScopes: readonly string[];
  /** Current owner version of the existing Goal this preview targets. */
  readonly ownerVersion?: number;
}

/**
 * Aggregate approval channel supplied by a trusted interactive host. The host
 * binds the answer to the caller identity, plan digest and expiry; the gateway
 * only learns what was decided, never the approval token itself.
 */
export interface GoalPlanApprovalPort {
  approve(input: GoalPlanApprovalRequest): Promise<GatewayGoalPlanApprovalDecision>;
}
