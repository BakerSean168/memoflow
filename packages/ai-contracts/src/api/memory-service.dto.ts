import { z } from 'zod';
import { AgentInstanceSlugSchema } from './local-agent.dto';
import { MemoryBindingSummarySchema } from './memory.dto';

/**
 * Host-configured external MCP memory service contracts (#1673, M19).
 *
 * The Settings → AI → Memory surface lets a user add, verify, bind, edit,
 * switch and remove a supported external MCP memory service. The first
 * supported adapter is Mnemosyne; M20 registers a second service through the
 * same shape without branching on a provider id anywhere in the UI.
 *
 * Everything crossing IPC is data-only and public: no credential value, no
 * private network address details beyond what the user typed, no host paths.
 * The credential is a host-minted opaque reference; its value lives only in
 * the host's secure store and is resolved at request time.
 */

// ── Minimal service description ───────────────────────────────────────────────

/** Exact MCP tool name bound to one logical memory operation. */
export const MEMORY_SERVICE_TOOL_NAME_MAX = 120;
export const MEMORY_SERVICE_TOOL_NAME = z
  .string()
  .trim()
  .min(1)
  .max(MEMORY_SERVICE_TOOL_NAME_MAX)
  .regex(/^[A-Za-z0-9_.:-]+$/u, 'Invalid tool name');

/** Closed placeholder set a mapping template may reference. */
export const MEMORY_SERVICE_PLACEHOLDERS = ['query', 'limit', 'text', 'itemId', 'bank'] as const;
export type MemoryServicePlaceholder = (typeof MEMORY_SERVICE_PLACEHOLDERS)[number];

/**
 * One argument value in a tool mapping. A string that is exactly `{name}`
 * substitutes the typed value; placeholders inside a longer string
 * interpolate as text. Numbers and booleans are literal constants.
 */
export const MemoryServiceToolArgSchema = z.union([
  z.string().max(200),
  z.number().finite(),
  z.boolean(),
]);
export type MemoryServiceToolArg = z.infer<typeof MemoryServiceToolArgSchema>;

export const MemoryServiceToolMappingSchema = z.strictObject({
  tool: MEMORY_SERVICE_TOOL_NAME,
  args: z.record(z.string().max(120), MemoryServiceToolArgSchema),
});
export type MemoryServiceToolMapping = z.infer<typeof MemoryServiceToolMappingSchema>;

/**
 * Declarative operation → tool mapping. A mapping is data, never a script:
 * only host-chosen templates are allowed and no plugin-supplied command runs.
 */
export const MemoryServiceToolMapSchema = z
  .strictObject({
    search: MemoryServiceToolMappingSchema.optional(),
    get: MemoryServiceToolMappingSchema.optional(),
    remember: MemoryServiceToolMappingSchema.optional(),
  })
  .refine((mapping) => Boolean(mapping.search || mapping.get), {
    message: 'A mapping needs at least a search or get operation',
  });
export type MemoryServiceToolMap = z.infer<typeof MemoryServiceToolMapSchema>;

/** Auth modes a service description may declare. Bearer is the only one shipped. */
export const MemoryServiceAuthSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('bearer'), optional: z.boolean() }),
]);
export type MemoryServiceAuth = z.infer<typeof MemoryServiceAuthSchema>;

/**
 * Minimal service description. It names the service, its stable id, the
 * declarative tool mapping and the auth expectation. It never carries an
 * endpoint, a bank, a credential or an executable command.
 */
export const MemoryServiceDescriptionSchema = z.strictObject({
  serviceId: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[a-z0-9-]+(?:[.:][a-z0-9-]+)*$/u),
  contractVersion: z.literal(1),
  displayName: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).optional(),
  /** Where the service lives; only external MCP services are configured here. */
  kind: z.literal('external'),
  /** Streamable HTTP is the only transport; no stdio, no command execution. */
  transport: z.literal('streamable-http'),
  auth: MemoryServiceAuthSchema,
  toolMap: MemoryServiceToolMapSchema,
});
export type MemoryServiceDescription = z.infer<typeof MemoryServiceDescriptionSchema>;

/**
 * Example description for Mnemosyne (first adapter). M20 publishes its own
 * description in the same shape; nothing in the UI or assembly branches on
 * `serviceId`.
 */
