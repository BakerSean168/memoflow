/**
 * External agent credential management contract.
 *
 * Owns the OAuth/PAT scope vocabulary, consent and credential schemas, and the
 * first-party {@link ExternalAgentClientPort} that Web, Desktop and the shared
 * client shells inject. It lives in the platform contract package so client
 * shells never reach `@memoflow/agent-gateway` (a server/infra package) for a
 * type; the gateway re-exports it for its own server-side consumers.
 */

import { z } from 'zod';
import type { Result } from '@memoflow/transport-contracts/result';
import {
  createPublicFailure,
  createPublicFailureSchema,
  defineFailureRegistry,
  EmptyFailureDetailsSchema,
  type PublicFailureOf,
} from '@memoflow/transport-contracts/result';

// Hosted credentials have no relation write owner. Desktop-local MCP tools
// have a separate contract and do not extend this grant vocabulary.
export const EXTERNAL_AGENT_READ_SCOPES = [
  'goals:read',
  'tasks:read',
  'routines:read',
  'notifications:read',
  'schedules:read',
  'labels:read',
  'relations:read',
  'ai:read',
] as const;
export const EXTERNAL_AGENT_WRITE_SCOPES = [
  'goals:write',
  'tasks:write',
  'routines:write',
  'notifications:write',
  'schedules:write',
] as const;
export const EXTERNAL_AGENT_SCOPES = [
  ...EXTERNAL_AGENT_READ_SCOPES,
  ...EXTERNAL_AGENT_WRITE_SCOPES,
] as const;
export const EXTERNAL_AGENT_OAUTH_SCOPES = [...EXTERNAL_AGENT_SCOPES, 'offline_access'] as const;

export const ExternalAgentScopeSchema = z.enum(EXTERNAL_AGENT_OAUTH_SCOPES);
export const ScopedPatScopesSchema = z
  .array(z.enum(EXTERNAL_AGENT_SCOPES))
  .min(1)
  .max(EXTERNAL_AGENT_SCOPES.length)
  .refine((scopes) => new Set(scopes).size === scopes.length, 'Duplicate scopes');

/** The global write gate bounds both credential types. OAuth can only narrow it. */
export function createExternalAgentScopePolicy(
  flags: {
    writeEnabled?: boolean;
    routineWriteEnabled?: boolean;
    oauthWriteEnabled?: boolean;
  } = {},
) {
  const patWriteScopes = Object.freeze(
    EXTERNAL_AGENT_WRITE_SCOPES.filter(
      (scope) =>
        flags.writeEnabled === true &&
        (scope !== 'routines:write' || flags.routineWriteEnabled === true),
    ),
  );
  const oauthWriteScopes = flags.oauthWriteEnabled === true ? patWriteScopes : Object.freeze([]);
  const patScopes = Object.freeze([...EXTERNAL_AGENT_READ_SCOPES, ...patWriteScopes]);
  const oauthScopes = Object.freeze([...EXTERNAL_AGENT_READ_SCOPES, ...oauthWriteScopes]);
  return Object.freeze({
    patWriteScopes,
    oauthWriteScopes,
    patScopes,
    oauthScopes,
    // Continuation is a grant option, never a resource permission.
    oauthGrantScopes: Object.freeze([...oauthScopes, 'offline_access'] as const),
  });
}
export type ExternalAgentScopePolicy = ReturnType<typeof createExternalAgentScopePolicy>;

/** First-party credential management contract; not an MCP authorization grant. */
export const CreateScopedPatSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  expiresInDays: z.number().int().min(1).max(365).default(90),
  /**
   * Per-submission key for the first-party management lane. Repeating the same
   * key with the same input replays the original credential; omitting it keeps
   * the legacy create-once-per-request behavior for non-retrying callers.
   */
  idempotencyKey: z.string().trim().min(1).max(200).optional(),
  scopes: ScopedPatScopesSchema.default(['goals:read']),
});
export type CreateScopedPatInput = z.input<typeof CreateScopedPatSchema>;

