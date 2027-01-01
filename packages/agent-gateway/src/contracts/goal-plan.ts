import { KnowledgeDocumentIdWireSchema } from '@memoflow/repository-contracts';
import {
  GoalKnowledgeNoteCandidateSchema,
  RelationDTOSchema,
  RelationTypeSchema,
  SubjectRefSchema,
} from '@memoflow/relation-contracts';
import { z } from 'zod';
import { KeyResultClientDTOSchema } from '@memoflow/goal-contracts';
import { TaskGoalProgressRuleSchema } from '@memoflow/task-contracts';
import {
  GatewayGoalCreateSchema,
  GatewayGoalUpdateSchema,
  GatewayKeyResultCreateSchema,
  GatewayTaskCreateSchema,
  GatewayGoalReceiptSchema,
  GatewayTaskReceiptSchema,
} from './writes';

const krRef = z.string().regex(/^kr:[a-z0-9][a-z0-9_-]{0,79}$/);
const taskRef = z.string().regex(/^task:[a-z0-9][a-z0-9_-]{0,79}$/);
const keyResult = GatewayKeyResultCreateSchema.shape.keyResult.omit({ expectedVersion: true });
const taskPlan = GatewayTaskCreateSchema.shape.plan
  .omit({ goalBinding: true })
  .superRefine((value, ctx) => {
    if (value.labelIds?.length)
      ctx.addIssue({
        code: 'custom',
        path: ['labelIds'],
        message: 'Task label assignment is not supported by this MCP surface.',
      });
  });

/** A thin composition of owner inputs, independent of an AI runtime or draft revision. */
export const GatewayGoalPlanSchema = z
  .object({
    target: z.discriminatedUnion('mode', [
      z
        .object({
          mode: z.literal('create'),
          goal: GatewayGoalCreateSchema.shape.goal.omit({ initialKeyResults: true }).strict(),
        })
        .strict(),
      z
        .object({
          mode: z.literal('existing'),
          goalId: GatewayGoalUpdateSchema.shape.goalId,
          expectedVersion: z.number().int().positive(),
        })
        .strict(),
    ]),
    keyResults: z
      .array(z.object({ ref: krRef, keyResult }).strict())
      .max(50)
      .default([]),
    existingKeyResults: z
      .array(
        z
          .object({
            ref: krRef,
            keyResultId: KeyResultClientDTOSchema.shape.id,
          })
          .strict(),
      )
      .max(50)
      .default([]),
    relations: z
      .array(
        z
          .object({
            fromRef: z.string(),
            type: RelationTypeSchema,
            to: z.union([
              SubjectRefSchema,
              z
                .object({
                  candidate: GoalKnowledgeNoteCandidateSchema.extend({
                    documentId: KnowledgeDocumentIdWireSchema.optional(),
                  }),
                })
                .strict(),
            ]),
          })
          .strict(),
      )
      .max(50)
      .default([]),
    tasks: z
      .array(
        z
          .object({
            ref: taskRef,
            plan: taskPlan,
            keyResultRef: krRef.optional(),
            progressRule: TaskGoalProgressRuleSchema.nullable().optional(),
          })
          .strict(),
      )
      .max(50)
      .default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const refs = new Set<string>();
    for (const [group, entries] of [
      ['keyResults', value.keyResults],
      ['existingKeyResults', value.existingKeyResults],
      ['tasks', value.tasks],
    ] as const) {
      entries.forEach((item, index) => {
        if (refs.has(item.ref))
          ctx.addIssue({
            code: 'custom',
            path: [group, index, 'ref'],
            message: 'Each item ref must be unique.',
          });
        refs.add(item.ref);
      });
    }
    if (value.target.mode === 'create' && value.existingKeyResults.length)
      ctx.addIssue({
        code: 'custom',
        path: ['existingKeyResults'],
        message: 'Existing Key Results can only belong to an existing Goal target.',
      });
    if (
      value.target.mode === 'existing' &&
      !value.keyResults.length &&
      !value.tasks.length &&
      !value.relations.length
    )
      ctx.addIssue({
        code: 'custom',
        path: ['target'],
        message: 'An existing Goal plan must add a KR or Task.',
      });
    value.relations.forEach((relation, index) => {
      if (relation.fromRef !== 'goal' && !value.tasks.some((task) => task.ref === relation.fromRef))
        ctx.addIssue({
          code: 'custom',
          path: ['relations', index, 'fromRef'],
          message: 'Unknown Goal or Task ref.',
        });
    });
    value.tasks.forEach((task, index) => {
      if (task.keyResultRef && !refs.has(task.keyResultRef))
        ctx.addIssue({
          code: 'custom',
          path: ['tasks', index, 'keyResultRef'],
          message: 'Unknown Key Result ref.',
        });
      if (task.progressRule && !task.keyResultRef)
        ctx.addIssue({
          code: 'custom',
          path: ['tasks', index, 'progressRule'],
          message: 'A progress rule requires a Key Result ref.',
        });
    });
  });

