/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/agentSessions.ts.
 */
import { z } from 'zod';
import {
  IsoDateTimeSchema,
  NonNegativeIntSchema,
  ProjectIdSchema,
  TrimmedNonEmptyStringSchema,
} from './base-schemas';
import { ProviderInstanceIdSchema } from './provider-instance';

export const AgentSessionSourceSchema = z.enum(['claudeAgent', 'codex', 'pi']);
export type AgentSessionSource = z.infer<typeof AgentSessionSourceSchema>;

export const AgentSessionImportSourceSchema = z.object({
  provider: AgentSessionSourceSchema,
  providerInstanceId: ProviderInstanceIdSchema,
  providerSessionId: TrimmedNonEmptyStringSchema,
  filePath: TrimmedNonEmptyStringSchema,
  size: NonNegativeIntSchema,
  mtimeMs: z.number().nullable(),
  device: z.number(),
  inode: z.union([z.string(), z.number()]).nullable(),
  birthtimeMs: z.number().nullable(),
});
export type AgentSessionImportSource = z.infer<typeof AgentSessionImportSourceSchema>;

export const AgentSessionScanInputSchema = z.object({});
export type AgentSessionScanInput = z.infer<typeof AgentSessionScanInputSchema>;

export const AgentSessionProjectGitSchema = z.object({
  remoteKey: z.string().nullable(),
  repository: z.string().nullable(),
});
export type AgentSessionProjectGit = z.infer<typeof AgentSessionProjectGitSchema>;

export const AgentSessionProjectCandidateSchema = z.object({
  path: TrimmedNonEmptyStringSchema,
  title: TrimmedNonEmptyStringSchema,
  projectId: ProjectIdSchema.optional(),
  sources: z.array(AgentSessionSourceSchema),
  threadCount: NonNegativeIntSchema,
  lastActiveAt: IsoDateTimeSchema.nullable(),
  alreadyImported: z.boolean(),
  git: AgentSessionProjectGitSchema.nullable().optional(),
});
export type AgentSessionProjectCandidate = z.infer<
  typeof AgentSessionProjectCandidateSchema
>;

export const AgentSessionScanResultSchema = z.object({
  candidates: z.array(AgentSessionProjectCandidateSchema),
  scannedAt: IsoDateTimeSchema,
  truncated: z.boolean().optional(),
});
export type AgentSessionScanResult = z.infer<typeof AgentSessionScanResultSchema>;

export const AgentSessionImportInputSchema = z.object({
  projectId: ProjectIdSchema,
  expectedWorkspaceRoot: TrimmedNonEmptyStringSchema.optional(),
});
export type AgentSessionImportInput = z.infer<typeof AgentSessionImportInputSchema>;

export const AgentSessionImportProjectNotFoundErrorSchema = z.object({
  _tag: z.literal('AgentSessionImportProjectNotFoundError'),
  projectId: ProjectIdSchema,
});

export const AgentSessionImportProjectChangedErrorSchema = z.object({
  _tag: z.literal('AgentSessionImportProjectChangedError'),
  projectId: ProjectIdSchema,
});

export const AgentSessionImportResultSchema = z.object({
  importedCount: NonNegativeIntSchema,
  skippedCount: NonNegativeIntSchema,
});
export type AgentSessionImportResult = z.infer<typeof AgentSessionImportResultSchema>;

export const AgentSessionScanErrorSchema = z.object({
  _tag: z.literal('AgentSessionScanError'),
  operation: z.enum(['read-settings', 'read-projects']),
  cause: z.unknown(),
});
