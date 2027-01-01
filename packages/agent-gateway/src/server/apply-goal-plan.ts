import { RelationDTOSchema, type SubjectRef } from '@memoflow/relation-contracts';
import { createHash } from 'node:crypto';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import {
  GatewayGoalPlanApplySchema,
  GatewayGoalPlanResultSchema,
  type GatewayGoalPlan,
  type GatewayGoalPlanApply,
  type GatewayGoalPlanApprovalDecision,
  type GatewayGoalPlanResult,
  type GatewayGoalPlanSummary,
} from '../contracts/goal-plan';
import {
  GatewayGoalReceiptSchema,
  GatewayTaskReceiptSchema,
  GatewayKeyResultCreateSchema,
  GatewayTaskCreateSchema,
} from '../contracts/writes';
import { type GatewayWriteAuthority, type GatewayWritePort } from '../ports';
import { GatewayFailureCodeSchema } from '../contracts';
import type { ReadToolCall } from './register-read-tools';
import {
  describeGoalPlan,
  missingGoalPlanPrerequisites,
  missingGoalPlanScopes,
  type GoalPlanApprovalPort,
} from './goal-plan-precheck';
import type { GoalPlanResolvePort } from './goal-plan-resolve';

export {
  describeGoalPlan,
  goalPlanDigest,
  missingGoalPlanPrerequisites,
  missingGoalPlanScopes,
  requiredGoalPlanScopes,
} from './goal-plan-precheck';
export type { GoalPlanApprovalPort, GoalPlanPrecheckOptions } from './goal-plan-precheck';
export type { GoalPlanResolvePort, ResolvedGoalPlanOwner } from './goal-plan-resolve';

class GoalPlanStepError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

type StepTool = GatewayGoalPlanResult['failures'][number]['tool'];
const stepScopes = {
  goal_create: 'goals:write',
  goal_key_result_create: 'goals:write',
  task_plan_create: 'tasks:write',
  knowledge_note_bind: 'knowledge:write',
  relation_create: 'relations:write',
} as const satisfies Record<StepTool, Parameters<ReadToolCall>[1]>;

export interface GoalPlanApplyOptions {
  writes: GatewayWritePort;
  context: ExecutionContext;
  authority: GatewayWriteAuthority;
  call: ReadToolCall;
  signal?: AbortSignal;
  deadlineAt?: number;
  /**
   * Interactive aggregate approval. Absent means the host never prompts
   * (hosted gateway, outside MCP client) and relies on per-step policy only.
   */
  approval?: GoalPlanApprovalPort;
  /** Optional owner read used to resolve real references before any write. */
  resolve?: GoalPlanResolvePort;

  /** Optional explicit deadline; absent derives from context and signal. */
  now?: () => number;
}

function childKey(key: string, tool: StepTool, ref: string): string {
  // Content is deliberately excluded: changing a retry must conflict, not create a second object.
  return (
    'goal-plan:' +
    createHash('sha256')
      .update(JSON.stringify([key, tool, ref]))
      .digest('hex')
  );
}

function publicCode(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : 'INTERNAL_ERROR';
}

/**
 * Re-read the deterministic inputs the preview depends on right before the
 * first side effect: an existing Goal must still exist at its expected version
 * (a changed version is a version conflict, never a silent overwrite); a
 * substituted owner version is refused. A host without a resolver cannot
 * re-read and keeps the per-step owner checks as the authoritative gate.
 */
async function resolvePlanOwner(
  options: GoalPlanApplyOptions,
  plan: GatewayGoalPlan,
  summary: GatewayGoalPlanSummary,
): Promise<{ conflict?: 'CONFLICT'; ownerVersion?: number }> {
  if (!options.resolve) return {};
  try {
    const resolved = await options.resolve.resolve(plan, summary);
    if (resolved.conflict) return { conflict: 'CONFLICT' };
    if (!resolved.ownerVersion) return {};
    if (
      summary.target.mode === 'existing' &&
      resolved.ownerVersion !== summary.target.expectedVersion
    )
      return { conflict: 'CONFLICT', ownerVersion: resolved.ownerVersion };
    return { ownerVersion: resolved.ownerVersion };
  } catch (error) {
    const code = publicCode(error);
    return code === 'NOT_FOUND' || code === 'CONFLICT' ? { conflict: 'CONFLICT' } : {};
  }
}

