/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/providerUsageLimits.ts and usageLimitSourceId.ts.
 */
import { z } from 'zod';
import {
  forwardCompatibleArraySchema,
  IsoDateTimeSchema,
  NonNegativeIntSchema,
  TrimmedNonEmptyStringSchema,
} from './base-schemas';
import { ProviderDriverKindSchema, ProviderInstanceIdSchema } from './provider-instance';

export const UsageLimitSourceIdSchema = TrimmedNonEmptyStringSchema;
export type UsageLimitSourceId = z.infer<typeof UsageLimitSourceIdSchema>;

/** Stable per-provider ids let sparse updates merge with full probes. */
export const ServerProviderUsageWindowSchema = z.object({
  id: TrimmedNonEmptyStringSchema,
  kind: z.enum(['session', 'weekly', 'monthly', 'other']),
  label: TrimmedNonEmptyStringSchema,
  modelIds: z.array(TrimmedNonEmptyStringSchema).optional(),
  providerIds: z.array(TrimmedNonEmptyStringSchema).optional(),
  usedPercent: z.number().min(0).max(100),
  resetsAt: IsoDateTimeSchema.optional(),
  windowDurationMins: NonNegativeIntSchema.optional(),
});
export type ServerProviderUsageWindow = z.infer<typeof ServerProviderUsageWindowSchema>;

export const ServerProviderResetCreditOptionSchema = z.object({
  creditId: TrimmedNonEmptyStringSchema,
  label: TrimmedNonEmptyStringSchema,
  description: TrimmedNonEmptyStringSchema,
  availableCount: NonNegativeIntSchema,
  expiresAt: IsoDateTimeSchema.optional(),
});
export type ServerProviderResetCreditOption = z.infer<
  typeof ServerProviderResetCreditOptionSchema
>;

export const ServerProviderResetCreditsSchema = z.object({
  availableCount: NonNegativeIntSchema,
  nextExpiresAt: IsoDateTimeSchema.optional(),
  nextCreditId: TrimmedNonEmptyStringSchema.optional(),
  options: forwardCompatibleArraySchema(ServerProviderResetCreditOptionSchema).optional(),
});
export type ServerProviderResetCredits = z.infer<typeof ServerProviderResetCreditsSchema>;

export const ServerProviderUsageLimitsSchema = z.object({
  checkedAt: IsoDateTimeSchema,
  windows: forwardCompatibleArraySchema(ServerProviderUsageWindowSchema),
  zeroSpendCap: z.boolean().optional(),
  credentialFingerprint: TrimmedNonEmptyStringSchema.optional(),
  resetCredits: ServerProviderResetCreditsSchema.optional(),
  externalUsage: z
    .object({
      label: TrimmedNonEmptyStringSchema,
      url: TrimmedNonEmptyStringSchema,
    })
    .optional(),
  needsUsageAccess: z.literal(true).optional(),
  unavailable: z
    .object({
      reason: z.enum(['unsupported', 'probeFailed']),
      message: TrimmedNonEmptyStringSchema.optional(),
    })
    .optional(),
});
export type ServerProviderUsageLimits = z.infer<typeof ServerProviderUsageLimitsSchema>;

/** Partial updates merge windows by id; omitted windows remain unchanged. */
export const ProviderUsageLimitsUpdateSchema = z.object({
  windows: z.array(ServerProviderUsageWindowSchema),
});
export type ProviderUsageLimitsUpdate = z.infer<typeof ProviderUsageLimitsUpdateSchema>;

export const UsageLimitSourceAccountSchema = z.object({
  id: TrimmedNonEmptyStringSchema,
  driver: ProviderDriverKindSchema,
  email: TrimmedNonEmptyStringSchema.optional(),
  plan: TrimmedNonEmptyStringSchema.optional(),
  workspaceId: TrimmedNonEmptyStringSchema.optional(),
  models: z.array(TrimmedNonEmptyStringSchema).optional(),
  usageLimits: ServerProviderUsageLimitsSchema,
});
export type UsageLimitSourceAccount = z.infer<typeof UsageLimitSourceAccountSchema>;

