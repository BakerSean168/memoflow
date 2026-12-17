import { z } from 'zod';
import {
  MemoryBindingSummarySchema,
  type MemoryBindingSummary,
  type MemoryFailure,
  type MemorySourceDescriptor,
} from '@memoflow/ai-contracts';
import type { MemoryCallContext, MemoryProviderPort } from '../application/ports/memory.port';

export type MemoryOwner = Pick<MemoryCallContext, 'profileId' | 'identityId'>;

export const MemoryBindingRecordSchema = z
  .strictObject({
    ...MemoryBindingSummarySchema.shape,
    agentKey: z.string().min(1).max(512).optional(),
    destinationRef: z.string().trim().min(1).max(4096),
    grantKey: z.string().trim().min(1).max(512),
  })
  .omit({ state: true })
  .refine((row) => !row.defaultWrite || row.access === 'read_write');
export type MemoryBindingRecord = z.infer<typeof MemoryBindingRecordSchema>;

export interface MemoryBindingStore {
  load(owner: MemoryOwner): Promise<readonly MemoryBindingRecord[]>;
  /** Publish atomically only if still authorized at commit. One writer per owner. */
  save(
    owner: MemoryOwner,
    records: readonly MemoryBindingRecord[],
    check: () => void,
  ): Promise<void>;
}

export type MemoryDestination =
  | MemoryFailure
  | {
      status: 'ok';
      /** Stable host-only lookup key for exactly one destination, including its bank.
       * Never a secret or the text itself. Re-selecting the same target returns the same key. */
      destinationRef: string;
      displayName: string;
      access: MemoryBindingSummary['access'];
      /** Recheck a local choice before publishing it. Never persisted. */
      validate?(signal: AbortSignal): Promise<MemoryFailure | { status: 'ok' }>;
    };

export type StagedText = Pick<MemoryBindingRecord, 'destinationRef' | 'displayName' | 'access'> & {
  write(): Promise<void>;
  discard(): Promise<void>;
};

/** Trusted host adapters, scoped to the active Profile. Only the returned provider
 * receives reads/writes. Keep the descriptor and generation stable until invalidated. */
export interface MemorySource {
  readonly descriptor: MemorySourceDescriptor;
  /** Stable grant identity. Rotate on reinstall, destination remap or permission expansion. */
  readonly grantKey: string;
  /** Abort before disable, replacement or change to the effective authorization. */
  readonly generation: AbortSignal;
  select?(context: MemoryCallContext): Promise<MemoryDestination>;
  /** Staging allocates an id only. Create the file inside the binding commit. */
  stageText?(text: string): StagedText;
  open(
    destinationRef: string,
    signal: AbortSignal,
  ): MemoryProviderPort | Promise<MemoryProviderPort>;
}

export interface MemoryServiceOptions extends MemoryOwner {
  store: MemoryBindingStore;
  sources(): readonly MemorySource[];
  /** Synchronous host authorization, including sender, current Agent and conversation ownership. */
  isCurrent(context: MemoryCallContext, conversationId?: string): boolean;
  now?: () => number;
  timeoutMs?: number;
}
