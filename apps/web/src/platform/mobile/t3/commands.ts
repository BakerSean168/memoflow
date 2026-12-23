/**
 * Mobile T3 write-command whitelist and builders (#1690 C-a-3b).
 *
 * The phone may only dispatch two fixed commands through the desktop LAN relay:
 *
 *   message.dispatch          (plain text only, attachments: [], no model/runtime overrides)
 *   runtime-request.respond   (accept | decline on a live pending approval; no answers/always/session)
 *
 * Every other command type, extra field, override field or non-whitelisted
 * decision is refused here with a fixed error code before it can reach the
 * pinned client or the relay. Calls never create projects, models, workspaces
 * or threads and never execute slash management commands.
 *
 * There is no generic RPC client on this surface: callers can only build the
 * two command shapes through the named functions.
 */
import { MOBILE_T3_OPERATE_SCOPE, MOBILE_T3_READ_SCOPE } from './channel-types';

/** Fixed RPC method used for the two whitelisted write commands. */
export const MOBILE_T3_DISPATCH_COMMAND_RPC = 'orchestration.dispatchCommand' as const;

export const MOBILE_T3_COMMAND_IDS = {
  messageDispatch: 'message.dispatch',
  runtimeRequestRespond: 'runtime-request.respond',
} as const;

export type MobileT3CommandKind =
  (typeof MOBILE_T3_COMMAND_IDS)[keyof typeof MOBILE_T3_COMMAND_IDS];

/** Exact field sets allowed on each whitelisted command. */
export const MOBILE_T3_COMMAND_ALLOWED_FIELDS = {
  'message.dispatch': [
    'type',
    'commandId',
    'threadId',
    'messageId',
    'text',
    'attachments',
    'dispatchMode',
  ],
  'runtime-request.respond': ['type', 'commandId', 'threadId', 'requestId', 'decision'],
} as const;

export type MobileT3ApprovalDecision = 'accept' | 'decline';

/** Decisions the phone may submit; acceptAlways / acceptForSession are never allowed. */
export const MOBILE_T3_ALLOWED_APPROVAL_DECISIONS: readonly MobileT3ApprovalDecision[] = [
  'accept',
  'decline',
];

export type MobileT3MessageDispatchMode =
  | { readonly type: 'start_immediately' }
  | { readonly type: 'queue_after_active' };

export interface MobileT3MessageDispatchCommand {
  readonly type: 'message.dispatch';
  readonly commandId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly text: string;
  readonly attachments: readonly [];
  readonly dispatchMode: MobileT3MessageDispatchMode;
}

export interface MobileT3RuntimeRequestRespondCommand {
  readonly type: 'runtime-request.respond';
  readonly commandId: string;
  readonly threadId: string;
  readonly requestId: string;
  readonly decision: MobileT3ApprovalDecision;
}

export type MobileT3WhitelistedCommand =
  | MobileT3MessageDispatchCommand
  | MobileT3RuntimeRequestRespondCommand;

export type MobileT3CommandValidationErrorCode =
  | 'command-not-allowed'
  | 'invalid-field'
  | 'invalid-thread-id'
  | 'invalid-message-id'
  | 'invalid-request-id'
  | 'invalid-command-id'
  | 'empty-text'
  | 'invalid-attachments'
  | 'invalid-dispatch-mode'
  | 'invalid-decision';

const COMMAND_ERROR_MESSAGES: Record<MobileT3CommandValidationErrorCode, string> = {
  'command-not-allowed': 'This command is not available on the phone.',
  'invalid-field': 'This command contains fields the phone cannot send.',
  'invalid-thread-id': 'The thread is not available.',
  'invalid-message-id': 'The message could not be prepared.',
  'invalid-request-id': 'The request is not available.',
  'invalid-command-id': 'The command could not be prepared.',
  'empty-text': 'The message cannot be empty.',
  'invalid-attachments': 'Attachments are not supported on the phone yet.',
  'invalid-dispatch-mode': 'The message could not be queued.',
  'invalid-decision': 'This approval action is not available on the phone.',
};

