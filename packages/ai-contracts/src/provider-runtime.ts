/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/providerRuntime.ts.
 */
import { z } from 'zod';
import {
  NonNegativeIntSchema,
  PositiveIntSchema,
  TrimmedNonEmptyStringSchema,
} from './base-schemas';

export const RuntimeTurnStateSchema = z.enum(['completed', 'failed', 'interrupted', 'cancelled']);
export type RuntimeTurnState = z.infer<typeof RuntimeTurnStateSchema>;

export const RuntimeItemStatusSchema = z.enum(['inProgress', 'completed', 'failed', 'declined']);
export type RuntimeItemStatus = z.infer<typeof RuntimeItemStatusSchema>;

const TOOL_LIFECYCLE_ITEM_TYPES = [
  'command_execution',
  'file_change',
  'mcp_tool_call',
  'dynamic_tool_call',
  'collab_agent_tool_call',
  'web_search',
  'image_view',
] as const;

export const ToolLifecycleItemTypeSchema = z.enum(TOOL_LIFECYCLE_ITEM_TYPES);
export type ToolLifecycleItemType = z.infer<typeof ToolLifecycleItemTypeSchema>;

export function isToolLifecycleItemType(value: string): value is ToolLifecycleItemType {
  return TOOL_LIFECYCLE_ITEM_TYPES.includes(value as ToolLifecycleItemType);
}

export const ThreadTokenUsageSnapshotSchema = z.object({
  usedTokens: NonNegativeIntSchema,
  totalProcessedTokens: NonNegativeIntSchema.optional(),
  maxTokens: PositiveIntSchema.optional(),
  inputTokens: NonNegativeIntSchema.optional(),
  cachedInputTokens: NonNegativeIntSchema.optional(),
  outputTokens: NonNegativeIntSchema.optional(),
  reasoningOutputTokens: NonNegativeIntSchema.optional(),
  lastUsedTokens: NonNegativeIntSchema.optional(),
  lastInputTokens: NonNegativeIntSchema.optional(),
  lastCachedInputTokens: NonNegativeIntSchema.optional(),
  lastOutputTokens: NonNegativeIntSchema.optional(),
  lastReasoningOutputTokens: NonNegativeIntSchema.optional(),
  toolUses: NonNegativeIntSchema.optional(),
  durationMs: NonNegativeIntSchema.optional(),
  compactsAutomatically: z.boolean().optional(),
  autoCompactThreshold: PositiveIntSchema.optional(),
  cost: z
    .object({
      amount: z.number().finite(),
      currency: TrimmedNonEmptyStringSchema.max(32),
    })
    .optional(),
});
export type ThreadTokenUsageSnapshot = z.infer<typeof ThreadTokenUsageSnapshotSchema>;

const TurnTokenUsageCommonFields = {
  usageScope: z.literal('main_agent'),
  cachedInputTokens: NonNegativeIntSchema.optional(),
  cacheCreationTokens: NonNegativeIntSchema.optional(),
  reasoningTokens: NonNegativeIntSchema.optional(),
  hasSubagents: z.boolean(),
  models: z.array(TrimmedNonEmptyStringSchema).optional(),
  localCommand: z.boolean().optional(),
  otherUsage: z
    .object({
      inputTokens: NonNegativeIntSchema,
      outputTokens: NonNegativeIntSchema,
    })
    .optional(),
};

export const TurnTokenUsageSchema = z.union([
  z.object({
    ...TurnTokenUsageCommonFields,
    usageStatus: z.literal('complete'),
    inputTokens: NonNegativeIntSchema,
    outputTokens: NonNegativeIntSchema,
  }),
  z.object({
    ...TurnTokenUsageCommonFields,
    usageStatus: z.enum(['partial', 'unavailable']),
    inputTokens: NonNegativeIntSchema.optional(),
    outputTokens: NonNegativeIntSchema.optional(),
  }),
]);
export type TurnTokenUsage = z.infer<typeof TurnTokenUsageSchema>;

export const ToolActivitySurfaceSchema = z.enum(['browser', 'computer']);
export type ToolActivitySurface = z.infer<typeof ToolActivitySurfaceSchema>;

export const ToolActivityNativeAppReferenceSchema = z.union([
  z.object({
    type: z.literal('app-id'),
    appId: TrimmedNonEmptyStringSchema.max(512).regex(/^[A-Za-z0-9._-]+$/u),
  }),
  z.object({
    type: z.literal('display-name'),
    displayName: TrimmedNonEmptyStringSchema.max(160),
  }),
]);
export type ToolActivityNativeAppReference = z.infer<
  typeof ToolActivityNativeAppReferenceSchema
>;

export const ToolActivityIconSchema = z.union([
  z.object({
    type: z.literal('website'),
    pageUrl: TrimmedNonEmptyStringSchema.max(4096),
    faviconUrl: TrimmedNonEmptyStringSchema.max(4096).optional(),
    faviconUrlDark: TrimmedNonEmptyStringSchema.max(4096).optional(),
  }),
  z.object({
    type: z.literal('native-app'),
    app: ToolActivityNativeAppReferenceSchema,
  }),
  z.object({
    type: z.literal('themed-logo'),
    logoUrl: TrimmedNonEmptyStringSchema.max(4096),
    logoUrlDark: TrimmedNonEmptyStringSchema.max(4096).optional(),
  }),
]);
export type ToolActivityIcon = z.infer<typeof ToolActivityIconSchema>;

export const ToolActivitySourceSchema = z.object({
  key: TrimmedNonEmptyStringSchema.max(512),
  name: TrimmedNonEmptyStringSchema.max(160),
  kind: z.enum(['browser', 'computer', 'integration']),
  icon: ToolActivityIconSchema.optional(),
});
export type ToolActivitySource = z.infer<typeof ToolActivitySourceSchema>;

const UserInputQuestionOptionSchema = z.object({
  label: TrimmedNonEmptyStringSchema,
  description: z.string(),
  value: z.string().optional(),
});

export const UserInputQuestionSchema = z.object({
  id: TrimmedNonEmptyStringSchema,
  header: TrimmedNonEmptyStringSchema,
  question: TrimmedNonEmptyStringSchema,
  options: z.array(UserInputQuestionOptionSchema),
  allowCustomAnswer: z.boolean().optional(),
  initialAnswer: z.string().optional(),
  multiSelect: z.boolean().default(false),
});
export type UserInputQuestion = z.infer<typeof UserInputQuestionSchema>;
