import type {
  MemoryCapabilities,
  MemoryContextSection,
  MemoryFailure,
  MemoryOperation,
  MemoryRef,
  MemoryRequest,
  MemoryResult,
} from '@memoflow/ai-contracts';

/** Authenticated by the host. Never construct from request selectors. */
export interface MemoryCallContext {
  readonly profileId: string;
  readonly identityId: string;
  readonly agentInstanceId: string;
  /** Host-only identity of this installation of an Agent. Slugs are reusable. */
  readonly agentKey?: string;
  /** Recheck live conversation ownership after an asynchronous write probe. */
  readonly verifyWriteScope?: () => Promise<boolean>;
  readonly signal: AbortSignal;
}

export interface MemoryTurnContext extends MemoryCallContext {
  readonly conversationId: string;
  readonly runId: string;
}

/**
 * Verify selectors and current grants before dispatch and before accepting results.
 * Revoke, rebind, Profile or provider generation changes invalidate pending selections,
 * previews and drafts. Confirm atomically consumes the exact draft and checks both
 * bindingVersion and the private destination revision. Editing requires a new prepare.
 */
export type MemoryServicePort = {
  [K in MemoryOperation]: (
    context: MemoryCallContext,
    request: MemoryRequest<K>,
  ) => Promise<MemoryResult<K>>;
};

export interface MemoryProviderItem {
  readonly id: string;
  readonly text: string;
  readonly truncated: boolean;
}

type ReadResult =
  | MemoryFailure
  | {
      status: 'ok';
      revision: string;
      items: readonly MemoryProviderItem[];
    };

interface ReadOptions {
  readonly signal: AbortSignal;
  readonly limit: number;
  readonly maxChars: number;
}

/**
 * One host-bound handle per destination. Paths, credentials and bank stay in the
 * adapter closure. The revision identifies the destination snapshot, including
 * external file edits. Probe again before delivery. Never forward host identity.
 */
export type MemoryProviderPort = {
  probe(signal: AbortSignal): Promise<
    | MemoryFailure
    | {
        status: 'ok';
        capabilities: MemoryCapabilities;
        revision: string;
      }
  >;
  /** Only after confirmation. Check expectedRevision at commit; ambiguous dispatch is unknown. */
  remember?(input: {
    signal: AbortSignal;
    text: string;
    expectedRevision: string;
    draftId: string;
  }): Promise<MemoryFailure | { status: 'saved'; revision: string } | { status: 'unknown' }>;
} & ({ search: SearchMemory; get?: GetMemory } | { get: GetMemory; search?: SearchMemory });

type GetMemory = (input: ReadOptions & { itemId?: string }) => Promise<ReadResult>;
type SearchMemory = (input: ReadOptions & { query: string }) => Promise<ReadResult>;

export type MemoryTurnItem =
  | { ref: MemoryRef; status: 'resolved'; section: MemoryContextSection }
  | { ref: MemoryRef; status: MemoryFailure['status'] };

/**
 * Return one outcome per selected ref in order. Pin the exact preview, binding
 * generation and revision to this run. Recheck immediately before driver dispatch,
 * including cancellation, expiry and scope. Omit failures without replacement.
 */
export interface MemoryTurnPort {
  resolve(
    context: MemoryTurnContext,
    refs: readonly MemoryRef[],
  ): Promise<readonly MemoryTurnItem[]>;
  revalidate(
    context: MemoryTurnContext,
    items: readonly MemoryTurnItem[],
  ): Promise<readonly MemoryTurnItem[]>;
}
