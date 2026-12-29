import { z } from 'zod';

/** Desktop memory/lifecycle strategy, persisted device-locally. */
export const MemoryPolicySchema = z.enum(['performance', 'balanced', 'memory-saver']);
export type MemoryPolicy = z.infer<typeof MemoryPolicySchema>;

export const DEFAULT_MEMORY_POLICY: MemoryPolicy = 'balanced';

export interface MemoryPolicyTimings {
  /** Idle delay before an unused T3 providers/tools page is released. 0 disables. */
  reclaimSettingsMs: number;
  /** Idle delay before an unused T3 chat page is released. 0 disables. */
  reclaimChatMs: number;
  /** Hidden-to-tray delay before the main window is released. 0 disables. */
  traySleepMs: number;
  /** Idle delay before this Profile's built-in T3 service sleeps. 0 keeps it resident. */
  t3ServiceSleepMs: number;
}

/** Experimental starting points; tune with packaged measurements. */
export const MEMORY_POLICY_TIMINGS: Record<MemoryPolicy, MemoryPolicyTimings> = {
  performance: { reclaimSettingsMs: 0, reclaimChatMs: 0, traySleepMs: 0, t3ServiceSleepMs: 0 },
  balanced: {
    reclaimSettingsMs: 60_000,
    reclaimChatMs: 15 * 60_000,
    traySleepMs: 15 * 60_000,
    t3ServiceSleepMs: 0,
  },
  'memory-saver': {
    reclaimSettingsMs: 30_000,
    reclaimChatMs: 5 * 60_000,
    traySleepMs: 5 * 60_000,
    // Experimental: validate with packaged measurements before enabling by default.
    t3ServiceSleepMs: 15 * 60_000,
  },
};

export function resolveMemoryPolicyTimings(policy: MemoryPolicy): MemoryPolicyTimings {
  return { ...MEMORY_POLICY_TIMINGS[policy] };
}

export const DesktopPerformanceSnapshotSchema = z.object({
  memoryPolicy: MemoryPolicySchema,
  timings: z.object({
    reclaimSettingsMs: z.number().int().nonnegative(),
    reclaimChatMs: z.number().int().nonnegative(),
    traySleepMs: z.number().int().nonnegative(),
    t3ServiceSleepMs: z.number().int().nonnegative(),
  }),
});
export type DesktopPerformanceSnapshot = z.infer<typeof DesktopPerformanceSnapshotSchema>;

export const DesktopPerformancePatchSchema = z
  .object({ memoryPolicy: MemoryPolicySchema.optional() })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0);
export type DesktopPerformancePatch = z.infer<typeof DesktopPerformancePatchSchema>;

export const DesktopPerformanceUpdateSchema = z.object({
  success: z.boolean(),
  snapshot: DesktopPerformanceSnapshotSchema,
});
export type DesktopPerformanceUpdate = z.infer<typeof DesktopPerformanceUpdateSchema>;

export const DesktopPerformanceChannels = {
  GET: 'desktop:performance:get',
  UPDATE: 'desktop:performance:update',
  CHANGED: 'desktop:performance:changed',
} as const;
