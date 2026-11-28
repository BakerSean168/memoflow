import { z } from 'zod';

/**
 * Renderer-safe business sync projection (Issue #874, #1125).
 *
 * Mirrors the sanitized PowerSync health fields already used in main-process
 * diagnostics. Upload debt is a first-class part of the snapshot: a completed
 * download alone never reads as "synced" while CRUD rows still await upload.
 */
export const DesktopSyncPhaseSchema = z.enum([
  'idle',
  'connecting',
  'download_error',
  'connected',
  'synced',
  'pending',
  'upload_error',
]);
export type DesktopSyncPhaseDTO = z.infer<typeof DesktopSyncPhaseSchema>;

export const DesktopSyncErrorCategorySchema = z.enum([
  'network',
  'authorization',
  'validation',
  'server',
  'unknown',
]);
export type DesktopSyncErrorCategoryDTO = z.infer<typeof DesktopSyncErrorCategorySchema>;

export const DesktopSyncUploadStateSchema = z
  .object({
    /** Syncable CRUD rows still queued for upload. */
    pendingCount: z.number().int().nonnegative(),
    /** Epoch milliseconds of the last successful CRUD upload. */
    lastUploadedAt: z.number().int().nonnegative().nullable(),
    /** Epoch milliseconds of the last failed CRUD upload. */
    lastFailureAt: z.number().int().nonnegative().nullable(),
    failureCategory: DesktopSyncErrorCategorySchema.nullable(),
    /** Allowlisted transport/PowerSync code; never an error message. */
    failureCode: z.string().max(40).nullable(),
  })
  .strict();
export type DesktopSyncUploadStateDTO = z.infer<typeof DesktopSyncUploadStateSchema>;

export const DesktopBusinessSyncStateSchema = z
  .object({
    phase: DesktopSyncPhaseSchema,
    hasSynced: z.boolean(),
    /** Epoch milliseconds; null when the SDK has not completed a sync yet. */
    lastSyncedAt: z.number().int().nonnegative().nullable(),
    errorCategory: DesktopSyncErrorCategorySchema.nullable(),
    /** True while the business dataset has not reached a completed sync. */
    pending: z.boolean(),
    upload: DesktopSyncUploadStateSchema,
  })
  .strict();
export type DesktopBusinessSyncStateDTO = z.infer<typeof DesktopBusinessSyncStateSchema>;

export const DesktopProfileSyncFieldSchema = z.enum(['nickname', 'bio']);
export type DesktopProfileSyncFieldDTO = z.infer<typeof DesktopProfileSyncFieldSchema>;

export const DesktopProfilePendingFieldSchema = z
  .object({
    field: DesktopProfileSyncFieldSchema,
    value: z.string().max(1000),
  })
  .strict();
export type DesktopProfilePendingFieldDTO = z.infer<typeof DesktopProfilePendingFieldSchema>;

export const DesktopProfileSyncStateSchema = z
  .object({
    pendingFields: z.array(DesktopProfilePendingFieldSchema).max(2),
    lastSyncedAt: z.number().int().nonnegative().nullable(),
    failureCategory: DesktopSyncErrorCategorySchema.nullable(),
  })
  .strict();
export type DesktopProfileSyncStateDTO = z.infer<typeof DesktopProfileSyncStateSchema>;

/** Replayable renderer snapshot; GET_SNAPSHOT and STATE_CHANGED share this payload. */
export const DesktopSyncSnapshotSchema = z
  .object({
    business: DesktopBusinessSyncStateSchema,
    profile: DesktopProfileSyncStateSchema,
  })
  .strict();
export type DesktopSyncSnapshotDTO = z.infer<typeof DesktopSyncSnapshotSchema>;