const credentialDates = {
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
};
export const ScopedPatSummarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  prefix: z.string(),
  audience: z.url(),
  scopes: ScopedPatScopesSchema,
  /** Last successful use, throttled on the write side; null until the token is first used. */
  lastUsedAt: z.iso.datetime().nullable(),
  ...credentialDates,
});
export const OAuthConnectionSchema = z.object({
  id: z.uuid(),
  clientId: z.url(),
  name: z.string(),
  resource: z.url(),
  scopes: z.array(z.string()),
  lastUsedAt: z.iso.datetime().nullable(),
  ...credentialDates,
});
export const ExternalAgentConsentSchema = z.object({
  clientId: z.url(),
  /** Exact host from client_id; the display name is client-declared, never identity. */
  clientHost: z.string().min(1),
  name: z.string(),
  resource: z.url(),
  lifetimeDays: z.literal(90),
  scopes: z.array(ExternalAgentScopeSchema),
  /** Scopes already granted on an active connection; drives the re-consent diff. */
  existingScopes: z.array(ExternalAgentScopeSchema).default([]),
  /** False when the deployment switch forbids granting write scopes. */
  writeEnabled: z.boolean().default(false),
});
export type ScopedPatSummary = z.infer<typeof ScopedPatSummarySchema>;
/**
 * One PAT issuance response. `secret` is returned only for the request that
 * actually minted the credential; a replayed receipt returns the same metadata
 * with `replayed: true` and no plaintext, because the secret is never durable.
 */
export const ScopedPatCreationSchema = ScopedPatSummarySchema.extend({
  secret: z.string().min(1).optional(),
  replayed: z.boolean(),
});
export type ScopedPatCreation = z.infer<typeof ScopedPatCreationSchema>;
/** Durable receipt projection for idempotent issuance; never contains the secret. */
export const ScopedPatCreateReceiptSchema = z.strictObject({
  receiptId: z.string().regex(/^[a-f0-9]{64}$/),
  result: z.strictObject({
    id: z.uuid(),
    name: z.string(),
    prefix: z.string(),
    audience: z.url(),
    scopes: ScopedPatScopesSchema,
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    revokedAt: z.iso.datetime().nullable(),
    lastUsedAt: z.iso.datetime().nullable(),
  }),
});
export type OAuthConnection = z.infer<typeof OAuthConnectionSchema>;
export type ExternalAgentConsent = z.infer<typeof ExternalAgentConsentSchema>;
export type ExternalAgentResult<T> = Result<T, ExternalAgentFailure>;
/** First-party account controls; external credentials cannot call these methods. */
export const ExternalAgentCapabilitiesSchema = z.object({
  oauth: z.boolean(),
  /** Write scopes a PAT created now could actually exercise (deployment switches). */
  patWriteScopes: z.array(ExternalAgentScopeSchema),
  /** Write scopes an OAuth grant could actually exercise right now. */
  oauthWriteScopes: z.array(ExternalAgentScopeSchema),
});
export type ExternalAgentCapabilities = z.infer<typeof ExternalAgentCapabilitiesSchema>;
export interface ExternalAgentClientPort {
  capabilities(): Promise<ExternalAgentResult<ExternalAgentCapabilities>>;
  consentRequest(oauthQuery: string): Promise<ExternalAgentResult<ExternalAgentConsent>>;
  decideConsent(
    oauthQuery: string,
    accept: boolean,
    scopes?: readonly string[],
  ): Promise<ExternalAgentResult<{ url: string }>>;
  listConnections(): Promise<ExternalAgentResult<OAuthConnection[]>>;
  revokeConnection(id: string): Promise<ExternalAgentResult<void>>;
  listPats(): Promise<ExternalAgentResult<ScopedPatSummary[]>>;
  createPat(input: CreateScopedPatInput): Promise<ExternalAgentResult<ScopedPatCreation>>;
  revokePat(id: string): Promise<ExternalAgentResult<void>>;
}