export const HttpQuotaAccountSchema = z.object({
  id: TrimmedNonEmptyStringSchema,
  label: TrimmedNonEmptyStringSchema,
  providerInstanceId: ProviderInstanceIdSchema.optional(),
  windows: z.array(
    z.object({
      id: TrimmedNonEmptyStringSchema,
      kind: z.enum(['session', 'weekly', 'monthly', 'other']),
      label: TrimmedNonEmptyStringSchema,
      usedPercent: z.number().min(0).max(100),
      resetsAt: IsoDateTimeSchema.optional(),
    }),
  ),
});

export const HttpQuotaResponseSchema = z.object({
  version: z.literal(1),
  accounts: z.array(HttpQuotaAccountSchema),
});

export const UsageLimitSourceSnapshotSchema = z.object({
  id: UsageLimitSourceIdSchema,
  kind: z.enum(['cliproxy', 'http']),
  label: TrimmedNonEmptyStringSchema,
  origin: TrimmedNonEmptyStringSchema.optional(),
  endpoint: TrimmedNonEmptyStringSchema.optional(),
  checkedAt: IsoDateTimeSchema,
  accounts: forwardCompatibleArraySchema(UsageLimitSourceAccountSchema),
  quotaAccounts: forwardCompatibleArraySchema(HttpQuotaAccountSchema).optional(),
  unreadProviders: z.array(TrimmedNonEmptyStringSchema).optional(),
  error: TrimmedNonEmptyStringSchema.optional(),
});
export type UsageLimitSourceSnapshot = z.infer<typeof UsageLimitSourceSnapshotSchema>;

export const UsageLimitSourceSnapshotsSchema = forwardCompatibleArraySchema(
  UsageLimitSourceSnapshotSchema,
);
export type UsageLimitSourceSnapshots = z.infer<typeof UsageLimitSourceSnapshotsSchema>;

export const UsageLimitSourceConsumeResetCreditInputSchema = z.object({
  sourceId: UsageLimitSourceIdSchema,
  accountId: TrimmedNonEmptyStringSchema,
  creditId: TrimmedNonEmptyStringSchema,
});
export type UsageLimitSourceConsumeResetCreditInput = z.infer<
  typeof UsageLimitSourceConsumeResetCreditInputSchema
>;

export const ProviderConsumeResetCreditInputSchema = z.union([
  z.object({
    instanceId: ProviderInstanceIdSchema,
    creditId: TrimmedNonEmptyStringSchema.optional(),
  }),
  UsageLimitSourceConsumeResetCreditInputSchema,
]);
export type ProviderConsumeResetCreditInput = z.infer<
  typeof ProviderConsumeResetCreditInputSchema
>;

export const UsageLimitSourceErrorSchema = z.object({
  _tag: z.literal('UsageLimitSourceError'),
  detail: z.string(),
});
export type UsageLimitSourceError = z.infer<typeof UsageLimitSourceErrorSchema>;

export const ProviderConsumeResetCreditOutcomeSchema = z.enum([
  'reset',
  'nothingToReset',
  'noCredit',
  'alreadyRedeemed',
]);
export type ProviderConsumeResetCreditOutcome = z.infer<
  typeof ProviderConsumeResetCreditOutcomeSchema
>;

export const ProviderConsumeResetCreditResultSchema = z.object({
  outcome: ProviderConsumeResetCreditOutcomeSchema,
  warning: TrimmedNonEmptyStringSchema.optional(),
});
export type ProviderConsumeResetCreditResult = z.infer<
  typeof ProviderConsumeResetCreditResultSchema
>;

export const UsageLimitsReportSchema = z.object({
  createdAt: IsoDateTimeSchema,
  accounts: z.array(
    z.object({
      id: TrimmedNonEmptyStringSchema,
      driver: ProviderDriverKindSchema,
      label: TrimmedNonEmptyStringSchema,
      plan: TrimmedNonEmptyStringSchema.optional(),
      email: TrimmedNonEmptyStringSchema.optional(),
      sourceLabel: TrimmedNonEmptyStringSchema.optional(),
      instanceId: ProviderInstanceIdSchema.optional(),
      resetCreditInput: ProviderConsumeResetCreditInputSchema.optional(),
      displayName: z.string().optional(),
      accentColor: z.string().optional(),
      limits: ServerProviderUsageLimitsSchema,
    }),
  ),
  notices: z.array(z.string()),
});
export type UsageLimitsReport = z.infer<typeof UsageLimitsReportSchema>;