export const GatewayGoalPlanStepToolSchema = z.enum([
  'goal_create',
  'goal_key_result_create',
  'task_plan_create',
  'knowledge_note_bind',
  'relation_create',
]);
export type GatewayGoalPlanStepTool = z.infer<typeof GatewayGoalPlanStepToolSchema>;

/** Credential scopes each composed step is admitted under. */
export const GatewayGoalPlanStepScope = {
  goal_create: 'goals:write',
  goal_key_result_create: 'goals:write',
  task_plan_create: 'tasks:write',
  knowledge_note_bind: 'knowledge:write',
  relation_create: 'relations:write',
} as const satisfies Record<GatewayGoalPlanStepTool, string>;

/**
 * Aggregate plan summary shown to the user in one approval prompt and used by
 * the trusted host to bind an approval to exactly this preview. It names real
 * references, object counts and the create/modify/delete ranges without
 * echoing owner bodies.
 */
export const GatewayGoalPlanSummarySchema = z.object({
  /** Stable digest of the reviewed plan; any content change alters it. */
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  target: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('create') }).strict(),
    z
      .object({
        mode: z.literal('existing'),
        goalId: z.string().max(120),
        expectedVersion: z.number().int().positive(),
      })
      .strict(),
  ]),
  counts: z.object({
    goals: z.number().int().nonnegative(),
    keyResults: z.number().int().nonnegative(),
    existingKeyResults: z.number().int().nonnegative(),
    tasks: z.number().int().nonnegative(),
    relations: z.number().int().nonnegative(),
    noteCandidates: z.number().int().nonnegative(),
  }),
  /** Distinct scopes the whole plan needs; a missing one blocks the first write. */
  requiredScopes: z.array(z.string()),
  effects: z.object({
    creates: z.array(
      z
        .object({
          kind: z.enum(['goal', 'key_result', 'task', 'relation']),
          ref: z.string().max(120),
        })
        .strict(),
    ),
    modifies: z.array(
      z
        .object({
          kind: z.enum(['goal', 'key_result', 'task', 'relation', 'note']),
          ref: z.string().max(120),
          reason: z.enum(['versioned_update', 'identity_marker', 'existing']),
        })
        .strict(),
    ),
    deletes: z.array(z.never()),
  }),
  /**
   * Whether the plan writes a stable identity marker into real Markdown; that
   * is a sensitive Knowledge change evaluated apart from the relation grant.
   */
  writesNoteIdentity: z.boolean(),
  /**
   * Owner objects the preview resolves against a real owner read before the
   * first write: an existing Goal at its expected version, verified existing
   * Key Results and note candidates. Empty means nothing needed resolving.
   */
  objects: z
    .array(
      z
        .object({
          kind: z.enum(['goal', 'key_result', 'note']),
          ref: z.string().max(120),
          id: z.string().max(120).nullable(),
          expectedVersion: z.number().int().positive().optional(),
        })
        .strict(),
    )
    .max(120),
});

