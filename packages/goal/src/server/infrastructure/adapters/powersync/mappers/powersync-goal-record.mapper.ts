import { GoalRecord } from '../../../../domain';
import { GoalRecordId, KeyResultId } from '../../../../domain';
import { IdentityId } from '@memoflow/utils/domain';
import { decodeIsoInstant } from '@memoflow/time';

function requiredMs(value: string | null | undefined): number {
  if (value == null) {
    throw new TypeError('GoalRecord persistence row is missing required timestamp');
  }
  return decodeIsoInstant(value);
}

export class PowerSyncGoalRecordMapper {
  static toDomain(row: Record<string, unknown>): GoalRecord {
    return GoalRecord.load({
      id: GoalRecordId.of(String(row.id)),
      keyResultId: KeyResultId.of(String(row.key_result_id)),
      identityId: IdentityId.of(String(row.identity_id)),
      goalId: row.goal_id ? String(row.goal_id) : null,
      value: Number(row.value ?? 0),
      authorship: row.authorship as GoalRecord['authorship'],
      note: row.note ? String(row.note) : null,
      sourceType: row.source_type ? (String(row.source_type) as GoalRecord['sourceType']) : null,
      sourceId: row.source_id ? String(row.source_id) : null,
      sourceVersion: row.source_version == null ? null : Number(row.source_version),
      retractedAt: row.retracted_at ? requiredMs(String(row.retracted_at)) : null,
      recordedAt: requiredMs(row.recorded_at ? String(row.recorded_at) : null),
      createdAt: requiredMs(row.created_at ? String(row.created_at) : null),
      updatedAt: requiredMs(row.updated_at ? String(row.updated_at) : null),
    });
  }
}