/**
 * Ask the interactive host for one aggregate decision on this preview, or reuse
 * the host's recorded decision for the identical preview. A port is only
 * consulted when the host bound one; an absent port is not a failure.
 */
async function requestPlanApproval(
  options: GoalPlanApplyOptions,
  summary: GatewayGoalPlanSummary,
  plan: GatewayGoalPlan,
  ownerVersion: number | undefined,
): Promise<GatewayGoalPlanApprovalDecision> {
  if (!options.approval) return 'approved';
  if (
    options.signal?.aborted ||
    (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt)
  )
    return 'timeout';
  try {
    return await options.approval.approve({
      summary,
      missingScopes: missingGoalPlanScopes(plan, options),
      ...(ownerVersion === undefined ? {} : { ownerVersion }),
    });
  } catch {
    return 'unavailable';
  }
}

function approvalFailureCode(
  decision: Exclude<GatewayGoalPlanApprovalDecision, 'approved' | 'reused' | 'required'>,
) {
  switch (decision) {
    case 'denied':
      return 'APPROVAL_DECLINED';
    case 'timeout':
      return 'TIMEOUT';
    case 'unavailable':
      return 'APPROVAL_UNAVAILABLE';
    case 'invalidated':
      return 'CALL_INVALIDATED';
  }
}

