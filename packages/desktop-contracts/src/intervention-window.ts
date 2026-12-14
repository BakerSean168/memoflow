import { z } from 'zod';

export type InterventionWindowState = 'Gentle' | 'Grace' | 'Guided';

export interface InterventionWindowProjection {
  readonly identityId: string;
  readonly routineId: string;
  readonly occurrenceKey: string;
  readonly state: InterventionWindowState;
  readonly version: number;
  readonly dueAt: number;
  readonly phaseEnteredAt: number;
  readonly phaseDeadline: number | null;
  readonly remainingMs: number | null;
}

const interventionCommandTarget = {
  occurrenceKey: z.string().min(1),
  version: z.number().int().positive(),
} as const;

export const InterventionWindowCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('complete'), ...interventionCommandTarget }).strict(),
  z
    .object({
      action: z.literal('snooze'),
      durationMs: z.number().finite().positive(),
      ...interventionCommandTarget,
    })
    .strict(),
  z.object({ action: z.literal('dismiss'), ...interventionCommandTarget }).strict(),
]);

export type InterventionWindowCommand = z.infer<typeof InterventionWindowCommandSchema>;