export class MobileT3CommandValidationError extends Error {
  readonly code: MobileT3CommandValidationErrorCode;

  constructor(code: MobileT3CommandValidationErrorCode) {
    super(COMMAND_ERROR_MESSAGES[code]);
    this.name = 'MobileT3CommandValidationError';
    this.code = code;
  }
}

/** Same id pattern the relay accepts; ids are never derived from credentials. */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TEXT_LENGTH = 200_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertCommandId(commandId: unknown): asserts commandId is string {
  if (typeof commandId !== 'string' || !ID_PATTERN.test(commandId)) {
    throw new MobileT3CommandValidationError('invalid-command-id');
  }
}

function assertThreadId(threadId: unknown): asserts threadId is string {
  if (typeof threadId !== 'string' || !ID_PATTERN.test(threadId)) {
    throw new MobileT3CommandValidationError('invalid-thread-id');
  }
}

function assertMessageId(messageId: unknown): asserts messageId is string {
  if (typeof messageId !== 'string' || !ID_PATTERN.test(messageId)) {
    throw new MobileT3CommandValidationError('invalid-message-id');
  }
}

function assertRequestId(requestId: unknown): asserts requestId is string {
  if (typeof requestId !== 'string' || !ID_PATTERN.test(requestId)) {
    throw new MobileT3CommandValidationError('invalid-request-id');
  }
}

function assertActiveThread(threadId: unknown): asserts threadId is string {
  assertThreadId(threadId);
  if (threadId.length === 0) throw new MobileT3CommandValidationError('invalid-thread-id');
}

function assertDispatchMode(mode: unknown): asserts mode is MobileT3MessageDispatchMode {
  if (!isRecord(mode)) throw new MobileT3CommandValidationError('invalid-dispatch-mode');
  if (mode.type === 'start_immediately' || mode.type === 'queue_after_active') return;
  throw new MobileT3CommandValidationError('invalid-dispatch-mode');
}

/** Only the two phone decisions are valid; answers/always/session/override are rejected. */
export function isMobileT3ApprovalDecision(value: unknown): value is MobileT3ApprovalDecision {
  return value === 'accept' || value === 'decline';
}

function assertExactFields(command: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(command)) {
    if (!allowed.includes(key)) throw new MobileT3CommandValidationError('invalid-field');
    // An explicit `undefined` for an optional whitelisted field (e.g. decision,
    // runtimeMode is not even allowed) is still an override attempt.
    if (command[key] === undefined) throw new MobileT3CommandValidationError('invalid-field');
  }
}

export interface MobileT3MessageDispatchInput {
  /** Fresh id for a user-initiated send; reused for a user-confirmed retry. */
  readonly commandId: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly text: string;
  /** `start_immediately` when the thread is idle; `queue_after_active` while active. */
  readonly dispatchMode: MobileT3MessageDispatchMode['type'];
}

/**
 * Build the only message command the phone can send: plain text, empty
 * attachments, an explicit dispatch mode, and no runtime/model/workspace overrides.
 */
export function createMobileT3MessageDispatchCommand(
  input: MobileT3MessageDispatchInput,
): MobileT3MessageDispatchCommand {
  assertCommandId(input.commandId);
  assertActiveThread(input.threadId);
  assertMessageId(input.messageId);
  if (typeof input.text !== 'string') throw new MobileT3CommandValidationError('empty-text');
  if (input.text.trim().length === 0) throw new MobileT3CommandValidationError('empty-text');
  if (input.text.length > MAX_TEXT_LENGTH) throw new MobileT3CommandValidationError('empty-text');
  if (input.dispatchMode !== 'start_immediately' && input.dispatchMode !== 'queue_after_active') {
    throw new MobileT3CommandValidationError('invalid-dispatch-mode');
  }
  return {
    type: 'message.dispatch',
    commandId: input.commandId,
    threadId: input.threadId,
    messageId: input.messageId,
    text: input.text,
    attachments: [],
    dispatchMode: { type: input.dispatchMode },
  };
}

