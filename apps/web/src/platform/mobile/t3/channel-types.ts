/**
 * Shared channel types for the mobile T3 RPC channel (#1690 C-a-2 / C-a-3b).
 *
 * C-a-2 carried the read subscription types: filtered thread list, selected
 * thread projection and channel lifecycle states. C-a-3b adds the two
 * whitelisted write commands (message send + approval response), their fixed
 * error codes and the pending-approval projection derived from the single
 * pinned-client reducer (`derivePendingThreadRequests`).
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
  | 'closed'
  | 'client-unavailable';

/**
 * Stable, UI-facing error codes for phone writes (#1690 C-a-3b). Pages switch
 * on `code` and translate through `MOBILE_T3_ACTION_ERROR_I18N_KEYS`; raw
 * `Error.message`, response bodies and connection strings are never exposed.
 */
export type MobileT3ActionErrorCode =
  | 'desktop-offline'
  | 'authorization-invalid'
  | 'permission-insufficient'
  | 'send-failed'
  | 'result-unknown'
  | 'approval-already-handled'
  | 'approval-expired';

/** Fixed Chinese copy per action error code (also mirrored by i18n keys). */
export const MOBILE_T3_ACTION_ERROR_MESSAGES: Readonly<Record<MobileT3ActionErrorCode, string>> = {
  'desktop-offline': '桌面端暂时无法连接，请检查电脑和局域网。',
  'authorization-invalid': '配对已失效，请重新连接桌面端。',
  'permission-insufficient': '当前配对仅支持查看，请重新配对。',
  'send-failed': '消息发送失败，草稿已保留。',
  'result-unknown': '正在确认发送结果，请稍候。',
  'approval-already-handled': '此请求已在其他设备处理。',
  'approval-expired': '此请求已失效。',
};

/** Stable translation keys for the action errors (app-vue i18n contract). */
export const MOBILE_T3_ACTION_ERROR_I18N_KEYS: Readonly<Record<MobileT3ActionErrorCode, string>> = {
  'desktop-offline': 'shell.mobile.t3.actionError.desktopOffline',
  'authorization-invalid': 'shell.mobile.t3.actionError.authorizationInvalid',
  'permission-insufficient': 'shell.mobile.t3.actionError.permissionInsufficient',
  'send-failed': 'shell.mobile.t3.actionError.sendFailed',
  'result-unknown': 'shell.mobile.t3.actionError.resultUnknown',
  'approval-already-handled': 'shell.mobile.t3.actionError.approvalAlreadyHandled',
  'approval-expired': 'shell.mobile.t3.actionError.approvalExpired',
};

/** Fixed user-input copy: user_input is never disguised as a tool approval. */
export const MOBILE_T3_USER_INPUT_DESKTOP_HINT = '请在桌面端继续处理';

/** Error envelope published by channel write methods. Never carries raw transport text. */
export interface MobileT3ActionError {
  readonly code: MobileT3ActionErrorCode;
  readonly message: string;
  readonly i18nKey: string;
}

export function createMobileT3ActionError(code: MobileT3ActionErrorCode): MobileT3ActionError {
  return {
    code,
    message: MOBILE_T3_ACTION_ERROR_MESSAGES[code],
    i18nKey: MOBILE_T3_ACTION_ERROR_I18N_KEYS[code],
  };
}

/** One pending approval projected from the thread projection (single source). */
export interface MobileT3PendingApproval {
  readonly requestId: string;
  readonly requestKind: string;
  readonly createdAt: string;
  readonly detail?: string;
  readonly reason?: string;
  readonly appName?: string;
  readonly responseCapability: 'live' | 'not_resumable';
  /** Phone exposes accept/decline only for live, real approval requests. */
  readonly canRespond: boolean;
}

/** One pending user-input request; never treated as a tool approval. */
export interface MobileT3PendingUserInput {
  readonly requestId: string;
  readonly createdAt: string;
  readonly responseCapability: 'live' | 'message' | 'not_resumable';
  /** Fixed desktop-only hint text (no on-phone answering in this slice). */
  readonly desktopHint: string;
}

/** Pending requests derived from the selected thread projection. */
export interface MobileT3PendingRequests {
  readonly approvals: readonly MobileT3PendingApproval[];
  readonly userInputs: readonly MobileT3PendingUserInput[];
}

/** Summary of the shell row's pending runtime request. */
export interface MobileT3ShellPendingRuntimeRequest {
  readonly id: string;
  readonly kind: string;
  readonly createdAt: string;
  readonly blocking?: boolean;
  readonly userOnly?: boolean;
}

/** Action (send or approval) outcome envelope (never throws raw transport errors). */
export type MobileT3ActionOutcome =
  | {
      readonly ok: true;
      readonly messageId: string;
      readonly commandId: string;
      readonly sequence: number;
    }
  | { readonly ok: false; readonly error: MobileT3ActionError; readonly retryable: boolean };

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
  /** Shell summary of a pending runtime request (approval/user input). */
  readonly pendingRuntimeRequest?: MobileT3ShellPendingRuntimeRequest | null;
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
  /** Pending approvals/user inputs derived from the selected thread projection. */
  readonly pendingRequests?: MobileT3PendingRequests;
  /** The last write action error; cleared on the next successful action/reconnect. */
  readonly lastActionError?: MobileT3ActionError | null;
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

export type MobileT3SendMessageResult = MobileT3ActionOutcome;
