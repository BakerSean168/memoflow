import { z } from 'zod';
import { TimeZoneIdSchema, YmdSchema } from '@memoflow/shared-primitives';

export const ROUTINE_NAME_MAX_LENGTH = 100;
export const ROUTINE_DESCRIPTION_MAX_LENGTH = 2000;

const HmSchema = z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/);
const PositiveMsSchema = z.number().finite().positive();
const RoutineNameSchema = z.string().trim().min(1).max(ROUTINE_NAME_MAX_LENGTH);
const RoutineDescriptionSchema = z.string().max(ROUTINE_DESCRIPTION_MAX_LENGTH);

export interface RoutineRecurrenceContract {
  readonly frequency: 'daily' | 'weekly' | 'monthly' | 'yearly';
  readonly byWeekday: readonly number[];
}

/**
 * One weekday-completeness rule shared by every transport schema and by the
 * owner domain constructors. A weekly recurrence without a weekday is not a
 * schedule, so it must be rejected before any write can persist it.
 */
export function routineRecurrenceViolation(recurrence: RoutineRecurrenceContract): string | null {
  return recurrence.frequency === 'weekly' && recurrence.byWeekday.length === 0
    ? 'Weekly recurrence requires at least one byWeekday value'
    : null;
}

function enforceRoutineRecurrence(
  recurrence: RoutineRecurrenceContract,
  context: z.RefinementCtx,
): void {
  const violation = routineRecurrenceViolation(recurrence);
  if (violation != null)
    context.addIssue({ code: 'custom', message: violation, path: ['byWeekday'] });
}

const RoutineRecurrenceShapeSchema = z.object({
  startDate: YmdSchema,
  frequency: z.enum(['daily', 'weekly', 'monthly', 'yearly']),
  interval: z.number().int().positive(),
  byWeekday: z.array(z.number().int().min(0).max(6)),
  count: z.number().int().positive().nullable(),
  until: z.number().finite().nonnegative().nullable(),
});

export const RoutineWallClockTriggerSchema = z.object({
  type: z.literal('WallClock'),
  timingOwner: z.literal('scheduler'),
  localTime: HmSchema,
  timeZone: TimeZoneIdSchema,
  recurrence: RoutineRecurrenceShapeSchema.superRefine(enforceRoutineRecurrence),
});

export const RoutineElapsedTriggerSchema = z.union([
  z.object({
    type: z.literal('Elapsed'),
    timingOwner: z.literal('scheduler'),
    durationMs: PositiveMsSchema,
    anchor: z.enum(['routine-activation', 'last-satisfied']),
  }),
  z.object({
    type: z.literal('Elapsed'),
    timingOwner: z.literal('local-runtime'),
    durationMs: PositiveMsSchema,
    anchor: z.literal('profile-activation'),
  }),
]);

export const RoutineActiveUsageTriggerSchema = z.object({
  type: z.literal('ActiveUsage'),
  timingOwner: z.literal('local-runtime'),
  requiredActiveMs: PositiveMsSchema,
  anchor: z.enum(['profile-activation', 'last-satisfied']),
  naturalBreakCredit: z
    .object({
      idleDurationMs: PositiveMsSchema,
      effect: z.literal('satisfy-and-reset'),
    })
    .nullable(),
  protocolBreakCredit: z
    .object({
      kind: z.enum(['Stand', 'Eye', 'Movement']),
      minimumBreakMs: PositiveMsSchema,
    })
    .nullable(),
});

export const RoutineTriggerSchema = z.union([
  RoutineWallClockTriggerSchema,
  RoutineElapsedTriggerSchema,
  RoutineActiveUsageTriggerSchema,
]);

