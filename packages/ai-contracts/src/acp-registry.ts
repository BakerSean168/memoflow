/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/acpRegistry.ts.
 */
import { z } from 'zod';
import {
  NonBlankStringSchema,
  ProjectIdSchema,
  ThreadIdSchema,
  TrimmedNonEmptyStringSchema,
  TrimmedStringSchema,
} from './base-schemas';
import { ProviderOptionDescriptorSchema } from './model';
import { ProviderInstanceIdSchema } from './provider-instance';

const ACP_REGISTRY_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
const ACP_REGISTRY_CDN_HOSTNAME = 'cdn.agentclientprotocol.com';

export const AcpRegistryAgentIdSchema = TrimmedNonEmptyStringSchema.max(128).regex(
  ACP_REGISTRY_AGENT_ID_PATTERN,
);

export function officialAcpRegistryIconUrlForAgentId(
  agentId: string | null | undefined,
): string | null {
  if (agentId === null || agentId === undefined || !ACP_REGISTRY_AGENT_ID_PATTERN.test(agentId)) {
    return null;
  }
  return `https://${ACP_REGISTRY_CDN_HOSTNAME}/registry/v1/latest/${agentId}.svg`;
}

export function resolveOfficialAcpRegistryIconUrl(icon: string | null | undefined): string | null {
  if (!icon) return null;
  try {
    const url = new URL(icon);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== ACP_REGISTRY_CDN_HOSTNAME ||
      url.port !== '' ||
      url.username !== '' ||
      url.password !== ''
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

export const AcpRegistryDistributionSchema = z.enum(['binary', 'npx', 'uvx']);
export type AcpRegistryDistribution = z.infer<typeof AcpRegistryDistributionSchema>;

export const AcpRegistryIntegritySchema = z.enum(['sha256', 'registry']);
export type AcpRegistryIntegrity = z.infer<typeof AcpRegistryIntegritySchema>;

export const ACP_REGISTRY_MAX_AGENTS = 512;
export const ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH = 120;

export const AcpRegistrySearchInputSchema = z.object({
  query: TrimmedStringSchema.max(ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH),
  limit: z.number().int().min(1).max(ACP_REGISTRY_MAX_AGENTS).optional(),
});
export type AcpRegistrySearchInput = z.infer<typeof AcpRegistrySearchInputSchema>;

const AcpRegistryUrlSchema = z.string().max(2_048);

export const AcpRegistrySearchAgentSchema = z.object({
  id: AcpRegistryAgentIdSchema,
  name: TrimmedNonEmptyStringSchema.max(160),
  version: TrimmedNonEmptyStringSchema.max(128),
  description: z.string().max(1_024),
  authors: z.array(z.string().max(256)).max(16),
  license: z.string().max(128).nullable(),
  website: AcpRegistryUrlSchema.nullable(),
  repository: AcpRegistryUrlSchema.nullable(),
  icon: AcpRegistryUrlSchema.nullable(),
  distribution: AcpRegistryDistributionSchema,
  integrity: AcpRegistryIntegritySchema,
});
export type AcpRegistrySearchAgent = z.infer<typeof AcpRegistrySearchAgentSchema>;

export const AcpRegistrySearchResultSchema = z.object({
  agents: z.array(AcpRegistrySearchAgentSchema).max(ACP_REGISTRY_MAX_AGENTS),
});
export type AcpRegistrySearchResult = z.infer<typeof AcpRegistrySearchResultSchema>;

export const AcpRegistryPrepareInputSchema = z.object({
  agentId: AcpRegistryAgentIdSchema,
});
export type AcpRegistryPrepareInput = z.infer<typeof AcpRegistryPrepareInputSchema>;

export const AcpRegistryPrepareResultSchema = z.object({
  agentId: AcpRegistryAgentIdSchema,
  version: TrimmedNonEmptyStringSchema.max(128),
  distribution: AcpRegistryDistributionSchema,
  prepared: z.literal(true),
});
export type AcpRegistryPrepareResult = z.infer<typeof AcpRegistryPrepareResultSchema>;

export const AcpRegistryManagedBinaryUninstallInputSchema = z.object({
  agentId: AcpRegistryAgentIdSchema,
});
export type AcpRegistryManagedBinaryUninstallInput = z.infer<
  typeof AcpRegistryManagedBinaryUninstallInputSchema
>;

export const AcpRegistryManagedBinaryUninstallResultSchema = z.object({
  agentId: AcpRegistryAgentIdSchema,
  removed: z.boolean(),
});
export type AcpRegistryManagedBinaryUninstallResult = z.infer<
  typeof AcpRegistryManagedBinaryUninstallResultSchema
>;

const AcpRegistryProbeTextSchema = TrimmedNonEmptyStringSchema.max(256);
const AcpRegistryProbeDescriptionSchema = z.string().max(1_024).nullable();

export const AcpRegistryProbeAuthMethodSchema = z.object({
  id: AcpRegistryProbeTextSchema,
  name: AcpRegistryProbeTextSchema,
  description: AcpRegistryProbeDescriptionSchema,
  type: z.enum(['agent', 'env_var', 'terminal']),
  command: z.string().max(2_048).optional(),
  envVarNames: z.array(AcpRegistryProbeTextSchema).max(16).optional(),
  link: AcpRegistryUrlSchema.optional(),
});
export type AcpRegistryProbeAuthMethod = z.infer<typeof AcpRegistryProbeAuthMethodSchema>;

export const AcpRegistryUrlAuthActionSchema = z.object({
  elicitationId: AcpRegistryProbeTextSchema,
  url: AcpRegistryUrlSchema,
  message: z.string().max(1_024),
  createdAt: z.string().max(128).optional(),
  expiresAt: z.string().max(128).optional(),
});
export type AcpRegistryUrlAuthAction = z.infer<typeof AcpRegistryUrlAuthActionSchema>;

export const AcpRegistryAcceptUrlAuthInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  elicitationId: AcpRegistryProbeTextSchema,
});
export type AcpRegistryAcceptUrlAuthInput = z.infer<
  typeof AcpRegistryAcceptUrlAuthInputSchema
