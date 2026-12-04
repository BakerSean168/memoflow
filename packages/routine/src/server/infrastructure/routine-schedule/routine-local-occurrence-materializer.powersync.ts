import type { IElectronDatabase } from '@memoflow/desktop-contracts';
import type { NotificationRequestedWriterPort } from '@memoflow/notification-contracts';
import type { RoutineOccurrenceFact } from '../../domain/ports';
import { PowerSyncRoutineOccurrenceTruthStore } from '../routine-vnext/routine-occurrence-truth-store.powersync';
import {
  buildRoutineOccurrenceNotificationRequest,
  createRoutineOccurrenceNotificationWriter,
} from './routine-occurrence-notification-writer';

export interface RoutineLocalMaterializationInput {
  readonly identityId: string;
  readonly routineId: string;
  readonly occurrenceKey: string;
  readonly triggerKind: 'WallClock' | 'Elapsed';
  readonly scheduledFor: number;
  readonly dueAt: number;
  readonly sourceRevision: string | null;
  /** Distinct NotificationRequested identity for a snooze re-presentation. */
  readonly notificationOccurrenceKey?: string;
  readonly routineName: string;
  readonly routineDescription: string | null;
}

export interface RoutineLocalMaterializationResult {
  readonly occurrence: RoutineOccurrenceFact;
  readonly created: boolean;
  readonly notificationRequested: boolean;
}

/**
 * Atomically commits the local business occurrence and its durable
 * NotificationRequested intent in one write transaction. A crash between the
 * two cannot surface an occurrence without its notification intent, and a
 * replay of the same business key never creates a second occurrence.
 */
export interface RoutineLocalOccurrenceMaterializer {
  materialize(input: RoutineLocalMaterializationInput): Promise<RoutineLocalMaterializationResult>;
}

export function createRoutineLocalOccurrenceMaterializer(deps: {
  readonly db: IElectronDatabase;
  readonly notificationRequestedWriter: NotificationRequestedWriterPort;
}): RoutineLocalOccurrenceMaterializer {
  const writer = createRoutineOccurrenceNotificationWriter(deps.notificationRequestedWriter);
  return {
    materialize(input) {
      return deps.db.writeTransaction(async (tx) => {
        const store = new PowerSyncRoutineOccurrenceTruthStore(tx);
        const before = await store.findOccurrence({
          identityId: input.identityId,
          routineId: input.routineId,
          occurrenceKey: input.occurrenceKey,
        });
        const occurrence = await store.ensureOpenOccurrence({
          identityId: input.identityId,
          routineId: input.routineId,
          occurrenceKey: input.occurrenceKey,
          triggerKind: input.triggerKind,
          becameDueAt: input.dueAt,
          scheduledFor: input.scheduledFor,
          sourceRevision: input.sourceRevision,
        });
        // Terminal truth wins: a late due computation must never reopen or
        // re-notify an occurrence that was already completed/skipped.
        if (occurrence.resolutionState !== 'Open') {
          return { occurrence, created: false, notificationRequested: false };
        }
        await writer.enqueueRoutineOccurrenceRequested(
          buildRoutineOccurrenceNotificationRequest({
            identityId: input.identityId,
            routineId: input.routineId,
            occurrenceKey: input.occurrenceKey,
            ...(input.notificationOccurrenceKey
              ? { notificationOccurrenceKey: input.notificationOccurrenceKey }
              : {}),
            scheduledFor: input.dueAt,
            sourceRevision: input.sourceRevision,
            routineName: input.routineName,
            routineDescription: input.routineDescription,
          }),
          { transaction: { kind: 'routine-occurrence-transaction', client: tx } },
        );
        return { occurrence, created: before == null, notificationRequested: true };
      });
    },
  };
}