export interface MobileT3RuntimeRequestRespondInput {
  readonly commandId: string;
  readonly threadId: string;
  readonly requestId: string;
  readonly decision: unknown;
}

/** Build the only approval/answer decision the phone can send: accept or decline. */
export function createMobileT3RuntimeRequestRespondCommand(
  input: MobileT3RuntimeRequestRespondInput,
): MobileT3RuntimeRequestRespondCommand {
  assertCommandId(input.commandId);
  assertActiveThread(input.threadId);
  assertRequestId(input.requestId);
  if (!isMobileT3ApprovalDecision(input.decision)) {
    throw new MobileT3CommandValidationError('invalid-decision');
  }
  return {
    type: 'runtime-request.respond',
    commandId: input.commandId,
    threadId: input.threadId,
    requestId: input.requestId,
    decision: input.decision,
  };
}

/**
 * Validate any command-shaped value against the exact whitelist and return a
 * fresh, key-ordered copy that contains only allowed fields. Used as a final
 * guard right before dispatch so forged payloads never reach the client.
 */
export function validateMobileT3Command(value: unknown): MobileT3WhitelistedCommand {
  if (!isRecord(value)) throw new MobileT3CommandValidationError('command-not-allowed');
  const type = value.type;
  if (type === MOBILE_T3_COMMAND_IDS.messageDispatch) {
    assertExactFields(value, MOBILE_T3_COMMAND_ALLOWED_FIELDS['message.dispatch']);
    if (!Array.isArray(value.attachments) || value.attachments.length !== 0) {
      throw new MobileT3CommandValidationError('invalid-attachments');
    }
    assertDispatchMode(value.dispatchMode);
    return createMobileT3MessageDispatchCommand({
      commandId: value.commandId as string,
      threadId: value.threadId as string,
      messageId: value.messageId as string,
      text: value.text as string,
      dispatchMode: value.dispatchMode.type,
    });
  }
  if (type === MOBILE_T3_COMMAND_IDS.runtimeRequestRespond) {
    assertExactFields(value, MOBILE_T3_COMMAND_ALLOWED_FIELDS['runtime-request.respond']);
    return createMobileT3RuntimeRequestRespondCommand({
      commandId: value.commandId as string,
      threadId: value.threadId as string,
      requestId: value.requestId as string,
      decision: value.decision,
    });
  }
  throw new MobileT3CommandValidationError('command-not-allowed');
}

/**
 * Scope pre-check used right before a write: the current session must still
 * carry `orchestration:read` (the phone's fixed pairing scope set) and, when
 * the port reports it, `orchestration:operate` from the stored token grant.
 */
export interface MobileT3CommandSessionCheck {
  readonly valid: boolean;
  readonly hasReadScope: boolean;
  readonly hasOperateScope?: boolean;
  readonly reason?: string;
}

export type MobileT3CommandSessionDenyReason =
  | 'session-invalid'
  | 'scope-missing'
  | 'permission-insufficient';

export function checkMobileT3CommandSession(
  result: MobileT3CommandSessionCheck | null | undefined,
  scopes?: readonly string[] | null,
):
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: MobileT3CommandSessionDenyReason } {
  if (result === null || result === undefined || result.valid !== true || !result.hasReadScope) {
    return { allowed: false, reason: 'session-invalid' };
  }
  if (scopes !== undefined && scopes !== null) {
    if (!scopes.includes(MOBILE_T3_READ_SCOPE)) {
      return { allowed: false, reason: 'scope-missing' };
    }
    if (!scopes.includes(MOBILE_T3_OPERATE_SCOPE)) {
      return { allowed: false, reason: 'permission-insufficient' };
    }
  }
  if (result.hasOperateScope === false) {
    return { allowed: false, reason: 'permission-insufficient' };
  }
  return { allowed: true };
}

/**
 * Slash management commands (e.g. `/compact`, `/model`, `/settings`) must never
 * be executed implicitly by the phone; the text is sent verbatim for the turn.
 */
export function isSlashManagementText(text: string): boolean {
  return typeof text === 'string' && text.trimStart().startsWith('/');
}
