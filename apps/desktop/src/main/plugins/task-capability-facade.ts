import { CreateTaskPlanSchema, type CreateTaskPlanReq } from '@memoflow/task-contracts';
import { BusinessCapabilityError } from './business-capability-catalog';

/** A proposal is returned to the host confirmation flow; it never writes a Task. */
export function createTaskCapabilityFacade() {
  return Object.freeze({
    async propose(input: CreateTaskPlanReq): Promise<CreateTaskPlanReq> {
      const result = CreateTaskPlanSchema.safeParse(input);
      if (!result.success) throw new BusinessCapabilityError('INVALID_INPUT', result.error.message);
      return result.data;
    },
  });
}