>;

export const AcpRegistryAcceptUrlAuthResultSchema = z.object({
  accepted: z.boolean(),
});
export type AcpRegistryAcceptUrlAuthResult = z.infer<
  typeof AcpRegistryAcceptUrlAuthResultSchema
>;

const AcpRegistrySessionIdSchema = TrimmedNonEmptyStringSchema.max(1_024);
const AcpRegistrySessionPathSchema = NonBlankStringSchema.max(4_096);

export const AcpRegistrySessionSchema = z.object({
  sessionId: AcpRegistrySessionIdSchema,
  cwd: AcpRegistrySessionPathSchema,
  additionalDirectories: z.array(AcpRegistrySessionPathSchema).max(32),
  title: z.string().max(1_024).nullable(),
  updatedAt: z.string().max(128).nullable(),
  importedThreadId: ThreadIdSchema.nullable(),
  nativeHistoryPending: z.boolean().optional(),
});
export type AcpRegistrySession = z.infer<typeof AcpRegistrySessionSchema>;

export const ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH = 65_536;
export const ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH = 2_048;
const AcpRegistrySessionCursorSchema = z.string().max(ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH);

export const AcpRegistryListSessionsInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  projectId: ProjectIdSchema,
  cursor: AcpRegistrySessionCursorSchema.optional(),
});
export type AcpRegistryListSessionsInput = z.infer<
  typeof AcpRegistryListSessionsInputSchema
>;

export const AcpRegistryListSessionsResultSchema = z.object({
  sessions: z.array(AcpRegistrySessionSchema).max(256),
  nextCursor: z.string().max(ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH).nullable(),
  longNextCursor: AcpRegistrySessionCursorSchema.optional(),
  canLoad: z.boolean(),
  canResume: z.boolean(),
  canDelete: z.boolean(),
});
export type AcpRegistryListSessionsResult = z.infer<
  typeof AcpRegistryListSessionsResultSchema
>;

export const AcpRegistryImportSessionInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  projectId: ProjectIdSchema,
  sessionId: AcpRegistrySessionIdSchema,
  title: TrimmedNonEmptyStringSchema.max(1_024).nullable().optional(),
  updatedAt: TrimmedNonEmptyStringSchema.max(128).nullable().optional(),
});
export type AcpRegistryImportSessionInput = z.infer<
  typeof AcpRegistryImportSessionInputSchema
>;

export const AcpRegistryImportSessionResultSchema = z.object({
  threadId: ThreadIdSchema,
  imported: z.boolean(),
});
export type AcpRegistryImportSessionResult = z.infer<
  typeof AcpRegistryImportSessionResultSchema
>;

export const AcpRegistryDeleteSessionInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  projectId: ProjectIdSchema,
  sessionId: AcpRegistrySessionIdSchema,
});
export type AcpRegistryDeleteSessionInput = z.infer<
  typeof AcpRegistryDeleteSessionInputSchema
>;

export const AcpRegistryDeleteSessionResultSchema = z.object({
  deleted: z.literal(true),
});
export type AcpRegistryDeleteSessionResult = z.infer<
  typeof AcpRegistryDeleteSessionResultSchema
>;

const AcpRegistryProviderIdSchema = TrimmedNonEmptyStringSchema.max(256);
const AcpRegistryProviderProtocolSchema = TrimmedNonEmptyStringSchema.max(64);

export const AcpRegistryConfigurableProviderSchema = z.object({
  providerId: AcpRegistryProviderIdSchema,
  supported: z.array(AcpRegistryProviderProtocolSchema).max(16),
  required: z.boolean(),
  current: z
    .object({
      apiType: AcpRegistryProviderProtocolSchema,
      baseUrl: AcpRegistryUrlSchema,
    })
    .nullable(),
});
export type AcpRegistryConfigurableProvider = z.infer<
  typeof AcpRegistryConfigurableProviderSchema
>;

export const AcpRegistryListProvidersInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  projectId: ProjectIdSchema,
});
export type AcpRegistryListProvidersInput = z.infer<
  typeof AcpRegistryListProvidersInputSchema
>;

export const AcpRegistryListProvidersResultSchema = z.object({
  providers: z.array(AcpRegistryConfigurableProviderSchema).max(64),
});
export type AcpRegistryListProvidersResult = z.infer<
  typeof AcpRegistryListProvidersResultSchema
>;

export const AcpRegistrySetProviderInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  projectId: ProjectIdSchema,
  providerId: AcpRegistryProviderIdSchema,
  apiType: AcpRegistryProviderProtocolSchema,
  baseUrl: AcpRegistryUrlSchema,
  headers: z
    .record(TrimmedNonEmptyStringSchema.max(128), z.string().max(8_192))
    .optional(),
});
export type AcpRegistrySetProviderInput = z.infer<typeof AcpRegistrySetProviderInputSchema>;

export const AcpRegistrySetProviderResultSchema = z.object({ configured: z.literal(true) });
export type AcpRegistrySetProviderResult = z.infer<typeof AcpRegistrySetProviderResultSchema>;

export const AcpRegistryDisableProviderInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  projectId: ProjectIdSchema,
  providerId: AcpRegistryProviderIdSchema,
});
export type AcpRegistryDisableProviderInput = z.infer<
  typeof AcpRegistryDisableProviderInputSchema
>;

export const AcpRegistryDisableProviderResultSchema = z.object({ disabled: z.literal(true) });
export type AcpRegistryDisableProviderResult = z.infer<
  typeof AcpRegistryDisableProviderResultSchema
>;

export const AcpRegistryLogoutInputSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
});
export type AcpRegistryLogoutInput = z.infer<typeof AcpRegistryLogoutInputSchema>;

export const AcpRegistryLogoutResultSchema = z.object({ loggedOut: z.literal(true) });
export type AcpRegistryLogoutResult = z.infer<typeof AcpRegistryLogoutResultSchema>;

export const AcpRegistryProbeModelSchema = z.object({
  id: AcpRegistryProbeTextSchema,
  name: AcpRegistryProbeTextSchema,
  description: AcpRegistryProbeDescriptionSchema,
  reasoningEffort: ProviderOptionDescriptorSchema.nullable().optional(),
});
export type AcpRegistryProbeModel = z.infer<typeof AcpRegistryProbeModelSchema>;

export const AcpRegistryProbeResultSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  ready: z.literal(true),
  icon: AcpRegistryUrlSchema.nullable(),
  agentVersion: AcpRegistryProbeTextSchema.optional(),
  authMethods: z.array(AcpRegistryProbeAuthMethodSchema).max(32),
  models: z.array(AcpRegistryProbeModelSchema).max(256),
  currentModelId: AcpRegistryProbeTextSchema.nullable(),
  configOptions: z.array(ProviderOptionDescriptorSchema).max(16),
  modelOptionIds: z.array(AcpRegistryProbeTextSchema).max(16).optional(),
  sessionManagement: z
    .object({
      canList: z.boolean(),
      canLoad: z.boolean(),
      canResume: z.boolean(),
      canLogout: z.boolean(),
      canDelete: z.boolean(),
      canConfigureProviders: z.boolean(),
    })
    .default({
      canList: false,
      canLoad: false,
      canResume: false,
      canLogout: false,
      canDelete: false,
      canConfigureProviders: false,
    }),
});
export type AcpRegistryProbeResult = z.infer<typeof AcpRegistryProbeResultSchema>;

export const AcpRegistryOperationErrorReasonSchema = z.enum([
  'agent_not_configured',
  'agent_not_found',
  'archive_invalid',
  'authentication_failed',
  'checksum_mismatch',
  'download_failed',
  'install_failed',
  'instance_not_found',
  'logout_unsupported',
  'logout_failed',
  'probe_failed',
  'project_not_found',
  'registry_unavailable',
  'runner_unavailable',
  'session_import_failed',
  'session_delete_unsupported',
  'session_delete_failed',
  'session_list_unsupported',
  'session_resume_unsupported',
  'providers_unsupported',
  'providers_list_failed',
  'provider_configuration_failed',
  'unsupported_distribution',
  'unsupported_platform',
]);
export type AcpRegistryOperationErrorReason = z.infer<
  typeof AcpRegistryOperationErrorReasonSchema
>;

export const AcpRegistryOperationErrorSchema = z.object({
  _tag: z.literal('AcpRegistryOperationError'),
  reason: AcpRegistryOperationErrorReasonSchema,
  message: z.string(),
  authMethods: z.array(AcpRegistryProbeAuthMethodSchema).max(32).optional(),
  authAction: AcpRegistryUrlAuthActionSchema.optional(),
  threadId: ThreadIdSchema.optional(),
  cause: z.unknown().optional(),
});
export type AcpRegistryOperationError = z.infer<typeof AcpRegistryOperationErrorSchema>;
