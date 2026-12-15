import { BusinessDataOwnerSchema } from '@memoflow/account-contracts';
import { createHash } from 'node:crypto';
import type { Prisma } from '@memoflow/database';
import { TaskPlanScheduleSchema } from '@memoflow/task-contracts';
import { CalendarEntryRangeSchema } from '@memoflow/schedule-contracts';
import { sanitizeConversationTitle } from '@memoflow/ai-contracts';
import { normalizeLabelColor, validateLabelName } from '@memoflow/label';
import { ZodError } from 'zod';
import {
  ProfileImportSyncReceiptSchema,
  canonicalProfileImportSyncOperations,
  type ProfileImportSyncOperation,
  type ProfileImportSyncReceipt,
  type ProfileImportSyncRequest,
} from '@memoflow/data-portability-contracts';
import { derivePrefixedId } from '@memoflow/utils/shared';
import { isPermanentDataError, isUniqueConstraintError } from '@memoflow/utils/errors';
import { normalizeCrudData } from './crud-normalization';
import { lockProfileImportAccountRevision } from './profile-import-account-revision';
import { ROW_VERSION_GUARDED_TABLES } from './row-version-guard';

export class ProfileImportSyncError extends Error {
  constructor(
    readonly code:
      | 'TARGET_UNKNOWN'
      | 'TARGET_CHANGED'
      | 'TARGET_NOT_EMPTY'
      | 'IMPORT_REQUEST_CONFLICT'
      | 'INVALID_IMPORT_SYNC',
    message: string,
  ) {
    super(message);
  }
}

function invalid(message: string): never {
  throw new ProfileImportSyncError('INVALID_IMPORT_SYNC', message);
}

interface RevisionTransactionDatabase {
  $transaction<T>(
    callback: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { timeout: number },
  ): Promise<T>;
}

type Table = ProfileImportSyncOperation['type'];
type AppModels = {
  [K in keyof Prisma.TransactionClient]-?: Prisma.TransactionClient[K] extends {
    createMany: (...args: never[]) => unknown;
  }
    ? K
    : never;
}[keyof Prisma.TransactionClient];

const importTableModels = {
  labels: 'label',
  goals: 'goal',
  key_results: 'keyResult',
  goal_records: 'goalRecord',
  goal_contribution_retractions: 'goalContributionRetraction',
  goal_reviews: 'goalReview',
  key_result_weight_snapshots: 'keyResultWeightSnapshot',
  goal_labels: 'goalLabel',
  task_plans: 'taskPlan',
  task_occurrences: 'taskOccurrence',
  task_plan_history: 'taskPlanHistory',
  task_labels: 'taskLabel',
  schedules: 'schedule',
  routine_definitions: 'routineDefinition',
  routine_profiles: 'routineProfile',
  routine_profile_memberships: 'routineProfileMembership',
  routine_protocol_definitions: 'routineProtocolDefinition',
  routine_protocol_sessions: 'routineProtocolSession',
  routine_occurrences: 'routineOccurrence',
  routine_interactions: 'routineInteraction',
  notifications: 'notification',
  notification_interactions: 'notificationInteraction',
  ai_conversations: 'aiConversation',
} as const satisfies Record<Table, AppModels>;

type Link = readonly [column: string, target: Table, optional?: true];
const parentLinks: Partial<Record<Table, readonly Link[]>> = {
  key_results: [['goalId', 'goals']],
  goal_records: [['keyResultId', 'key_results']],
  goal_reviews: [['goalId', 'goals']],
  key_result_weight_snapshots: [
    ['goalId', 'goals'],
    ['keyResultId', 'key_results'],
  ],
  goal_labels: [
    ['goalId', 'goals'],
    ['labelId', 'labels'],
  ],
  task_plans: [
    ['goalId', 'goals', true],
    ['keyResultId', 'key_results', true],
  ],
  task_occurrences: [['planId', 'task_plans']],
  task_plan_history: [['planId', 'task_plans']],
  task_labels: [
    ['taskPlanId', 'task_plans'],
    ['labelId', 'labels'],
  ],
  routine_profile_memberships: [
    ['profileId', 'routine_profiles'],
    ['routineId', 'routine_definitions'],
  ],
  routine_protocol_sessions: [['protocolId', 'routine_protocol_definitions']],
  routine_occurrences: [['routineId', 'routine_definitions']],
  routine_interactions: [['routineId', 'routine_definitions']],
  notification_interactions: [['notificationId', 'notifications']],
};
const composite = new Set<Table>(['goal_labels', 'task_labels', 'routine_profile_memberships']);

