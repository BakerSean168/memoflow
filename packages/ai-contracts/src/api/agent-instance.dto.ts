import { z } from 'zod';
import {
  AgentInstanceSlugSchema,
  LocalAgentAcpLaunchSchema,
  LocalAgentConnectionInputBaseSchema,
  LocalAgentDriverSchema,
  LocalAgentWslDistributionSchema,
} from './local-agent.dto';

export const AgentDriverKindSchema = LocalAgentDriverSchema;
export type AgentDriverKind = z.infer<typeof AgentDriverKindSchema>;
export const AgentNativeConfigSchema = LocalAgentConnectionInputBaseSchema.pick({
  executablePath: true,
  homePath: true,
  wslDistribution: true,
  writeScopes: true,
  customModels: true,
  nativePermissionMode: true,
  // Present only for a user-added ACP Agent: its own entry arguments and the
  // name of the environment variable its vault-held credential is injected as.
  acpLaunch: true,
})
  .partial()
  .strict();
const identity = {
  name: z.string().trim().min(1).max(120),
  accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/u),
  enabled: z.boolean(),
};
export const CreateAgentInstanceSchema = z
  .object({
    instanceId: AgentInstanceSlugSchema,
    driver: AgentDriverKindSchema,
    ...identity,
    nativeConfig: AgentNativeConfigSchema.optional(),
  })
  .strict();
export type CreateAgentInstance = z.infer<typeof CreateAgentInstanceSchema>;
/**
 * Update-side native config. `acpLaunch` is tri-state: omitted preserves the
 * saved launch (and its vault credential), an object replaces it, and `null`
 * explicitly clears it (revoking the credential). A plain edit of another
 * field must never silently erase the launch configuration.
 */
export const UpdateAgentNativeConfigSchema = AgentNativeConfigSchema.extend({
  acpLaunch: LocalAgentAcpLaunchSchema.nullable().optional(),
  wslDistribution: LocalAgentWslDistributionSchema.nullable().optional(),
}).strict();
export type UpdateAgentNativeConfig = z.infer<typeof UpdateAgentNativeConfigSchema>;
export const UpdateAgentInstanceSchema = z
  .object({
    ...identity,
    nativeConfig: UpdateAgentNativeConfigSchema,
  })
  .partial()
  .strict();
export type UpdateAgentInstance = z.infer<typeof UpdateAgentInstanceSchema>;
export const AgentInstanceSchema = z
  .object({
    instanceId: AgentInstanceSlugSchema,
    driver: AgentDriverKindSchema,
    ...identity,
    nativeConfig: AgentNativeConfigSchema.optional(),
    legacyConnectionId: z.string().min(1).optional(),
    revision: z.number().int().nonnegative(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type AgentInstance = z.infer<typeof AgentInstanceSchema>;
export const AgentInstanceModelBindingSchema = z
  .object({
    instanceId: AgentInstanceSlugSchema,
    connectionId: z.string().min(1).max(512),
    modelId: z.string().min(1).max(512),
  })
  .strict();
export type AgentInstanceModelBinding = z.infer<typeof AgentInstanceModelBindingSchema>;
export const AgentRegistrySnapshotSchema = z
  .object({
    instances: z.array(AgentInstanceSchema),
    bindings: z.array(AgentInstanceModelBindingSchema),
  })
  .strict();
export type AgentRegistrySnapshot = z.infer<typeof AgentRegistrySnapshotSchema>;

/** The user-facing instance id can be reused after deletion. */
export function agentMemoryKey(agent: AgentInstance): string {
  return agent.legacyConnectionId ?? agent.driver + ':' + agent.createdAt;
}

// The picker and the delivery boundary must agree on a single enabled owner.
export function resolveAgentForConnection(
  snapshot: AgentRegistrySnapshot,
  connectionId: string,
): AgentInstance | undefined {
  if (!connectionId) return;
  const bound = new Set(
    snapshot.bindings
      .filter((binding) => binding.connectionId === connectionId)
      .map((binding) => binding.instanceId),
  );
  const matches = snapshot.instances.filter(
    (instance) =>
      instance.enabled &&
      (instance.legacyConnectionId === connectionId || bound.has(instance.instanceId)),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export const AgentConversationSelectionSchema = z
  .object({
    agentInstanceId: AgentInstanceSlugSchema,
    providerId: z.string().min(1).nullable(),
    modelId: z.string().min(1).nullable(),
  })
  .strict();
export type AgentConversationSelection = z.infer<typeof AgentConversationSelectionSchema>;

/** Bounded write-only secret accepted by the instance registry; never echoed back. */
export const AgentCredentialValueSchema = z.string().min(1).max(8192);
export type AgentCredentialValue = z.infer<typeof AgentCredentialValueSchema>;

const cas = {
  instanceId: AgentInstanceSlugSchema,
  expectedRevision: z.number().int().nonnegative(),
};
export const AgentRegistryCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z
    .object({
      action: z.literal('conversation_selection'),
      conversationId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      action: z.literal('create'),
      instance: CreateAgentInstanceSchema,
      /**
       * Write-only credential for a user-added ACP Agent.
       *
       * Port of T3 `AcpRegistrySetProviderInput.headers`: the value is accepted,
       * stored in the host secret vault and never returned — the saved instance
       * carries only the opaque handle.
       */
      credentialValue: AgentCredentialValueSchema.optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('update'),
      ...cas,
      patch: UpdateAgentInstanceSchema,
      /** Write-only; replaces (and revokes) the instance's previous credential. */
      credentialValue: AgentCredentialValueSchema.optional(),
    })
    .strict(),
  z.object({ action: z.literal('remove'), ...cas }).strict(),
  z.object({ action: z.literal('reset'), ...cas }).strict(),
  z
    .object({
      action: z.literal('bind'),
      ...cas,
      connectionId: z.string().min(1).max(512),
      modelId: z.string().min(1).max(512),
    })
    .strict(),
  z
    .object({
      action: z.literal('unbind'),
      ...cas,
      connectionId: z.string().min(1).max(512),
    })
    .strict(),
]);
export type AgentRegistryCommand = z.infer<typeof AgentRegistryCommandSchema>;