/** Management operations never automatically replay consent or credential mutations. */
const management = {
  operations: [
    'capabilities',
    'consentRequest',
    'decideConsent',
    'listConnections',
    'revokeConnection',
    'listPats',
    'createPat',
    'revokePat',
  ],
  operationPolicy: 'manual-only',
  introducedIn: '0.15.0',
  test: 'packages/cloud-auth/src/client/external-agent-client.spec.ts',
  details: EmptyFailureDetailsSchema,
} as const;

export const ExternalAgentFailureRegistry = defineFailureRegistry({
  EAG_UNAUTHORIZED: {
    ...management,
    category: 'unauthenticated',
    retryHint: { kind: 'not_retryable' },
    telemetry: 'external_agent.eag_unauthorized',
    i18n: 'errors.EAG_UNAUTHORIZED',
    http: 401,
  },
  EAG_FORBIDDEN: {
    ...management,
    category: 'permission',
    retryHint: { kind: 'not_retryable' },
    telemetry: 'external_agent.eag_forbidden',
    i18n: 'errors.EAG_FORBIDDEN',
    http: 403,
  },
  EAG_CONSENT_INVALID: {
    ...management,
    category: 'validation',
    retryHint: { kind: 'not_retryable' },
    telemetry: 'external_agent.eag_consent_invalid',
    i18n: 'errors.EAG_CONSENT_INVALID',
    http: 400,
  },
  EAG_VALIDATION_ERROR: {
    ...management,
    category: 'validation',
    retryHint: { kind: 'not_retryable' },
    telemetry: 'external_agent.eag_validation_error',
    i18n: 'errors.EAG_VALIDATION_ERROR',
    http: 400,
  },
  EAG_CONFLICT: {
    ...management,
    category: 'conflict',
    retryHint: { kind: 'not_retryable' },
    telemetry: 'external_agent.eag_conflict',
    i18n: 'errors.EAG_CONFLICT',
    http: 409,
  },
  EAG_SERVICE_DISABLED: {
    ...management,
    category: 'unavailable',
    retryHint: { kind: 'not_retryable' },
    telemetry: 'external_agent.eag_service_disabled',
    i18n: 'errors.EAG_SERVICE_DISABLED',
    http: 404,
  },
  EAG_RATE_LIMITED: {
    ...management,
    category: 'rate_limited',
    retryHint: { kind: 'transient' },
    telemetry: 'external_agent.eag_rate_limited',
    i18n: 'errors.EAG_RATE_LIMITED',
    http: 429,
  },
  EAG_SERVICE_UNAVAILABLE: {
    ...management,
    category: 'unavailable',
    retryHint: { kind: 'transient' },
    telemetry: 'external_agent.eag_service_unavailable',
    i18n: 'errors.EAG_SERVICE_UNAVAILABLE',
    http: 503,
  },
  EAG_INVALID_RESPONSE: {
    ...management,
    category: 'internal',
    retryHint: { kind: 'transient' },
    telemetry: 'external_agent.eag_invalid_response',
    i18n: 'errors.EAG_INVALID_RESPONSE',
    http: 502,
  },
  EAG_NETWORK_ERROR: {
    ...management,
    category: 'unavailable',
    retryHint: { kind: 'transient' },
    telemetry: 'external_agent.eag_network_error',
    i18n: 'errors.EAG_NETWORK_ERROR',
    http: 503,
  },
});
export type ExternalAgentFailure = PublicFailureOf<typeof ExternalAgentFailureRegistry>;
export type ExternalAgentFailureCode = ExternalAgentFailure['code'];
export const ExternalAgentFailureSchema = createPublicFailureSchema(ExternalAgentFailureRegistry);
export const externalAgentFailure = (code: ExternalAgentFailureCode): ExternalAgentFailure =>
  createPublicFailure(ExternalAgentFailureRegistry, code, {});
