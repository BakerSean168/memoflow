import { z } from 'zod';
import { MEMORY_MAX_TEXT_CHARS, ContextSectionSchema } from '../context';
import { AgentInstanceSlugSchema } from './local-agent.dto';

export const MEMORY_MAX_ITEMS = 12;
export const MEMORY_MAX_TTL_MS = 5 * 60_000;

// Only format is checked here. A host lookup must prove ownership, scope and freshness.
export const MemoryRefSchema = z
  .string()
  .regex(/^mem_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
export type MemoryRef = z.infer<typeof MemoryRefSchema>;
export const MemoryRefsSchema = z
  .array(MemoryRefSchema)
  .min(1)
  .max(MEMORY_MAX_ITEMS)
  .refine((refs) => new Set(refs).size === refs.length);

const sourceId = z
  .string()
  .max(120)
  .regex(/^[a-z0-9-]+(?:[.:][a-z0-9-]+)*$/u);
const displayName = z.string().trim().min(1).max(120);
const version = z.number().int().positive();
const text = z
  .string()
  .max(MEMORY_MAX_TEXT_CHARS)
  .refine((value) => value.trim().length > 0);
const agent = { agentInstanceId: AgentInstanceSlugSchema };
const conversation = { ...agent, conversationId: z.string().trim().min(1).max(512) };
const target = { bindingId: z.uuidv4(), bindingVersion: version };
// Epoch milliseconds. The host also checks the current clock on every use.
const validity = {
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
};
function validLifetime(value: { issuedAt: number; expiresAt: number }): boolean {
  const duration = value.expiresAt - value.issuedAt;
  return duration > 0 && duration <= MEMORY_MAX_TTL_MS;
}

/** Absence of an operation means unsupported. A source must support at least one read. */
export const MemoryCapabilitiesSchema = z
  .strictObject({
    search: z.literal(true).optional(),
    get: z.literal(true).optional(),
    remember: z.literal(true).optional(),
  })
  .refine((ops) => !!(ops.search || ops.get));
export type MemoryCapabilities = z.infer<typeof MemoryCapabilitiesSchema>;

export const MemorySourceDescriptorSchema = z.strictObject({
  sourceId,
  contractVersion: z.literal(1),
  displayName,
  kind: z.enum(['text', 'file', 'external']),
  capabilities: MemoryCapabilitiesSchema,
});
export type MemorySourceDescriptor = z.infer<typeof MemorySourceDescriptorSchema>;

// A grant is scoped to one Agent in the current Profile. No grant exists until an explicit bind.
const access = { access: z.enum(['read', 'read_write']), defaultWrite: z.boolean() };
function validAccess(value: { access: string; defaultWrite: boolean }): boolean {
  return !value.defaultWrite || value.access === 'read_write';
}
export const MemoryBindingSummarySchema = z
  .strictObject({
    ...target,
    ...agent,
    ...access,
    sourceId,
    displayName,
    state: z.enum(['active', 'unavailable', 'unauthorized']),
  })
  .refine(validAccess);
export type MemoryBindingSummary = z.infer<typeof MemoryBindingSummarySchema>;

/** Host-issued picker/connection grant. The host alone resolves paths, credentials and banks. */
export const MemorySelectionSchema = z
  .strictObject({
    selectionId: z.uuidv4(),
    displayName,
    ...validity,
  })
  .refine(validLifetime);
export type MemorySelection = z.infer<typeof MemorySelectionSchema>;

export const MemoryPreviewItemSchema = z.strictObject({
  ref: MemoryRefSchema,
  text,
  tokenCount: ContextSectionSchema.shape.tokenCount,
  truncated: z.boolean(),
});
export type MemoryPreviewItem = z.infer<typeof MemoryPreviewItemSchema>;
export const MemoryPreviewSchema = z
  .strictObject({
    ...conversation,
    ...target,
    ...validity,
    sourceId,
    items: z.array(MemoryPreviewItemSchema).max(MEMORY_MAX_ITEMS),
  })
  .refine(validLifetime)
  .refine(({ items }) => new Set(items.map((item) => item.ref)).size === items.length);
export type MemoryPreview = z.infer<typeof MemoryPreviewSchema>;

/** draftId identifies one immutable snapshot including the destination and host-only revision. */
const confirmation = { ...conversation, ...target, draftId: z.uuidv4() };
export const MemoryWriteDraftSchema = z
  .strictObject({
    ...confirmation,
    ...validity,
    sourceId,
    displayName,
    text,
    scope: z.literal('profile'),
    accessibleAgentInstanceIds: z.array(AgentInstanceSlugSchema).min(1).max(100),
  })
  .refine(validLifetime)
  .refine((draft) => draft.accessibleAgentInstanceIds.includes(draft.agentInstanceId));
export type MemoryWriteDraft = z.infer<typeof MemoryWriteDraftSchema>;

export const MemoryFailureSchema = z.strictObject({
  status: z.enum([
    'unavailable',
    'unauthorized',
    'expired',
    'conflict',
    'cancelled',
    'timeout',
    'failed',
  ]),
});
export type MemoryFailure = z.infer<typeof MemoryFailureSchema>;
/** After dispatch an ambiguous outcome is unknown. Never retry or switch targets automatically. */
export const MemoryWriteResultSchema = z.union([
  z.strictObject({ status: z.literal('saved'), sourceId, ...target }),
  z.strictObject({ status: z.literal('unknown') }),
  MemoryFailureSchema,
]);
export type MemoryWriteResult = z.infer<typeof MemoryWriteResultSchema>;

const preview = { ...conversation, ...target };
/** Selectors are untrusted. Verify them against the authenticated sender before any operation. */
export const MemoryRequestSchemas = {
  // Lists sources and grants for exactly one Agent in the active Profile.
  discover: z.strictObject(agent),
  select: z.strictObject({ ...agent, sourceId }),
  bind: z
    .strictObject({
      ...agent,
      ...access,
      sourceId,
      input: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('text'), text }),
        z.strictObject({ kind: z.literal('selection'), selectionId: z.uuidv4() }),
        z.strictObject({ kind: z.literal('existing'), ...target }),
      ]),
    })
    .refine(validAccess),
  revoke: z.strictObject({ ...agent, ...target }),
  // Send only after user consent to the displayed destination and exact query.
  preview: z.discriminatedUnion('operation', [
    z.strictObject({
      ...preview,
      operation: z.literal('search'),
      query: z.string().trim().min(1).max(2000),
    }),
    z.strictObject({ ...preview, operation: z.literal('get') }),
  ]),
  prepare: z.strictObject({ ...preview, text }),
  confirm: z.strictObject(confirmation),
  cancel: z.strictObject(confirmation),
};