export const MNEMOSYNE_SERVICE_DESCRIPTION: MemoryServiceDescription = {
  serviceId: 'external.mnemosyne',
  contractVersion: 1,
  displayName: 'Mnemosyne',
  description: 'External Mnemosyne memory service connected over controlled MCP.',
  kind: 'external',
  transport: 'streamable-http',
  auth: { kind: 'bearer', optional: true },
  toolMap: {
    search: {
      tool: 'mnemosyne_recall',
      args: { query: '{query}', limit: '{limit}', bank: '{bank}' },
    },
    get: {
      tool: 'mnemosyne_get',
      args: { memory_id: '{itemId}', bank: '{bank}' },
    },
    remember: {
      tool: 'mnemosyne_remember',
      args: { content: '{text}', bank: '{bank}', source: 'memoflow', scope: 'global' },
    },
  },
};

/**
 * Second real external service: Hindsight (#1674, M20).
 *
 * Hindsight (github.com/vectorize-io/hindsight, MIT) is an independent memory
 * server — not a Mnemosyne rename: it stores extracted facts, entities and
 * observations in a Postgres/pgvector store and exposes an MCP endpoint over
 * Streamable HTTP. Its `bank` is the isolation unit, so the host-bound
 * `{bank}` maps onto the tool's `bank_id` argument: the server's multi-bank
 * MCP mode (the default on the `/mcp` root endpoint) publishes `bank_id` as
 * an ordinary string parameter, so no host-side special case is needed.
 *
 * Tool contract, read from the upstream server source (Apache/MIT, version
 * pinned by the host's fixture):
 * - `recall(query, …, bank_id)` — semantic recall; the response carries a
 *   `results` array whose entries hold `id` and `text`.
 * - `sync_retain(content, context, …, bank_id)` — synchronous write; the
 *   receipt is `{status: "completed", message, memory_ids: [...]}`.
 *
 * `retain` (the asynchronous variant) is deliberately not mapped: it only
 * acknowledges with `status: "accepted"`, which cannot confirm persistence.
 */
export const HINDSIGHT_SERVICE_DESCRIPTION: MemoryServiceDescription = {
  serviceId: 'external.hindsight',
  contractVersion: 1,
  displayName: 'Hindsight',
  description: 'External Hindsight memory service (bank-scoped) connected over controlled MCP.',
  kind: 'external',
  transport: 'streamable-http',
  auth: { kind: 'bearer', optional: true },
  toolMap: {
    search: {
      tool: 'recall',
      args: { query: '{query}', bank_id: '{bank}' },
    },
    remember: {
      tool: 'sync_retain',
      args: { content: '{text}', bank_id: '{bank}', context: 'memoflow' },
    },
  },
};

/**
 * Host-shipped service templates (#1673, M19; #1674, M20).
 *
 * The Settings surface renders whatever this list holds and the host resolves
 * each configured service through the same registry, so a new service is a
 * new description — never a branch on a service id in the UI, the settings
 * service, the scheduler or an Agent driver.
 */
export const MEMORY_SERVICE_DESCRIPTIONS: readonly MemoryServiceDescription[] = [
  MNEMOSYNE_SERVICE_DESCRIPTION,
  HINDSIGHT_SERVICE_DESCRIPTION,
];

// ── Credential reference ───────────────────────────────────────────────────

/** Opaque host-minted credential handle. A locator, never a credential value. */
export const MEMORY_SERVICE_CREDENTIAL_REF_PREFIX = 'memory_credential_';
export const MemoryServiceCredentialRefSchema = z
  .string()
  .trim()
  .regex(/^memory_credential_[0-9a-f-]{8,128}$/u, 'Invalid credential reference');
export type MemoryServiceCredentialRef = z.infer<typeof MemoryServiceCredentialRefSchema>;

// ── Service configuration (what the user edits) ────────────────────────────

export const MEMORY_SERVICE_ENDPOINT_MAX = 2048;
/**
 * Endpoint as typed by the user. Must be http(s), must not embed a userinfo
 * credential and must not carry a fragment. The host re-validates on save.
 */
