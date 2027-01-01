import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';

export interface LocalToolContext extends ExecutionContext {
  readonly connectionId: string;
  readonly conversationId: string;
  readonly runId: string;
  /** The user message that opened this run; Goal commits re-check it for unresolved ambiguity. */
  readonly goalIntent?: string;
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
  readonly writeScopes: readonly string[];
  executeAuthorized<T>(
    operationId: string,
    toolName: string,
    work: () => Promise<T>,
    options?: { gatewayOperation?: string; itemCount?: number },
  ): Promise<T>;
  authorize(scope: string, tx?: IElectronDatabaseTransaction): Promise<void>;
  track<T>(work: () => Promise<T>): Promise<T>;
}
