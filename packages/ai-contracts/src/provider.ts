/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/provider.ts (upload feedback contracts).
 */
import { z } from 'zod';
import { ThreadIdSchema, TrimmedNonEmptyStringSchema } from './base-schemas';

export const ProviderUploadFeedbackInputSchema = z.object({
  threadId: ThreadIdSchema,
  reason: TrimmedNonEmptyStringSchema.optional(),
});
export type ProviderUploadFeedbackInput = z.infer<typeof ProviderUploadFeedbackInputSchema>;

export const ProviderUploadFeedbackResultSchema = z.object({
  feedbackId: TrimmedNonEmptyStringSchema,
});
export type ProviderUploadFeedbackResult = z.infer<typeof ProviderUploadFeedbackResultSchema>;

export const ProviderUploadFeedbackErrorSchema = z.object({
  _tag: z.literal('ProviderUploadFeedbackError'),
  threadId: ThreadIdSchema,
  cause: z.unknown().optional(),
});
export type ProviderUploadFeedbackError = z.infer<typeof ProviderUploadFeedbackErrorSchema>;
