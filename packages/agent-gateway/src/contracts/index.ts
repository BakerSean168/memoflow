import { z } from 'zod';
import {
  TaskReadInstantSchema,
  TaskReadPlanSchema,
  TaskReadOccurrenceSchema,
  TaskPlanReadIdSchema,
  TaskOccurrenceReadIdSchema,
} from '@memoflow/task-contracts';
import { GoalClientDTOSchema, KeyResultClientDTOSchema } from '@memoflow/goal-contracts';

/** External Goal reads deliberately omit review bodies and private cross-owner context. */
export const ExternalGoalSchema = GoalClientDTOSchema.pick({
  id: true,
  name: true,
  summary: true,
  status: true,
  version: true,
  createdAt: true,
  updatedAt: true,
  overallProgress: true,
})
  .extend({
    keyResults: z
      .array(
        KeyResultClientDTOSchema.pick({
          id: true,
          title: true,
          progress: true,
          progressPercentage: true,
          isCompleted: true,
        }),
      )
      .max(100),
  })
  .strict();
export const GoalGetInputSchema = z.strictObject({
  id: GoalClientDTOSchema.shape.id,
});
export const GoalGetOutputSchema = z.strictObject({ goal: ExternalGoalSchema });
export const GoalSearchInputSchema = z.strictObject({
  query: z.string().trim().max(200).default(''),
  limit: z.number().int().min(1).max(100).default(20),
  cursor: z.string().max(2048).optional(),
});
export const GoalSearchOutputSchema = z.strictObject({
  items: z.array(ExternalGoalSchema).max(100),
  hasMore: z.boolean(),
  nextCursor: z.string().max(2048).nullable(),
  truncated: z.literal('response-budget').optional(),
});

// External agent credential management (scope vocabulary, consent/PAT schemas and
// the first-party client port) is owned by `@memoflow/cloud-auth-contracts` so
// client shells never reach this server package for a type. Re-exported here for
// the gateway's own server-side consumers and existing gateway imports.
//
// The names are listed explicitly rather than via `export *`: tsup/esbuild
// lowers a star re-export into a runtime `__reExport(...)` helper that is
// emitted before the namespace import is initialized, so the names never reach
// the published `dist/index.js` static export surface (Rolldown then reports
// MISSING_EXPORT when bundling Desktop). An explicit named re-export keeps the
// public surface static and bundler-safe.
export {
  EXTERNAL_AGENT_READ_SCOPES,
  EXTERNAL_AGENT_WRITE_SCOPES,
  EXTERNAL_AGENT_SCOPES,
  EXTERNAL_AGENT_OAUTH_SCOPES,
  ExternalAgentScopeSchema,
  ScopedPatScopesSchema,
  createExternalAgentScopePolicy,
  CreateScopedPatSchema,
  ScopedPatSummarySchema,
  OAuthConnectionSchema,
  ExternalAgentConsentSchema,
  ScopedPatCreationSchema,
  ScopedPatCreateReceiptSchema,
  ExternalAgentCapabilitiesSchema,
  ExternalAgentFailureRegistry,
  ExternalAgentFailureSchema,
  externalAgentFailure,
} from '@memoflow/cloud-auth-contracts';
export type {
  ExternalAgentScopePolicy,
  CreateScopedPatInput,
  ScopedPatSummary,
  OAuthConnection,
  ExternalAgentConsent,
  ScopedPatCreation,
  ExternalAgentCapabilities,
  ExternalAgentClientPort,
  ExternalAgentResult,
  ExternalAgentFailure,
  ExternalAgentFailureCode,
} from '@memoflow/cloud-auth-contracts';
export const GatewayFailureCodeSchema = z.enum([
  'NOT_FOUND',
  'FORBIDDEN',
  'PERMISSION_DENIED',
  'APPROVAL_DECLINED',
  'APPROVAL_UNAVAILABLE',
  'CALL_INVALIDATED',
  'INVALID_CURSOR',
  'TIMEOUT',
  'REQUEST_TOO_LARGE',
  'RESPONSE_TOO_LARGE',
  'INTERNAL_ERROR',
  'RATE_LIMITED',
  'UNAVAILABLE',
  'INVALID_CREDENTIAL',
  'DISABLED',
  'ORIGIN_DENIED',
  'HOST_DENIED',
  'METHOD_NOT_ALLOWED',
  'INSUFFICIENT_SCOPE',
  'CONFLICT',
  'IDEMPOTENCY_CONFLICT',
  'VALIDATION_ERROR',
  'OPERATION_IN_PROGRESS',
]);
export type GatewayFailureCode = z.infer<typeof GatewayFailureCodeSchema>;

