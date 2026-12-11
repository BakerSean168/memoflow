import type { Ymd } from '@memoflow/shared-primitives';
import {
  decodeIsoInstant,
  decodeNullableIsoInstant,
  encodeIsoInstant,
  encodeNullableIsoInstant,
} from '@memoflow/time';
import {
  TaskOccurrenceChecklistItemSchema,
  TaskOccurrenceResultSchema,
  TaskOccurrenceStatus,
  TaskTimingSchema,
} from '@memoflow/task-contracts';
import type { ImportanceLevel } from '@memoflow/shared-primitives';
import { IdentityId } from '@memoflow/utils/domain';
import { TaskOccurrence } from '../../../../domain/aggregates/task-occurrence';
import { TaskOccurrenceId } from '../../../../domain/value-objects/task-occurrence-id';
import { TaskPlanId } from '../../../../domain/value-objects/task-plan-id';
import { TaskOccurrenceScheduleSnapshot } from '../../../../domain/value-objects/task-occurrence-schedule-snapshot';

export interface PowerSyncTaskOccurrenceRow {
  id: string;
  plan_id: string;
  identity_id: string;
  occurrence_key: string;
  schedule_date: string;
  schedule_timing: string;
  importance_snapshot: string;
  status: string;
  actual_start_at: string | null;
  result: string | null;
  checklist_state: string;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export class PowerSyncTaskOccurrenceMapper {
  static toDomain(data: PowerSyncTaskOccurrenceRow): TaskOccurrence {
    return TaskOccurrence.load({
      id: TaskOccurrenceId.of(data.id),
      planId: TaskPlanId.of(data.plan_id),
      identityId: IdentityId.of(data.identity_id),
      occurrenceKey: data.occurrence_key,
      scheduleSnapshot: TaskOccurrenceScheduleSnapshot.create({
        date: data.schedule_date as Ymd,
        timing: TaskTimingSchema.parse(JSON.parse(data.schedule_timing)),
      }),
      importanceSnapshot: data.importance_snapshot as ImportanceLevel,
      status: data.status as TaskOccurrenceStatus,
      actualStartAt: decodeNullableIsoInstant(data.actual_start_at),
      result: data.result ? TaskOccurrenceResultSchema.parse(JSON.parse(data.result)) : null,
      checklistState: TaskOccurrenceChecklistItemSchema.array().parse(
        JSON.parse(data.checklist_state || '[]'),
      ),
      version: Number(data.version),
      createdAt: decodeIsoInstant(data.created_at),
      updatedAt: decodeIsoInstant(data.updated_at),
      deletedAt: decodeNullableIsoInstant(data.deleted_at),
    });
  }

  static toPersistence(occurrence: TaskOccurrence) {
    const dto = occurrence.toPersistenceState();
    return {
      id: String(dto.id),
      planId: String(dto.planId),
      identityId: String(dto.identityId),
      occurrenceKey: dto.occurrenceKey,
      scheduleDate: dto.scheduleSnapshot.date,
      scheduleTiming: JSON.stringify(dto.scheduleSnapshot.timing),
      importanceSnapshot: dto.importanceSnapshot,
      status: dto.status,
      actualStartAt: encodeNullableIsoInstant(dto.actualStartAt),
      result: dto.result ? JSON.stringify(dto.result) : null,
      checklistState: JSON.stringify(dto.checklistState),
      version: dto.version,
      createdAt: encodeIsoInstant(dto.createdAt),
      updatedAt: encodeIsoInstant(dto.updatedAt),
      deletedAt: encodeNullableIsoInstant(dto.deletedAt),
    };
  }
}