export const MemoryServiceEndpointSchema = z
  .string()
  .trim()
  .min(1)
  .max(MEMORY_SERVICE_ENDPOINT_MAX)
  .refine((raw) => {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
      if (url.username || url.password) return false;
      if (url.hash) return false;
      return true;
    } catch {
      return false;
    }
  }, 'Endpoint must be an http(s) URL without embedded credentials');
export type MemoryServiceEndpoint = z.infer<typeof MemoryServiceEndpointSchema>;

export const MemoryServiceBankSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._-]+$/u, 'Invalid bank name');
export type MemoryServiceBank = z.infer<typeof MemoryServiceBankSchema>;

const memoryServiceDisplayName = z.string().trim().min(1).max(120);

/**
 * Public, credential-free projection of a configured service. This is what
 * the Settings page shows; `credentialConfigured` is a boolean only, never the
 * value, and there is no field that would echo a saved secret.
 */
export const MemoryServiceConfigSchema = z.strictObject({
  configId: z.uuidv4(),
  serviceId: MemoryServiceDescriptionSchema.shape.serviceId,
  /**
   * Memory catalog source id for this configured destination. Multiple
   * destinations of one service template have distinct ids so bindings map
   * back to exactly one config.
   */
  sourceId: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .regex(/^[a-z0-9-]+(?:[.:][a-z0-9-]+)*$/u),
  displayName: memoryServiceDisplayName,
  endpoint: MemoryServiceEndpointSchema,
  /** Masked form shown in lists: scheme + host + optional port, never path/query. */
  endpointLabel: z.string().max(400),
  bank: MemoryServiceBankSchema,
  toolMap: MemoryServiceToolMapSchema,
  credentialConfigured: z.boolean(),
  /** Bumped on every edit so stale probes/selections cannot be applied. */
  revision: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  verifiedAt: z.number().int().nonnegative().nullable(),
  verification: z.enum(['unverified', 'verified']),
});
export type MemoryServiceConfig = z.infer<typeof MemoryServiceConfigSchema>;

/** The editable fields of a service. A blank credential keeps the saved one. */
export const MemoryServiceDraftSchema = z.strictObject({
  serviceId: MemoryServiceDescriptionSchema.shape.serviceId,
  displayName: memoryServiceDisplayName,
  endpoint: MemoryServiceEndpointSchema,
  bank: MemoryServiceBankSchema,
  credential: z.string().max(4096).optional(),
});
export type MemoryServiceDraft = z.infer<typeof MemoryServiceDraftSchema>;

// ── Capability probe (verification) ────────────────────────────────────────

/** One capability the user asked for that the probe could not confirm. */
export const MemoryServiceProbeGapSchema = z.enum(['search', 'get', 'remember', 'reach']);
export type MemoryServiceProbeGap = z.infer<typeof MemoryServiceProbeGapSchema>;

/** Confirmed capabilities of a verified service; at least one read side. */
export const MemoryServiceCapabilitiesSchema = z
  .strictObject({
    search: z.literal(true).optional(),
    get: z.literal(true).optional(),
    remember: z.literal(true).optional(),
  })
  .refine((ops) => !!(ops.search || ops.get), {
    message: 'A verified service needs at least a search or get capability',
  });
export type MemoryServiceCapabilities = z.infer<typeof MemoryServiceCapabilitiesSchema>;

/**
 * Result of "verify connection": handshake + tools/list only. It never sends a
 * query, a chat message or a memory body. A success still needs an explicit
 * bind before any Agent may read or write the service.
 */
export const MemoryServiceProbeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    capabilities: MemoryServiceCapabilitiesSchema,
    /** Service-advertised tools, name only; never annotations that widen access. */
    tools: z.array(MEMORY_SERVICE_TOOL_NAME).max(200),
    /** Endpoint as shown to the user for the confirmation they just gave. */
    destinationLabel: z.string().max(400),
    verifiedAt: z.number().int().nonnegative(),
  }),
  z.strictObject({
    status: z.literal('failed'),
    reason: z.enum([
      'unreachable',
      'unauthorized',
      'timeout',
      'cancelled',
      'tool_missing',
      'invalid_mapping',
      'failed',
    ]),
    /** Which mapped capability was missing, when the failure is a gap. */
    missingCapabilities: z.array(MemoryServiceProbeGapSchema).max(4).optional(),
  }),
]);
export type MemoryServiceProbe = z.infer<typeof MemoryServiceProbeSchema>;