interface CreateOnlyDelegate {
  createMany(args: {
    data: Record<string, unknown>;
    skipDuplicates: true;
  }): Promise<{ count: number }>;
}

function requireImportedParent(inserted: Map<Table, Set<string>>, target: Table, id: unknown) {
  if (typeof id !== 'string' || !inserted.get(target)?.has(id))
    invalid('Import rows may only reference a new parent in the same batch');
}

function dateEpoch(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  return typeof v === 'string' ? Date.parse(v) : NaN;
}

async function insertImportedRow(
  tx: Prisma.TransactionClient,
  identityId: string,
  op: ProfileImportSyncOperation,
  inserted: Map<Table, Set<string>>,
) {
  const r = normalizeCrudData(op.type, op.data);
  if (
    (r.identityId !== undefined && r.identityId !== identityId) ||
    (r.id !== undefined && r.id !== op.id)
  )
    invalid('Import row identity does not match the authenticated batch');
  if (r.desktopHistoric !== undefined) invalid('Notification history routing is server-owned');
  if (
    (r.version !== undefined || ROW_VERSION_GUARDED_TABLES.has(op.type)) &&
    (typeof r.version !== 'number' || !Number.isSafeInteger(r.version) || r.version < 1)
  )
    invalid('Invalid import row version');

  for (const [column, parent, optional] of parentLinks[op.type] ?? []) {
    if (!optional || r[column] != null) requireImportedParent(inserted, parent, r[column]);
  }
  if (op.type === 'labels') {
    if (typeof r.name !== 'string') invalid('Invalid imported label name');
    Object.assign(r, validateLabelName(r.name));
    r.color = normalizeLabelColor(r.color as string | null | undefined);
  }
  if (op.type === 'task_plans') {
    const value = typeof r.schedule === 'string' ? JSON.parse(r.schedule) : r.schedule;
    const parsed = TaskPlanScheduleSchema.safeParse(value);
    if (!parsed.success) invalid('Invalid imported Task schedule');
    r.schedule = parsed.data;
  }
  if (op.type === 'schedules') {
    const allDay = r.rangeKind === 'AllDay';
    const range = CalendarEntryRangeSchema.safeParse({
      kind: r.rangeKind,
      start: allDay ? r.allDayStart : dateEpoch(r.timedStart),
      end: allDay ? (r.allDayEnd ?? null) : r.timedEnd == null ? null : dateEpoch(r.timedEnd),
    });
    if (
      !range.success ||
      (allDay && (r.timedStart != null || r.timedEnd != null)) ||
      (!allDay && (r.allDayStart != null || r.allDayEnd != null))
    )
      invalid('Invalid imported Calendar range');
  }
  if (op.type === 'ai_conversations') {
    const name = typeof r.name === 'string' ? sanitizeConversationTitle(r.name) : '';
    if (!name) invalid('Invalid imported conversation title');
    r.name = name;
  }
  if (op.type === 'notifications' && r.relatedEntityId != null) {
    const kind = r.relatedEntityType;
    const parent =
      kind === 'Goal'
        ? 'goals'
        : kind === 'TaskOccurrence'
          ? 'task_occurrences'
          : kind === 'Routine'
            ? 'routine_definitions'
            : kind === 'Schedule'
              ? 'schedules'
              : null;
    if (!parent) invalid('Unsupported imported Notification reference');
    requireImportedParent(inserted, parent, r.relatedEntityId);
  }

  // One-row createMany gives insert-only natural key semantics and accepts
  // scalar payloads only. Never route through generic upsert/retry/isolation.
  const model = tx[importTableModels[op.type]] as unknown as CreateOnlyDelegate;
  if (!model?.createMany) invalid('Owner has no conditional sync capability');
  r.identityId = identityId;
  if (composite.has(op.type)) delete r.id;
  else r.id = op.id;
  const result = await model.createMany({ data: r, skipDuplicates: true });
  if (result.count !== 1)
    throw new ProfileImportSyncError(
      'TARGET_CHANGED',
      'An import row or natural key already exists',
    );
  const ids = inserted.get(op.type) ?? new Set<string>();
  ids.add(op.id);
  inserted.set(op.type, ids);
}