export const RoutineDefinitionSchema = z.object({
  id: z.string().trim().min(1),
  name: RoutineNameSchema,
  description: RoutineDescriptionSchema.nullable(),
  enabled: z.boolean(),
  trigger: RoutineTriggerSchema.nullable(),
  version: z.number().int().positive(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const RoutineProfileSchema = z.object({
  id: z.string().trim().min(1),
  name: RoutineNameSchema,
  description: RoutineDescriptionSchema.nullable(),
  enabled: z.boolean(),
  active: z.boolean(),
  version: z.number().int().positive(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export const RoutineMembershipSchema = z.object({
  routineId: z.string().trim().min(1),
  profileId: z.string().trim().min(1),
  enabled: z.boolean(),
  version: z.number().int().positive(),
});

export const RoutineSnoozeOccurrenceBindingSchema = z.object({
  occurrenceKey: z.string().trim().min(1),
  dueAt: z.number().finite().nonnegative(),
});

export const RoutineTemporaryOverrideSchema = z.object({
  routineId: z.string().trim().min(1),
  snoozeUntil: z.number().finite().nonnegative().nullable(),
  snoozeOccurrence: RoutineSnoozeOccurrenceBindingSchema.nullable(),
  suppressUntil: z.number().finite().nonnegative().nullable(),
  overrideIntervalMs: PositiveMsSchema.nullable(),
  expiresAt: z.number().finite().nonnegative(),
  reason: z.string().trim().min(1),
  source: z.enum(['user', 'ai', 'runtime']),
});

export const RoutineRuntimeContextSchema = z.object({
  activeProfileIds: z.array(z.string().trim().min(1)),
});

export const RoutinePreferencesSchema = z.object({
  globalEnabled: z.boolean(),
  version: z.number().int().nonnegative(),
});

export const UpdateRoutinePreferencesRequestSchema = z.object({
  globalEnabled: z.boolean(),
  expectedVersion: z.number().int().nonnegative(),
});

export const RoutineConfigurationSnapshotSchema = z.object({
  definitions: z.array(RoutineDefinitionSchema),
  profiles: z.array(RoutineProfileSchema),
  memberships: z.array(RoutineMembershipSchema),
  preferences: RoutinePreferencesSchema,
  runtimeContext: RoutineRuntimeContextSchema,
  capabilities: z.object({
    localRuntime: z.boolean(),
  }),
  overrides: z.array(RoutineTemporaryOverrideSchema),
});

export const RoutineUpcomingQuerySchema = z
  .object({
    start: z.number().finite().nonnegative(),
    end: z.number().finite().nonnegative(),
    limit: z.number().int().positive().max(500).default(200),
    includeElapsed: z.boolean().optional(),
  })
  .refine((value) => value.end >= value.start, {
    message: 'Routine upcoming range end must be greater than or equal to start',
    path: ['end'],
  });

export const RoutineUpcomingOccurrenceSchema = z.object({
  identityId: z.string().trim().min(1),
  routineId: z.string().trim().min(1),
  occurrenceKey: z.string().trim().min(1),
  title: z.string().trim().min(1),
  description: z.string().nullable(),
  occurrenceAt: z.number().finite().nonnegative(),
  intervalMs: z.number().positive().optional(),
  timingStatus: z
    .enum(['scheduled', 'due', 'overdue', 'awaiting-completion', 'local-runtime'])
    .optional(),
  endAt: z.number().finite().nonnegative().nullable(),
  revision: z.number().int().positive(),
  editable: z.literal(false),
});

export const RoutineUpcomingResponseSchema = z.object({
  occurrences: z.array(RoutineUpcomingOccurrenceSchema),
});

export const CreateRoutineRequestSchema = z.object({
  name: RoutineNameSchema,
  description: RoutineDescriptionSchema.nullable().optional(),
  trigger: RoutineTriggerSchema.nullable().optional(),
  profileIds: z.array(z.string().trim().min(1)).default([]),
});

export const UpdateRoutineRequestSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    name: RoutineNameSchema.optional(),
    description: RoutineDescriptionSchema.nullable().optional(),
    enabled: z.boolean().optional(),
    trigger: RoutineTriggerSchema.nullable().optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.description !== undefined ||
      value.enabled !== undefined ||
      value.trigger !== undefined,
    { message: 'At least one Routine field must be updated' },
  );

export const DeleteRoutineRequestSchema = z.object({
  expectedVersion: z.number().int().positive().optional(),
});

export const CreateRoutineProfileRequestSchema = z.object({
  name: RoutineNameSchema,
  description: RoutineDescriptionSchema.nullable().optional(),
  enabled: z.boolean().optional(),
});

export const UpdateRoutineProfileRequestSchema = z
  .object({
    expectedVersion: z.number().int().positive(),
    name: RoutineNameSchema.optional(),
    description: RoutineDescriptionSchema.nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined || value.description !== undefined || value.enabled !== undefined,
    { message: 'At least one Routine profile field must be updated' },
  );

export const DeleteRoutineProfileRequestSchema = z.object({
  expectedVersion: z.number().int().positive().optional(),
});

export const ReplaceRoutineProfilesRequestSchema = z.object({
  expectedVersion: z.number().int().positive(),
  profileIds: z.array(z.string().trim().min(1)),
});

export const SetRoutineMembershipEnabledRequestSchema = z.object({
  expectedVersion: z.number().int().positive(),
  enabled: z.boolean(),
});

export const SetRoutineProfileActiveRequestSchema = z.object({
  active: z.boolean(),
});

export const SetRoutineTemporaryOverrideRequestSchema = z
  .object({
    snoozeUntil: z.number().finite().nonnegative().nullable().optional(),
    snoozeOccurrence: RoutineSnoozeOccurrenceBindingSchema.nullable().optional(),
    suppressUntil: z.number().finite().nonnegative().nullable().optional(),
    overrideIntervalMs: PositiveMsSchema.nullable().optional(),
    expiresAt: z.number().finite().nonnegative(),
    reason: z.string().trim().min(1).max(1000),
    source: z.enum(['user', 'ai', 'runtime']).optional(),
    expectedVersion: z.number().int().positive().optional(),
  })
  .refine(
    (value) =>
      value.snoozeUntil != null || value.suppressUntil != null || value.overrideIntervalMs != null,
    { message: 'Temporary override must define at least one effect' },
  );

export const ClearRoutineTemporaryOverrideRequestSchema = z.object({
  expectedVersion: z.number().int().positive().optional(),
});

export const RoutineMutationReceiptSchema = z.object({
  id: z.string().trim().min(1),
  version: z.number().int().positive().optional(),
});

export type RoutineTriggerDto = z.infer<typeof RoutineTriggerSchema>;
export type RoutineDefinitionDto = z.infer<typeof RoutineDefinitionSchema>;
export type RoutineProfileDto = z.infer<typeof RoutineProfileSchema>;
export type RoutineMembershipDto = z.infer<typeof RoutineMembershipSchema>;
export type RoutineTemporaryOverrideDto = z.infer<typeof RoutineTemporaryOverrideSchema>;
export type RoutineRuntimeContextDto = z.infer<typeof RoutineRuntimeContextSchema>;
export type RoutinePreferencesDto = z.infer<typeof RoutinePreferencesSchema>;
export type UpdateRoutinePreferencesRequest = z.infer<typeof UpdateRoutinePreferencesRequestSchema>;
export type RoutineConfigurationSnapshot = z.infer<typeof RoutineConfigurationSnapshotSchema>;
export type RoutineUpcomingQuery = z.infer<typeof RoutineUpcomingQuerySchema>;
export type RoutineUpcomingOccurrence = z.infer<typeof RoutineUpcomingOccurrenceSchema>;
export type RoutineUpcomingResponse = z.infer<typeof RoutineUpcomingResponseSchema>;
export type CreateRoutineRequest = z.infer<typeof CreateRoutineRequestSchema>;
export type UpdateRoutineRequest = z.infer<typeof UpdateRoutineRequestSchema>;
export type DeleteRoutineRequest = z.infer<typeof DeleteRoutineRequestSchema>;
export type CreateRoutineProfileRequest = z.infer<typeof CreateRoutineProfileRequestSchema>;
export type UpdateRoutineProfileRequest = z.infer<typeof UpdateRoutineProfileRequestSchema>;
export type DeleteRoutineProfileRequest = z.infer<typeof DeleteRoutineProfileRequestSchema>;
export type ReplaceRoutineProfilesRequest = z.infer<typeof ReplaceRoutineProfilesRequestSchema>;
export type SetRoutineMembershipEnabledRequest = z.infer<
  typeof SetRoutineMembershipEnabledRequestSchema
>;
export type SetRoutineProfileActiveRequest = z.infer<typeof SetRoutineProfileActiveRequestSchema>;
export type SetRoutineTemporaryOverrideRequest = z.infer<
  typeof SetRoutineTemporaryOverrideRequestSchema
>;
export type ClearRoutineTemporaryOverrideRequest = z.infer<
  typeof ClearRoutineTemporaryOverrideRequestSchema
>;
export type RoutineMutationReceipt = z.infer<typeof RoutineMutationReceiptSchema>;

const AgentIdempotencyKeySchema = z.string().trim().min(1).max(200);
const AgentRoutineIdSchema = z.uuid();

/** Hosted recurrence keeps the owner contract but bounds values a remote agent may set. */
export const RoutineAgentRecurrenceSchema = RoutineRecurrenceShapeSchema.extend({
  interval: z.number().int().min(1).max(366),
  count: z.number().int().min(1).max(1000).nullable(),
  byWeekday: z.array(z.number().int().min(0).max(6)).max(7),
}).superRefine((value, context) => {
  enforceRoutineRecurrence(value, context);
  if (new Set(value.byWeekday).size !== value.byWeekday.length) {
    context.addIssue({
      code: 'custom',
      message: 'Duplicate recurrence weekdays',
      path: ['byWeekday'],
    });
  }
});

/**
 * A hosted WallClock trigger. `startDate` keeps the original one-shot
 * shorthand; `recurrence` passes a full owner recurrence through unchanged.
 * Exactly one is required so an ambiguous schedule can never be interpreted
 * two ways.
 */
export const RoutineAgentTriggerSchema = z
  .strictObject({
    type: z.literal('WallClock'),
    localTime: HmSchema,
    timeZone: TimeZoneIdSchema,
    startDate: YmdSchema.optional(),
    recurrence: RoutineAgentRecurrenceSchema.optional(),
  })
  .refine((value) => (value.startDate === undefined) !== (value.recurrence === undefined), {
    message: 'Provide exactly one of startDate or recurrence',
    path: ['recurrence'],
  });

export const RoutineAgentCreateSchema = z.strictObject({
  idempotencyKey: AgentIdempotencyKeySchema,
  name: RoutineNameSchema,
  description: RoutineDescriptionSchema.optional(),
  trigger: RoutineAgentTriggerSchema,
});

export const RoutineAgentUpdateSchema = z
  .strictObject({
    idempotencyKey: AgentIdempotencyKeySchema,
    routineId: AgentRoutineIdSchema,
    expectedVersion: z.number().int().positive(),
    name: RoutineNameSchema.optional(),
    description: RoutineDescriptionSchema.nullable().optional(),
    enabled: z.boolean().optional(),
    trigger: RoutineWallClockTriggerSchema.nullable().optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.description !== undefined ||
      value.enabled !== undefined ||
      value.trigger !== undefined,
    { message: 'At least one Routine field must be updated' },
  );

export const RoutineAgentDeleteSchema = z.strictObject({
  idempotencyKey: AgentIdempotencyKeySchema,
  routineId: AgentRoutineIdSchema,
  expectedVersion: z.number().int().positive(),
});

/** A pause is a snooze bounded by the caller-supplied instant. */
export const RoutineAgentPauseSchema = z.strictObject({
  idempotencyKey: AgentIdempotencyKeySchema,
  routineId: AgentRoutineIdSchema,
  until: z.number().int().positive(),
  reason: z.string().trim().min(1).max(1000),
});

export const RoutineAgentOverrideSchema = z
  .strictObject({
    idempotencyKey: AgentIdempotencyKeySchema,
    routineId: AgentRoutineIdSchema,
    snoozeUntil: z.number().int().nonnegative().nullable().optional(),
    suppressUntil: z.number().int().nonnegative().nullable().optional(),
    overrideIntervalMs: z.number().int().min(1000).max(604_800_000).nullable().optional(),
    expiresAt: z.number().int().positive(),
    reason: z.string().trim().min(1).max(1000),
  })
  .refine(
    (value) =>
      value.snoozeUntil != null || value.suppressUntil != null || value.overrideIntervalMs != null,
    { message: 'Temporary override must define at least one effect' },
  );

const RoutineAgentRoutineProjectionSchema = RoutineDefinitionSchema.pick({
  id: true,
  version: true,
  name: true,
})
  .extend({ id: z.uuid() })
  .strict();

export const RoutineAgentPersistedReceiptSchema = z.strictObject({
  receiptId: z.string().regex(/^[a-f0-9]{64}$/),
  result: z.strictObject({
    routine: RoutineAgentRoutineProjectionSchema,
    scheduledFor: z.number().int().positive(),
  }),
});
export const RoutineAgentUpdateReceiptSchema = z.strictObject({
  receiptId: z.string().regex(/^[a-f0-9]{64}$/),
  result: z.strictObject({ routine: RoutineAgentRoutineProjectionSchema }),
});
export const RoutineAgentDeleteReceiptSchema = z.strictObject({
  receiptId: z.string().regex(/^[a-f0-9]{64}$/),
  result: z.strictObject({ routineId: z.uuid() }),
});
export const RoutineAgentOverrideReceiptSchema = z.strictObject({
  receiptId: z.string().regex(/^[a-f0-9]{64}$/),
  result: z.strictObject({
    routineId: z.uuid(),
    override: RoutineTemporaryOverrideSchema.nullable(),
  }),
});
export type RoutineAgentPersistedReceipt = z.infer<typeof RoutineAgentPersistedReceiptSchema>;
export type RoutineAgentUpdateReceipt = z.infer<typeof RoutineAgentUpdateReceiptSchema>;
export type RoutineAgentDeleteReceipt = z.infer<typeof RoutineAgentDeleteReceiptSchema>;
export type RoutineAgentOverrideReceipt = z.infer<typeof RoutineAgentOverrideReceiptSchema>;

export type RoutineProfileId = string & { readonly __brand: 'RoutineProfileId' };