export const MemoryServiceProbeRequestSchema = z.strictObject({
  serviceId: MemoryServiceDescriptionSchema.shape.serviceId,
  endpoint: MemoryServiceEndpointSchema,
  bank: MemoryServiceBankSchema,
  displayName: memoryServiceDisplayName.optional(),
  /** Blank/omitted uses the saved credential for `configId`, if any. */
  credential: z.string().max(4096).optional(),
  configId: z.uuidv4().optional(),
});
export type MemoryServiceProbeRequest = z.infer<typeof MemoryServiceProbeRequestSchema>;

// ── Settings operations ─────────────────────────────────────────────────────

export const MEMORY_SERVICE_NAME_MAX = 120;
export const MEMORY_SERVICE_MAX_SERVICES = 20;

/**
 * Read model for the Settings surface. `services` are configured services;
 * `descriptions` are the supported service templates the host offers. Both
 * are credential-free.
 */
export const MemoryServiceSettingsSchema = z.strictObject({
  descriptions: z.array(MemoryServiceDescriptionSchema).max(20),
  services: z.array(MemoryServiceConfigSchema).max(MEMORY_SERVICE_MAX_SERVICES),
});
export type MemoryServiceSettings = z.infer<typeof MemoryServiceSettingsSchema>;

/**
 * Request union for the external memory settings channel. Every request is
 * authenticated by the host; selects always act on the host's active Profile.
 */
export const MemoryServiceSettingsRequestSchemas = {
  list: z.strictObject({}),
  save: z.strictObject({
    /** Absent creates; present edits that service and bumps its revision. */
    configId: z.uuidv4().optional(),
    draft: MemoryServiceDraftSchema,
  }),
  remove: z.strictObject({ configId: z.uuidv4() }),
  probe: MemoryServiceProbeRequestSchema,
  /** Explicit "grant memory access" to one Agent for one service. */
  bind: z.strictObject({
    agentInstanceId: AgentInstanceSlugSchema,
    configId: z.uuidv4(),
    access: z.enum(['read', 'read_write']),
    defaultWrite: z.boolean(),
  }),
  /** Cancel binding for one (Agent, service) pair; remote data is untouched. */
  unbind: z.strictObject({
    agentInstanceId: AgentInstanceSlugSchema,
    configId: z.uuidv4(),
  }),
} as const;

export type MemoryServiceSettingsOperation = keyof typeof MemoryServiceSettingsRequestSchemas;
export type MemoryServiceSettingsRequest<K extends MemoryServiceSettingsOperation> = z.infer<
  (typeof MemoryServiceSettingsRequestSchemas)[K]
>;

export const MemoryServiceSettingsResultSchemas = {
  list: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ok'), value: MemoryServiceSettingsSchema }),
    z.strictObject({ status: z.literal('unavailable') }),
  ]),
  save: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ok'), value: MemoryServiceConfigSchema }),
    z.strictObject({ status: z.literal('conflict') }),
    z.strictObject({ status: z.literal('unavailable') }),
  ]),
  remove: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ok'), value: z.null() }),
    z.strictObject({ status: z.literal('conflict') }),
    z.strictObject({ status: z.literal('unavailable') }),
  ]),
  probe: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ok'), value: MemoryServiceProbeSchema }),
    z.strictObject({ status: z.literal('unavailable') }),
  ]),
  bind: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ok'), value: MemoryBindingSummarySchema }),
    z.strictObject({ status: z.literal('unauthorized') }),
    z.strictObject({ status: z.literal('unavailable') }),
    z.strictObject({ status: z.literal('conflict') }),
  ]),
  unbind: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ok'), value: z.null() }),
    z.strictObject({ status: z.literal('unauthorized') }),
    z.strictObject({ status: z.literal('unavailable') }),
  ]),
} as const satisfies Record<MemoryServiceSettingsOperation, z.ZodType>;
export type MemoryServiceSettingsResult<K extends MemoryServiceSettingsOperation> = z.infer<
  (typeof MemoryServiceSettingsResultSchemas)[K]
>;

/** Deterministic endpoint label: scheme + host + optional port. No path/query. */
export function memoryServiceEndpointLabel(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return `${url.protocol}//${url.host}`;
  } catch {
    return '';
  }
}
