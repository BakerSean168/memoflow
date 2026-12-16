import type { MemoryOperation, MemoryRequest, MemoryResult } from '@memoflow/ai-contracts';

/** Pass cancellation locally to the transport. Only the validated request crosses IPC. */
export type MemoryClient = {
  [K in MemoryOperation]: (
    request: MemoryRequest<K>,
    signal?: AbortSignal,
  ) => Promise<MemoryResult<K>>;
};