function result<T extends z.ZodType>(schema: T) {
  return z.union([z.strictObject({ status: z.literal('ok'), value: schema }), MemoryFailureSchema]);
}
export const MemoryResultSchemas = {
  discover: result(
    z.strictObject({
      sources: z.array(MemorySourceDescriptorSchema).max(100),
      bindings: z
        .array(MemoryBindingSummarySchema)
        .max(100)
        .refine((bindings) => bindings.filter((binding) => binding.defaultWrite).length <= 1),
    }),
  ),
  select: result(MemorySelectionSchema),
  bind: result(MemoryBindingSummarySchema),
  revoke: result(z.null()),
  preview: result(MemoryPreviewSchema),
  prepare: result(MemoryWriteDraftSchema),
  confirm: MemoryWriteResultSchema,
  cancel: result(z.null()),
} satisfies Record<keyof typeof MemoryRequestSchemas, z.ZodType>;

export type MemoryOperation = keyof typeof MemoryRequestSchemas;
export type MemoryRequest<K extends MemoryOperation> = z.infer<(typeof MemoryRequestSchemas)[K]>;
export type MemoryResult<K extends MemoryOperation> = z.infer<(typeof MemoryResultSchemas)[K]>;

/** One entry per selection, in order. Only public catalog IDs may identify a source.
 * A missing ID means the host could not safely identify the source. Never include excerpts,
 * private filenames, references, grant IDs or provider error strings. */
const receiptItem = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('assembled'), sourceId, truncated: z.boolean() }),
  z.strictObject({ status: z.literal('delivered'), sourceId, truncated: z.boolean() }),
  z.strictObject({
    status: z.literal('omitted'),
    sourceId: sourceId.optional(),
    reason: MemoryFailureSchema.shape.status.or(z.enum(['budget', 'send_failed'])),
  }),
]);
export const MemoryDeliveryReceiptSchema = z
  .strictObject({
    status: z.enum(['assembled', 'delivered', 'partial', 'not_delivered']),
    items: z.array(receiptItem).min(1).max(MEMORY_MAX_ITEMS),
  })
  .refine(({ status, items }) => {
    if (status === 'assembled')
      return (
        items.some((item) => item.status === 'assembled') &&
        items.every((item) => item.status !== 'delivered')
      );
    if (items.some((item) => item.status === 'assembled')) return false;
    const delivered = items.filter((item) => item.status === 'delivered').length;
    if (!delivered) return status === 'not_delivered';
    return status === (delivered === items.length ? 'delivered' : 'partial');
  });
export type MemoryDeliveryReceipt = z.infer<typeof MemoryDeliveryReceiptSchema>;
