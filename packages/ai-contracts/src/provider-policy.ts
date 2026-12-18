/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/providerPolicy.ts.
 */
import { z } from 'zod';
import { TrimmedNonEmptyStringSchema } from './base-schemas';

export const ProviderApprovalPolicySchema = z.enum([
  'untrusted',
  'on-failure',
  'on-request',
  'never',
]);
export type ProviderApprovalPolicy = z.infer<typeof ProviderApprovalPolicySchema>;

export const ProviderSandboxModeSchema = z.enum([
  'read-only',
  'workspace-write',
  'danger-full-access',
]);
export type ProviderSandboxMode = z.infer<typeof ProviderSandboxModeSchema>;

export const RuntimeModeSchema = z.enum([
  'approval-required',
  'auto-accept-edits',
  'auto',
  'full-access',
]);
export type RuntimeMode = z.infer<typeof RuntimeModeSchema>;
export const DEFAULT_RUNTIME_MODE: RuntimeMode = 'full-access';

const RUNTIME_MODE_RANK: Record<RuntimeMode, number> = {
  'approval-required': 0,
  'auto-accept-edits': 1,
  auto: 2,
  'full-access': 3,
};

/** Whether `mode` grants the agent more than `ceiling`; no ceiling allows every mode. */
export const isRuntimeModeAbove = (mode: RuntimeMode, ceiling: RuntimeMode | undefined): boolean =>
  ceiling !== undefined && RUNTIME_MODE_RANK[mode] > RUNTIME_MODE_RANK[ceiling];

export const ProviderInteractionModeSchema = z.enum(['default', 'plan']);
export type ProviderInteractionMode = z.infer<typeof ProviderInteractionModeSchema>;
export const DEFAULT_PROVIDER_INTERACTION_MODE: ProviderInteractionMode = 'default';

export const ProviderRequestKindSchema = z.enum([
  'command',
  'file-read',
  'file-change',
  'mcp-elicitation',
  'permission',
]);
export type ProviderRequestKind = z.infer<typeof ProviderRequestKindSchema>;

export const ProviderApprovalDecisionSchema = z.enum([
  'accept',
  'acceptForSession',
  'acceptAlways',
  'decline',
  'cancel',
]);
export type ProviderApprovalDecision = z.infer<typeof ProviderApprovalDecisionSchema>;

export const ProviderApprovalFullAccessOverrideSchema = z.enum(['ask_rule', 'provider_check']);
export type ProviderApprovalFullAccessOverride = z.infer<
  typeof ProviderApprovalFullAccessOverrideSchema
>;

export const ProviderApprovalOptionSchema = z.object({
  decision: ProviderApprovalDecisionSchema,
  label: TrimmedNonEmptyStringSchema,
  warning: TrimmedNonEmptyStringSchema.optional(),
  scope: z.literal('project').optional(),
});
export type ProviderApprovalOption = z.infer<typeof ProviderApprovalOptionSchema>;

export const ProviderApprovalPushHooksSchema = z.object({
  branch: z.string(),
  files: z.array(z.string()),
  commands: z.array(z.object({ name: z.string(), command: z.string() })),
});
export type ProviderApprovalPushHooks = z.infer<typeof ProviderApprovalPushHooksSchema>;

export const ProviderUserInputAnswersSchema = z.record(z.string(), z.unknown());
export type ProviderUserInputAnswers = z.infer<typeof ProviderUserInputAnswersSchema>;

/** Attachment slots are MemoFlow business-owned; keep the upstream record shape bounded. */
export const UserInputAttachmentsSchema = z.record(z.string(), z.array(z.unknown()).max(100));
export type UserInputAttachments = z.infer<typeof UserInputAttachmentsSchema>;

export const UserInputAttachmentAnswerPayloadSchema = z.object({
  requestId: TrimmedNonEmptyStringSchema,
  questionTextById: z.record(z.string(), z.string()).optional(),
  answers: ProviderUserInputAnswersSchema,
  attachmentsByQuestionId: UserInputAttachmentsSchema,
});
export type UserInputAttachmentAnswerPayload = z.infer<
  typeof UserInputAttachmentAnswerPayloadSchema
>;

/** Minimal T3 auth scope projection needed by provider settings logic (no auth runtime). */
export const AuthOrchestrationReadScope = 'orchestration:read' as const;
export const AuthOrchestrationOperateScope = 'orchestration:operate' as const;
export const AuthSettingsWriteScope = 'settings:write' as const;
export const AuthProvidersManageScope = 'providers:manage' as const;

export type AuthEnvironmentScope =
  | typeof AuthOrchestrationReadScope
  | typeof AuthOrchestrationOperateScope
  | typeof AuthSettingsWriteScope
  | typeof AuthProvidersManageScope;

export interface SessionGrantInput {
  readonly authenticated: boolean;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope | string> | undefined;
  readonly permissions?: ReadonlyArray<AuthEnvironmentScope | string> | undefined;
  readonly auth?: { readonly serverUpdateScope?: string | undefined } | undefined;
}

const LEGACY_SCOPE_PARENTS: Partial<Record<string, string>> = {
  [AuthSettingsWriteScope]: AuthOrchestrationOperateScope,
  [AuthProvidersManageScope]: AuthOrchestrationOperateScope,
};

export function sessionGrantsScope(
  session: SessionGrantInput,
  scope: AuthEnvironmentScope,
): boolean {
  if (!session.authenticated) return false;
  if (session.permissions !== undefined) return session.permissions.includes(scope);
  if (session.scopes?.includes(scope)) return true;
  if (session.auth?.serverUpdateScope !== undefined) return false;
  const parent = LEGACY_SCOPE_PARENTS[scope];
  return parent !== undefined && session.scopes?.includes(parent) === true;
}