export async function executeConditionalProfileImport(
  db: RevisionTransactionDatabase,
  identityId: string,
  input: ProfileImportSyncRequest,
): Promise<ProfileImportSyncReceipt> {
  const meta = input.profileImport;
  const ops = input.transactions[0].ops;
  const digest = createHash('sha256')
    .update(canonicalProfileImportSyncOperations(ops))
    .digest('hex');
  try {
    return await db.$transaction(
      async (tx) => {
        const revision = await lockProfileImportAccountRevision(tx, identityId);
        if (revision === null)
          throw new ProfileImportSyncError('TARGET_UNKNOWN', 'Account revision is not proved');

        const prior = await tx.profileImportSyncReceipt.findUnique({
          where: { identityId_batchId: { identityId, batchId: meta.batchId } },
        });
        if (prior) {
          if (
            prior.protocolVersion !== meta.protocolVersion ||
            prior.sourceDigest !== meta.sourceDigest ||
            prior.operationsDigest !== digest ||
            prior.expectedRevision.toString() !== meta.expectedRevision
          ) {
            throw new ProfileImportSyncError(
              'IMPORT_REQUEST_CONFLICT',
              'Import batch id was used with different content',
            );
          }
          return toReceipt(prior);
        }
        if (revision !== meta.expectedRevision)
          throw new ProfileImportSyncError(
            'TARGET_CHANGED',
            'Account revision changed before upload',
          );

        const owners = await tx.profileImportOwnerPresence.findMany({
          where: { identityId },
          select: { owner: true, coverageVersion: true, present: true },
        });
        const observed = new Map(owners.map((row) => [row.owner, row]));
        if (
          observed.size !== BusinessDataOwnerSchema.options.length ||
          BusinessDataOwnerSchema.options.some(
            (owner) => observed.get(owner)?.coverageVersion !== 1,
          )
        )
          throw new ProfileImportSyncError('TARGET_UNKNOWN', 'Account contents are not proved');
        if (owners.some((owner) => owner.present))
          throw new ProfileImportSyncError(
            'TARGET_NOT_EMPTY',
            'The target already has business data',
          );

        const inserted = new Map<Table, Set<string>>();
        for (const op of ops) await insertImportedRow(tx, identityId, op, inserted);
        const after = await tx.profileImportAccountRevision.findUniqueOrThrow({
          where: { id: identityId },
        });
        if (after.coverageVersion !== 1 || after.revision <= BigInt(revision))
          throw new ProfileImportSyncError(
            'TARGET_UNKNOWN',
            'Import writes did not establish a new account revision',
          );

        return toReceipt(
          await tx.profileImportSyncReceipt.create({
            data: {
              id: derivePrefixedId('ProfileImportSyncReceipt', [identityId, meta.batchId]),
              identityId,
              ...meta,
              expectedRevision: BigInt(meta.expectedRevision),
              acceptedRevision: after.revision,
              operationsDigest: digest,
              operationCount: ops.length,
            },
          }),
        );
      },
      { timeout: 30_000 },
    );
  } catch (error) {
    if (isUniqueConstraintError(error))
      throw new ProfileImportSyncError(
        'TARGET_CHANGED',
        'An import row or natural key already exists',
      );
    if (
      isPermanentDataError(error) ||
      (error instanceof Error && error.name === 'PrismaClientValidationError') ||
      error instanceof SyntaxError ||
      error instanceof TypeError ||
      error instanceof ZodError
    )
      invalid('Invalid owner data; no import rows were accepted');
    throw error;
  }
}

function toReceipt(row: {
  batchId: string;
  protocolVersion: number;
  sourceDigest: string;
  operationsDigest: string;
  expectedRevision: bigint;
  acceptedRevision: bigint;
  operationCount: number;
}): ProfileImportSyncReceipt {
  return ProfileImportSyncReceiptSchema.parse({
    protocolVersion: row.protocolVersion,
    batchId: row.batchId,
    sourceDigest: row.sourceDigest,
    operationsDigest: row.operationsDigest,
    operationCount: row.operationCount,
    expectedRevision: row.expectedRevision.toString(),
    acceptedRevision: row.acceptedRevision.toString(),
  });
}
