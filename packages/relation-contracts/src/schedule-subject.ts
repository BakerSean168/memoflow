import { z } from 'zod';

/**
 * A Calendar Schedule entry is an explicit relation subject/object.
 * Its id is the Calendar Schedule primary key; the relation store keeps it
 * verbatim in the subject/object id columns, so no cross-domain import is needed.
 */
export const ScheduleSubjectRefSchema = z
  .object({ type: z.literal('schedule'), id: z.string().min(1) })
  .strict();
