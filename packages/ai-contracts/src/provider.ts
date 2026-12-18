/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/provider.ts (MCP sign-in and upload feedback contracts).
 *
 * MemoFlow's MCP gateway server shapes remain in `api/agent-tools.dto.ts` so one
 * export surface owns every Tool/MCP contract.
 */
import { z } from 'zod';
import {
  IsoDateTimeSchema,
  ProviderThreadIdSchema,
  ThreadIdSchema,
  TrimmedNonEmptyStringSchema,
} from './base-schemas';
import { SignInUrlSchema } from './provider-setup';

const McpServerNameSchema = TrimmedNonEmptyStringSchema.max(256);

export const ProviderUploadFeedbackInputSchema = z.object({
  threadId: ThreadIdSchema,
  reason: TrimmedNonEmptyStringSchema.optional(),
});
export type ProviderUploadFeedbackInput = z.infer<typeof ProviderUploadFeedbackInputSchema>;

export const ProviderUploadFeedbackResultSchema = z.object({
  feedbackId: TrimmedNonEmptyStringSchema,
});
export type ProviderUploadFeedbackResult = z.infer<typeof ProviderUploadFeedbackResultSchema>;

/** One of an agent's MCP servers, in the thread whose session asked for a sign-in. */
export const ProviderMcpSignInStartInputSchema = z.object({
  threadId: ThreadIdSchema,
  providerThreadId: ProviderThreadIdSchema,
  server: McpServerNameSchema,
});
export type ProviderMcpSignInStartInput = z.infer<typeof ProviderMcpSignInStartInputSchema>;

export const ProviderMcpSignInStartResultSchema = z.object({
  authorizationUrl: SignInUrlSchema.nullable(),
  signedInAt: IsoDateTimeSchema.nullable(),
});
export type ProviderMcpSignInStartResult = z.infer<typeof ProviderMcpSignInStartResultSchema>;

export const ProviderMcpSignInCompleteInputSchema = z.object({
  threadId: ThreadIdSchema,
  providerThreadId: ProviderThreadIdSchema,
  server: McpServerNameSchema,
  callbackUrl: TrimmedNonEmptyStringSchema.max(16_384),
});
export type ProviderMcpSignInCompleteInput = z.infer<
  typeof ProviderMcpSignInCompleteInputSchema
>;

export const ProviderMcpSignInCompleteResultSchema = z.object({
  signedInAt: IsoDateTimeSchema,
});
export type ProviderMcpSignInCompleteResult = z.infer<
  typeof ProviderMcpSignInCompleteResultSchema
>;

/** Safe to show: never carries the callback URL, codes or tokens. */
export const ProviderMcpSignInErrorSchema = z.object({
  _tag: z.literal('ProviderMcpSignInError'),
  server: z.string(),
  detail: z.string(),
});
export type ProviderMcpSignInError = z.infer<typeof ProviderMcpSignInErrorSchema>;

export const ProviderUploadFeedbackErrorSchema = z.object({
  _tag: z.literal('ProviderUploadFeedbackError'),
  threadId: ThreadIdSchema,
  cause: z.unknown().optional(),
});
export type ProviderUploadFeedbackError = z.infer<typeof ProviderUploadFeedbackErrorSchema>;
