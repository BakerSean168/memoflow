import type { Result } from '@memoflow/transport-contracts/result';
import type { ExecutionContext } from '@memoflow/transport-contracts';
import type {
  ScheduledInvocationDiagnostic,
  ScheduledInvocationDiagnosticQuery,
} from '@memoflow/schedule-contracts';

/** Read-only internal/dev/ops diagnostics surface for canonical Scheduler invocations. */
export interface SchedulerApplicationPort {
  listInvocations(
    query: ScheduledInvocationDiagnosticQuery,
    ctx: ExecutionContext,
  ): Promise<Result<ScheduledInvocationDiagnostic[]>>;
  getInvocation(
    id: string,
    ctx: ExecutionContext,
  ): Promise<Result<ScheduledInvocationDiagnostic | null>>;
  listDueInvocations(ctx: ExecutionContext): Promise<Result<ScheduledInvocationDiagnostic[]>>;
}