export const ExternalTaskPlanSchema = TaskReadPlanSchema.strict();
export const ExternalTaskOccurrenceSchema = TaskReadOccurrenceSchema.strict();
export const TaskPlanGetInputSchema = z.strictObject({
  id: TaskPlanReadIdSchema,
});
export const TaskPlanGetOutputSchema = z.strictObject({
  plan: ExternalTaskPlanSchema,
});
export const TaskPlanSearchInputSchema = GoalSearchInputSchema;
export const TaskPlanSearchOutputSchema = z.strictObject({
  items: z.array(ExternalTaskPlanSchema).max(100),
  hasMore: z.boolean(),
  nextCursor: z.string().max(2048).nullable(),
  truncated: z.literal('response-budget').optional(),
});
export const TaskOccurrenceGetInputSchema = z.strictObject({
  id: TaskOccurrenceReadIdSchema,
});
export const TaskOccurrenceGetOutputSchema = z.strictObject({
  occurrence: ExternalTaskOccurrenceSchema,
});
export const TaskOccurrenceListInputSchema = z
  .strictObject({
    startDate: TaskReadInstantSchema,
    endDate: TaskReadInstantSchema,
    includeOverdueOpen: z.boolean().default(false),
    limit: z.number().int().min(1).max(100).default(20),
    cursor: z.string().max(2048).optional(),
  })
  .superRefine((input, ctx) => {
    if (input.endDate < input.startDate || input.endDate - input.startDate > 31 * 86400000)
      ctx.addIssue({
        code: 'custom',
        path: ['endDate'],
        message: 'Expected an ordered range of at most 31 days',
      });
  });
export const TaskOccurrenceListOutputSchema = z.strictObject({
  items: z.array(ExternalTaskOccurrenceSchema).max(100),
  hasMore: z.boolean(),
  nextCursor: z.string().max(2048).nullable(),
  truncated: z.literal('response-budget').optional(),
  timeZone: z.string(),
  asOf: TaskReadInstantSchema,
});

export const RelationNodeTypeSchema = z.enum(['goal', 'task', 'knowledge', 'note', 'schedule']);
export type RelationNodeType = z.infer<typeof RelationNodeTypeSchema>;

export const RelationNodeRefSchema = z.strictObject({
  type: RelationNodeTypeSchema,
  id: z.string().min(1),
});
export type RelationNodeRef = z.infer<typeof RelationNodeRefSchema>;

export const ExternalRelationTypeSchema = z.enum([
  'references',
  'related',
  'depends_on',
  'contributes_to',
]);
export type ExternalRelationType = z.infer<typeof ExternalRelationTypeSchema>;

export const ExternalRelationDirectionSchema = z.enum(['outgoing', 'incoming']);
export type ExternalRelationDirection = z.infer<typeof ExternalRelationDirectionSchema>;

export const ExternalRelationNeighborSchema = z.strictObject({
  relationId: z.string().min(1),
  relationType: ExternalRelationTypeSchema,
  direction: ExternalRelationDirectionSchema,
  targetNode: RelationNodeRefSchema,
  createdAt: z.number().finite(),
});
export type ExternalRelationNeighbor = z.infer<typeof ExternalRelationNeighborSchema>;

export const RelationNeighborsInputSchema = z.strictObject({
  node: RelationNodeRefSchema,
  relationType: ExternalRelationTypeSchema.optional(),
  targetType: RelationNodeTypeSchema.optional(),
  direction: z.enum(['outgoing', 'incoming', 'both']).default('both'),
  limit: z.number().int().min(1).max(100).default(20),
  cursor: z.string().max(2048).optional(),
});
export type RelationNeighborsInput = z.infer<typeof RelationNeighborsInputSchema>;

export const RelationNeighborsOutputSchema = z.strictObject({
  items: z.array(ExternalRelationNeighborSchema).max(100),
  hasMore: z.boolean(),
  nextCursor: z.string().max(2048).nullable(),
  truncated: z.literal('response-budget').optional(),
});
export type RelationNeighborsOutput = z.infer<typeof RelationNeighborsOutputSchema>;

export const ExternalLabelColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Label color must be a 6-digit RGB hex value.');

export const ExternalLabelSchema = z
  .object({
    id: z.string().min(1),
    name: z.string(),
    color: ExternalLabelColorSchema.nullable(),
    createdAt: z.number().finite(),
    updatedAt: z.number().finite(),
  })
  .strict();
export type ExternalLabel = z.infer<typeof ExternalLabelSchema>;

export const LabelListInputSchema = z.strictObject({
  search: z.string().max(50).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type LabelListInput = z.infer<typeof LabelListInputSchema>;

export const LabelListOutputSchema = z.strictObject({
  items: z.array(ExternalLabelSchema).max(100),
});
export type LabelListOutput = z.infer<typeof LabelListOutputSchema>;

export const LabelResolveNamesInputSchema = z.strictObject({
  names: z.array(z.string().min(1).max(50)).max(50).default([]),
});
export type LabelResolveNamesInput = z.infer<typeof LabelResolveNamesInputSchema>;

export const LabelResolveNamesOutputSchema = z.strictObject({
  items: z.array(ExternalLabelSchema).max(50),
});
export type LabelResolveNamesOutput = z.infer<typeof LabelResolveNamesOutputSchema>;

export * from './writes';
export * from './goal-plan';
export * from './routine-reads';
export * from './notification-reads';
export * from './schedule-reads';
export * from './schedule-writes';

export * from './assisted';

export * from './notifications';
export * from './ai';