/** Only sequences existing owner operations; receipts remain with their authoritative owners. */
export async function applyGoalPlan(
  raw: GatewayGoalPlanApply,
  options: GoalPlanApplyOptions,
): Promise<GatewayGoalPlanResult> {
  const { idempotencyKey, plan } = GatewayGoalPlanApplySchema.parse(raw);
  const { writes, context, authority, call } = options;
  const summary = describeGoalPlan(plan);
  const result: GatewayGoalPlanResult = {
    status: 'success',
    referenceMap: {},
    planDigest: summary.digest,
    summary,
    receipts: [],
    failures: [],
    retryable: false,
  };
  const objects = [
    ...new Set([
      summary.target.mode === 'create' ? 'goal.create' : 'goal.update',
      ...summary.effects.creates.map((item) => `${item.kind}.create`),
      ...summary.effects.modifies.map((item) => `${item.kind}.update`),
    ]),
  ];
  const ordered = <T extends { ref: string }>(items: readonly T[]) =>
    [...items].sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
  const keyResults = ordered(plan.keyResults);
  const tasks = ordered(plan.tasks);
  const refs: Record<string, string> = Object.fromEntries(
    plan.existingKeyResults.map((item) => [item.ref, item.keyResultId]),
  );
  let goalId = plan.target.mode === 'existing' ? plan.target.goalId : '';
  let goalVersion = plan.target.mode === 'existing' ? plan.target.expectedVersion : undefined;

  function fail(ref: string, tool: StepTool, cause: unknown): GatewayGoalPlanResult {
    const code = publicCode(cause);
    const retryable = ['TIMEOUT', 'RATE_LIMITED', 'UNAVAILABLE', 'OPERATION_IN_PROGRESS'].includes(
      code,
    );
    // Never expose arbitrary owner text: it can contain user content or credentials.
    // Preserve only public diagnostic codes, with a strict size bound.
    const rawMessage = cause instanceof Error ? cause.message : '';
    const message = (rawMessage === code ? rawMessage : `${code}: [redacted]`).slice(0, 240);
    result.failures.push({ ref, tool, code, retryable, ...(message ? { message } : {}) });
    result.retryable = retryable;
    result.status = result.receipts.length ? 'partial' : 'failed';
    return GatewayGoalPlanResultSchema.parse(result);
  }

  async function step<T extends object>(tool: StepTool, work: () => Promise<T>): Promise<T> {
    if (
      options.signal?.aborted ||
      (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt)
    )
      throw new GoalPlanStepError('TIMEOUT');
    let nestedFailure: GoalPlanStepError | undefined;
    const response = await call(tool, stepScopes[tool], async () => {
      try {
        return await work();
      } catch (error) {
        if (error instanceof GoalPlanStepError) nestedFailure = error;
        throw error;
      }
    });
    if (nestedFailure) throw nestedFailure;
    if (response.isError || !response.structuredContent) {
      const text = response.content[0]?.text;
      const code = text?.split(':')[0]?.trim();
      const parsed = GatewayFailureCodeSchema.safeParse(code);
      throw new GoalPlanStepError(parsed.success ? parsed.data : (code ?? 'INTERNAL_ERROR'), text);
    }
    return response.structuredContent as T;
  }

  // Validate the whole request and all required grants before the first owner write.
  const prerequisites = missingGoalPlanPrerequisites(plan, { writes, authority });
  if (prerequisites.length) {
    const failure = fail(
      'goal',
      plan.target.mode === 'create' ? 'goal_create' : 'goal_key_result_create',
      { code: 'INSUFFICIENT_SCOPE' },
    );
    failure.summary = summary;
    return failure;
  }

  // Resolve real references against the owner before any write: an existing
  // Goal must still be at the previewed version and a substituted version is
  // refused rather than silently applied.
  const missingScopes = missingGoalPlanScopes(plan, { authority });
  const resolved = await resolvePlanOwner(options, plan, summary);
  if (resolved.conflict) {
    // The target moved or disappeared: stop before the approval prompt and
    // before any write, surfacing the version conflict owners can retry from.
    const failure = fail(
      'goal',
      plan.target.mode === 'create' ? 'goal_create' : 'goal_key_result_create',
      { code: 'CONFLICT' },
    );
    failure.summary = summary;
    failure.approval = {
      decision: 'required',
      objects,
      missingScopes,
      ...(resolved.ownerVersion === undefined ? {} : { ownerVersion: resolved.ownerVersion }),
    };
    return failure;
  }
  // One aggregate confirmation for the whole previewed plan, before the first
  // side effect. An unchanged plan replays its recorded approval without asking
  // again; a deny, timeout, missing channel or invalidated session never starts
  // a write. Hosts without an approval channel rely on per-step policy only.
  const approvalDecision = await requestPlanApproval(options, summary, plan, resolved.ownerVersion);
  result.approval = {
    decision: approvalDecision,
    objects,
    ...(missingScopes.length ? { missingScopes } : {}),
    ...(resolved.ownerVersion === undefined ? {} : { ownerVersion: resolved.ownerVersion }),
  };
  if (
    approvalDecision === 'denied' ||
    approvalDecision === 'timeout' ||
    approvalDecision === 'unavailable' ||
    approvalDecision === 'invalidated'
  ) {
    result.status = 'skipped';
    result.failures.push({
      ref: 'plan',
      tool: plan.target.mode === 'create' ? 'goal_create' : 'goal_key_result_create',
      code: approvalFailureCode(approvalDecision),
      retryable: approvalDecision === 'timeout',
    });
    result.retryable = approvalDecision === 'timeout';
    return GatewayGoalPlanResultSchema.parse(result);
  }

  if (plan.target.mode === 'create') {
    const goal = plan.target.goal;
    try {
      const create = () =>
        writes
          .goalCreate(
            {
              idempotencyKey: childKey(idempotencyKey, 'goal_create', 'goal'),
              goal: { ...goal, initialKeyResults: keyResults.map((item) => item.keyResult) },
            },
            context,
            authority,
          )
          .then((value) => GatewayGoalReceiptSchema.parse(value));
      // Initial KRs are one atomic Goal write, but still honor a KR-specific deny.
      const receipt = await step('goal_create', () =>
        keyResults.length ? step('goal_key_result_create', create) : create(),
      );
      result.receipts.push({ ref: 'goal', tool: 'goal_create', receipt });
      goalId = receipt.result.goalId;
      goalVersion = receipt.result.goalVersion;
      result.referenceMap.goal = goalId;
      result.goalVersion = goalVersion;
      const ids = receipt.result.affectedEntityIds.keyResultIds ?? [];
      if (ids.length !== keyResults.length || new Set(ids).size !== ids.length)
        return fail('goal', 'goal_create', { code: 'RECEIPT_MISMATCH' });
      keyResults.forEach((item, index) => {
        refs[item.ref] = ids[index]!;
        result.referenceMap[item.ref] = ids[index]!;
      });
    } catch (error) {
      return fail('goal', 'goal_create', error);
    }
  } else {
    for (const item of keyResults) {
      try {
        const receipt = await step('goal_key_result_create', () =>
          writes
            .keyResultCreate(
              GatewayKeyResultCreateSchema.parse({
                idempotencyKey: childKey(idempotencyKey, 'goal_key_result_create', item.ref),
                goalId,
                keyResult: { ...item.keyResult, expectedVersion: goalVersion! },
              }),
              context,
              authority,
            )
            .then((value) => GatewayGoalReceiptSchema.parse(value)),
        );
        result.receipts.push({ ref: item.ref, tool: 'goal_key_result_create', receipt });
        result.referenceMap.goal = receipt.result.goalId;
        goalVersion = receipt.result.goalVersion;
        result.goalVersion = goalVersion;
        const ids = receipt.result.affectedEntityIds.keyResultIds ?? [];
        if (receipt.result.goalId !== goalId || ids.length !== 1)
          return fail(item.ref, 'goal_key_result_create', { code: 'RECEIPT_MISMATCH' });
        refs[item.ref] = ids[0]!;
        result.referenceMap[item.ref] = ids[0]!;
      } catch (error) {
        return fail(item.ref, 'goal_key_result_create', error);
      }
    }
  }

  for (const task of tasks) {
    try {
      const keyResultId = task.keyResultRef ? refs[task.keyResultRef] : null;
      if (task.keyResultRef && !keyResultId) throw new GoalPlanStepError('RECEIPT_MISMATCH');
      const receipt = await step('task_plan_create', () =>
        writes
          .taskCreate(
            GatewayTaskCreateSchema.parse({
              idempotencyKey: childKey(idempotencyKey, 'task_plan_create', task.ref),
              plan: {
                ...task.plan,
                goalBinding: {
                  goalId,
                  keyResultId: keyResultId ?? null,
                  progressRule: task.progressRule ?? null,
                },
              },
            }),
            context,
            authority,
          )
          .then((value) => GatewayTaskReceiptSchema.parse(value)),
      );
      result.receipts.push({ ref: task.ref, tool: 'task_plan_create', receipt });
      if (receipt.result.kind !== 'plan') throw new GoalPlanStepError('RECEIPT_MISMATCH');
      result.referenceMap.goal = goalId;
      result.referenceMap[task.ref] = receipt.result.plan.id;
      if (task.keyResultRef) result.referenceMap[task.keyResultRef] = keyResultId!;
    } catch (error) {
      return fail(task.ref, 'task_plan_create', error);
    }
  }
  for (const [index, relation] of plan.relations.entries()) {
    const ref = `relation:${index}`;
    let object: SubjectRef;
    if ('candidate' in relation.to) {
      try {
        object = await step('knowledge_note_bind', async () => {
          if (!writes.knowledgeEnsureIdentity) throw new GoalPlanStepError('UNAVAILABLE');
          return writes.knowledgeEnsureIdentity(relation.to, context, authority);
        });
      } catch (error) {
        return fail(ref, 'knowledge_note_bind', error);
      }
    } else {
      object = relation.to;
    }
    try {
      const subject =
        relation.fromRef === 'goal'
          ? { type: 'goal', id: goalId }
          : { type: 'task', id: result.referenceMap[relation.fromRef] };
      const receipt = await step('relation_create', async () =>
        RelationDTOSchema.parse(
          await writes.relationCreate!(
            { subject, relationType: relation.type, object },
            context,
            authority,
          ),
        ),
      );
      result.receipts.push({ ref, tool: 'relation_create', receipt });
    } catch (error) {
      return fail(ref, 'relation_create', error);
    }
  }
  return GatewayGoalPlanResultSchema.parse(result);
}
