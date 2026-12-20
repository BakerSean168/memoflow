import type { ExecutionContext } from '@memoflow/transport-contracts';
import type { IElectronDatabaseTransaction } from '@memoflow/desktop-contracts';

export interface LocalToolContext extends ExecutionContext {
  readonly connectionId: string;
  readonly conversationId: string;
  readonly runId: string;
  /** `run` for built-in Agent runs, `client` for persistent external MCP clients. */
  readonly origin: 'run' | 'client';
  /** The user message that opened this run; Goal commits re-check it for unresolved ambiguity. */
  readonly goalIntent?: string;
  readonly signal: AbortSignal;
  /** Stable for the grant; request signal above is recreated for every HTTP call. */
  readonly grantSignal: AbortSignal;
  readonly deadlineAt: number;
  readonly writeScopes: readonly string[];
  executeAuthorized<T>(operationId: string, toolName: string, work: () => Promise<T>): Promise<T>;
  authorize(scope: string, tx?: IElectronDatabaseTransaction): Promise<void>;
  track<T>(work: () => Promise<T>): Promise<T>;
}