export const GatewayGoalPlanApprovalDecisionSchema = z.enum([
  'required',
  'approved',
  'reused',
  'denied',
  'timeout',
  'unavailable',
  'invalidated',
]);
export type GatewayGoalPlanApprovalDecision = z.infer<typeof GatewayGoalPlanApprovalDecisionSchema>;

/** Outcome of the single aggregate approval for one previewed plan. */
export const GatewayGoalPlanApprovalSchema = z.object({
  decision: GatewayGoalPlanApprovalDecisionSchema,
  /** Objects of the plan a confirmation would cover (empty when not required). */
  objects: z.array(z.string()).max(200).optional(),
  /** Scopes the credential lacks; reported so the user knows what is missing. */
  missingScopes: z.array(z.string()).max(10).optional(),
  /** Current owner version of an existing Goal, read before any write. */
  ownerVersion: z.number().int().positive().optional(),
});

export const GatewayGoalPlanApplySchema = z
  .object({
    idempotencyKey: GatewayGoalCreateSchema.shape.idempotencyKey,
    plan: GatewayGoalPlanSchema,
  })
  .strict();

export const GatewayGoalPlanValidationSchema = z.object({
  apply: z
    .object({
      executable: z.boolean(),
      prerequisites: z.array(z.string()),
      missingScopes: z.array(z.string()).optional(),
      summary: GatewayGoalPlanSummarySchema.optional(),
      /** In-flight approval channel: whether the plan needs a user decision. */
      approval: GatewayGoalPlanApprovalSchema.optional(),
    })
    .optional(),
  valid: z.boolean(),
  issues: z.array(z.object({ path: z.string(), message: z.string() })),
  warnings: z.array(z.string()),
});

export const GatewayGoalPlanResultSchema = z.object({
  status: z.enum(['success', 'partial', 'failed', 'skipped']),
  referenceMap: z.record(z.string(), z.string()),
  goalVersion: z.number().int().positive().optional(),
  /** Plan identity the trusted host binds an aggregate approval to. */
  planDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  summary: GatewayGoalPlanSummarySchema.optional(),
  approval: GatewayGoalPlanApprovalSchema.optional(),
  receipts: z.array(
    z.object({
      ref: z.string(),
      tool: z.enum([
        'goal_create',
        'goal_key_result_create',
        'task_plan_create',
        'relation_create',
      ]),
      receipt: z.union([GatewayGoalReceiptSchema, GatewayTaskReceiptSchema, RelationDTOSchema]),
    }),
  ),
  failures: z.array(
    z.object({
      ref: z.string(),
      tool: GatewayGoalPlanStepToolSchema,
      code: z.string(),
      message: z.string().max(240).optional(),
      retryable: z.boolean(),
    }),
  ),
  retryable: z.boolean(),
});

export type GatewayGoalPlan = z.infer<typeof GatewayGoalPlanSchema>;
export type GatewayGoalPlanSummary = z.infer<typeof GatewayGoalPlanSummarySchema>;
export type GatewayGoalPlanApproval = z.infer<typeof GatewayGoalPlanApprovalSchema>;
export type GatewayGoalPlanApply = z.infer<typeof GatewayGoalPlanApplySchema>;
export type GatewayGoalPlanResult = z.infer<typeof GatewayGoalPlanResultSchema>;

export function validateGoalPlan(plan: unknown): z.infer<typeof GatewayGoalPlanValidationSchema> {
  const parsed = GatewayGoalPlanSchema.safeParse(plan);
  if (!parsed.success)
    return {
      valid: false,
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
      warnings: [],
    };
  const warnings: string[] = [];
  if (!parsed.data.keyResults.length && !parsed.data.existingKeyResults.length)
    warnings.push(
      'No Key Results are specified. Usually plan measurable outcomes unless the user requested a simple Goal.',
    );
  if (!parsed.data.tasks.length)
    warnings.push(
      'No Tasks are specified. Usually propose the first actionable steps; ask for a schedule when necessary.',
    );
  return { valid: true, issues: [], warnings };
}
