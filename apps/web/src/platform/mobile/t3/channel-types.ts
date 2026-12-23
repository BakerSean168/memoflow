/**
 * Shared read-only types for the mobile T3 RPC channel (#1690 C-a-2).
 *
 * This slice only carries what the thread/shell subscriptions need: a filtered
 * thread list, the selected thread's projection, and the channel lifecycle
 * states. No write/approval/command dispatch surface is declared here — C-a-3
 * owns that after the C2 gate.
 */

/** Auth scope required by the RPC shell/thread subscriptions. */
export const MOBILE_T3_READ_SCOPE = 'orchestration:read' as const;
/** Auth scope required for the two whitelisted write commands (#1690 C-a-3a). */
export const MOBILE_T3_OPERATE_SCOPE = 'orchestration:operate' as const;

/** Lifecycle of one mobile T3 RPC channel instance. */
export type MobileT3ChannelState =
  | 'idle'
  | 'connecting'
  | 'online'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

/** Why a channel stop or failure happened. Messages are always secret-free. */
export type MobileT3ChannelErrorCode =
  | 'session-unavailable'
  | 'scope-missing'
  | 'connect-failed'
  | 'subscription-failed'
  | 'closed';

export interface MobileT3ChannelError {
  readonly code: MobileT3ChannelErrorCode;
  /** Fixed, redacted text. Never contains a ticket, access token or URL query. */
  readonly message: string;
}

/** Projection of one shell thread row used by the read-only thread list. */
export interface MobileT3ThreadSummary {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly status: string;
  readonly updatedAt: string | null;
  readonly branch: string | null;
}

/**
 * Read-only status of the selected thread subscription.
 */
export interface MobileT3SelectedThreadState {
  readonly threadId: string;
  readonly status: 'loading' | 'snapshot' | 'live' | 'closed';
  readonly sequence: number;
  readonly projection: unknown | null;
}

/** Immutable snapshot published to channel subscribers. */
export interface MobileT3ChannelSnapshot {
  readonly state: MobileT3ChannelState;
  readonly generation: number;
  readonly environmentId: string | null;
  readonly threads: readonly MobileT3ThreadSummary[];
  readonly threadsLoaded: boolean;
  readonly selectedThread: MobileT3SelectedThreadState | null;
  readonly error: MobileT3ChannelError | null;
}

/** Minimal read shape of a shell thread row (pinned contract compatible). */
export interface MobileT3ThreadShellLike {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly status: string;
  readonly updatedAt?: unknown;
  readonly branch?: unknown;
}

/** Minimal read shape of the shell snapshot (pinned contract compatible). */
export interface MobileT3ShellSnapshotLike {
  readonly snapshotSequence: number;
  readonly threads: ReadonlyArray<MobileT3ThreadShellLike>;
}

/** Stream item kinds the shell reducer consumes beyond the snapshot. */
export interface MobileT3ShellDeltaLike {
  readonly kind: string;
  readonly sequence?: number;
}

/**
 * Callback payload sent to channel listeners. `generation` lets a late frame
 * from a superseded connection be ignored by the consumer as well.
 */
export interface MobileT3ChannelEvent {
  readonly generation: number;
  readonly snapshot: MobileT3ChannelSnapshot;
}
