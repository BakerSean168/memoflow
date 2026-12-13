import { z } from 'zod';
import { ProfileImportRequestSchema } from './profile-import';

export const PROFILE_IMPORT_SYNC_MAX_BYTES = 200_000;
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const Revision = z.string().regex(/^(0|[1-9]\d{0,18})$/);
const RowKey = z.string().min(1).max(512);

/** Tables written by desktop portable owners; infrastructure and local-only facts are not insertable. */
export const ProfileImportSyncTableSchema = z.enum([
  'labels',
  'goals',
  'key_results',
  'goal_records',
  'goal_contribution_retractions',
  'goal_reviews',
  'key_result_weight_snapshots',
  'goal_labels',
  'task_plans',
  'task_occurrences',
  'task_plan_history',
  'task_labels',
  'schedules',
  'routine_definitions',
  'routine_profiles',
  'routine_profile_memberships',
  'routine_protocol_definitions',
  'routine_protocol_sessions',
  'routine_occurrences',
  'routine_interactions',
  'notifications',
  'notification_interactions',
  'ai_conversations',
]);

export const ProfileImportSyncOperationSchema = z.strictObject({
  op: z.literal('PUT'),
  type: ProfileImportSyncTableSchema,
  id: RowKey,
  data: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), z.json()),
});

export const ProfileImportSyncRequestSchema = z.strictObject({
  profileImport: z.strictObject({
    protocolVersion: z.literal(1),
    batchId: ProfileImportRequestSchema.shape.requestId,
    expectedRevision: Revision,
    sourceDigest: Digest,
  }),
  transactions: z.tuple([
    z.strictObject({ ops: z.array(ProfileImportSyncOperationSchema).min(1).max(1000) }),
  ]),
});

/** An acceptance receipt does not imply desktop has downloaded or verified the batch. */
export const ProfileImportSyncReceiptSchema = z.strictObject({
  protocolVersion: z.literal(1),
  batchId: ProfileImportRequestSchema.shape.requestId,
  expectedRevision: Revision,
  acceptedRevision: Revision,
  sourceDigest: Digest,
  operationsDigest: Digest,
  operationCount: z.number().int().positive(),
});

export type ProfileImportSyncRequest = z.infer<typeof ProfileImportSyncRequestSchema>;
export type ProfileImportSyncOperation = z.infer<typeof ProfileImportSyncOperationSchema>;
export type ProfileImportSyncReceipt = z.infer<typeof ProfileImportSyncReceiptSchema>;

export type ProfileImportSyncReadbackKey = Omit<
  ProfileImportSyncReceipt,
  'protocolVersion' | 'acceptedRevision'
>;

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Hash these bytes on each host; object property order is not an edit. */
export function canonicalProfileImportSyncOperations(
  ops: readonly ProfileImportSyncOperation[],
): string {
  return stableJson(ops);
}
