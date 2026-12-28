import { z } from 'zod';

/**
 * Memory usage categories exposed by `system:getMemoryUsage`.
 *
 * Diagnostics intentionally contain only process identity/rollup data: no page
 * content, command lines or credentials.
 */
export const MemoryProcessCategorySchema = z.enum([
  'main',
  'business-ui',
  't3-chat',
  't3-providers',
  't3-tools',
  'web-panel',
  'gpu',
  'services',
  'external-agent',
  'unclassified',
]);
export type MemoryProcessCategory = z.infer<typeof MemoryProcessCategorySchema>;

export const MemoryProcessMetricSchema = z.object({
  pid: z.number().int().positive(),
  category: MemoryProcessCategorySchema,
  /** Controlled role label, e.g. `main`, `t3-chat`, `t3-server`, `utility`. */
  role: z.string().min(1).max(96),
  workingSetBytes: z.number().int().nonnegative(),
  privateBytes: z.number().int().nonnegative().optional(),
  sharedBytes: z.number().int().nonnegative().optional(),
  source: z.enum(['electron', 'managed', 'os']),
});
export type MemoryProcessMetric = z.infer<typeof MemoryProcessMetricSchema>;

export const MemoryProcessCategorySummarySchema = z.object({
  category: MemoryProcessCategorySchema,
  count: z.number().int().nonnegative(),
  workingSetBytes: z.number().int().nonnegative(),
  privateBytes: z.number().int().nonnegative().optional(),
});
export type MemoryProcessCategorySummary = z.infer<typeof MemoryProcessCategorySummarySchema>;

export const ProcessMemorySnapshotSchema = z.object({
  sampledAt: z.string(),
  items: z.array(MemoryProcessMetricSchema),
  groups: z.array(MemoryProcessCategorySummarySchema),
  /** PIDs observed from Electron metrics that could not be attributed to a category. */
  unclassifiedPids: z.array(z.number().int().positive()),
});
export type ProcessMemorySnapshot = z.infer<typeof ProcessMemorySnapshotSchema>;

/**
 * `heapUsed`/`heapTotal`/`external`/`rss` keep their historical rounded-MB
 * semantics for the Electron main process. `processes` adds the on-demand
 * per-PID breakdown.
 */
export const MemoryUsageSchema = z.object({
  heapUsed: z.number(),
  heapTotal: z.number(),
  external: z.number(),
  rss: z.number(),
  processes: ProcessMemorySnapshotSchema,
});
export type MemoryUsage = z.infer<typeof MemoryUsageSchema>;
