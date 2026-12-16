import { z } from 'zod';

/**
 * Versioned declarative context-source and memory contributions.
 *
 * A contribution is inert manifest metadata: it names stable IDs, a contract
 * version, display information, a host-only visibility and an operation →
 * declared-export mapping. It never grants capabilities by itself, and this
 * contract revision does not activate Agent tools or runtime discovery. M04
 * owns host-only resolution and isolation before any contribution is consumed.
 */

/** Contract version of `contributes.contextSources` and `contributes.memory`. */
export const PLUGIN_CONTRIBUTION_CONTRACT_VERSION = 1;

/** Only the host may call contribution exports; Agent visibility is not a valid scope. */
export const PLUGIN_CONTRIBUTION_VISIBILITIES = ['host'] as const;
export type PluginContributionVisibility = (typeof PLUGIN_CONTRIBUTION_VISIBILITIES)[number];

/** Read operations a context source may expose; at least one is required. */
export const PLUGIN_CONTEXT_SOURCE_OPERATIONS = ['search', 'get'] as const;
export type PluginContextSourceOperation = (typeof PLUGIN_CONTEXT_SOURCE_OPERATIONS)[number];

/** Memory exposes the same read operations plus an optional confirmed write. */
export const PLUGIN_MEMORY_OPERATIONS = ['search', 'get', 'remember'] as const;
export type PluginMemoryOperation = (typeof PLUGIN_MEMORY_OPERATIONS)[number];

// Public source IDs cross the AI wire unchanged. Keep plugin namespaces dotted.
const contributionId = z
  .string()
  .max(120)
  .regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/);
const displayName = z.string().trim().min(1).max(120);
const description = z.string().min(1).max(500);
const jsonSchema = z.record(z.string(), z.unknown());
const exportCapability = z
  .string()
  .min(1)
  .max(160)
  .regex(/^plugin\.[a-z0-9_.-]+$/);

/** One operation mapped to a declared export of the same plugin. */
export const PluginContributionOperationSchema = z
  .object({
    export: exportCapability,
    /** Optional declarative JSON Schema; the host never evaluates manifest code. */
    inputSchema: jsonSchema.optional(),
    outputSchema: jsonSchema.optional(),
  })
  .strict();
export type PluginContributionOperation = z.infer<typeof PluginContributionOperationSchema>;

const operationsShape = {
  search: PluginContributionOperationSchema.optional(),
  get: PluginContributionOperationSchema.optional(),
};
const memoryOperationsShape = {
  ...operationsShape,
  remember: PluginContributionOperationSchema.optional(),
};

type OperationMap = Record<string, PluginContributionOperation | undefined>;

function checkOperations(operations: OperationMap, ctx: z.RefinementCtx) {
  if (!operations.search && !operations.get) {
    ctx.addIssue({
      code: 'custom',
      path: ['operations'],
      message: 'Contribution requires a search or get operation',
    });
  }
  const seen = new Map<string, string>();
  for (const [name, operation] of Object.entries(operations)) {
    if (!operation) continue;
    const prior = seen.get(operation.export);
    if (prior) {
      ctx.addIssue({
        code: 'custom',
        path: ['operations', name, 'export'],
        message: `Conflicting contribution operation mapping: already mapped by ${prior}`,
      });
    } else {
      seen.set(operation.export, name);
    }
  }
}

const contributionBase = {
  id: contributionId,
  contractVersion: z.literal(PLUGIN_CONTRIBUTION_CONTRACT_VERSION),
  displayName,
  description: description.optional(),
  visibility: z.enum(PLUGIN_CONTRIBUTION_VISIBILITIES),
};

/** A read-only context source contributed by a plugin. */
export const PluginContextSourceContributionSchema = z
  .object({
    ...contributionBase,
    operations: z.object(operationsShape).strict(),
  })
  .strict()
  .superRefine((contribution, ctx) => checkOperations(contribution.operations, ctx));
export type PluginContextSourceContribution = z.infer<typeof PluginContextSourceContributionSchema>;

/** A memory source contributed by a plugin; `remember` is optional for read-only sources. */
export const PluginMemoryContributionSchema = z
  .object({
    ...contributionBase,
    operations: z.object(memoryOperationsShape).strict(),
  })
  .strict()
  .superRefine((contribution, ctx) => checkOperations(contribution.operations, ctx));
export type PluginMemoryContribution = z.infer<typeof PluginMemoryContributionSchema>;
