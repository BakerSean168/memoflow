import { describe, expect, it } from 'vitest';
import {
  checkMobileT3CommandSession,
  createMobileT3MessageDispatchCommand,
  createMobileT3RuntimeRequestRespondCommand,
  isMobileT3ApprovalDecision,
  isSlashManagementText,
  MOBILE_T3_ALLOWED_APPROVAL_DECISIONS,
  MOBILE_T3_COMMAND_ALLOWED_FIELDS,
  MOBILE_T3_COMMAND_IDS,
  MOBILE_T3_DISPATCH_COMMAND_RPC,
  MobileT3CommandValidationError,
  validateMobileT3Command,
} from './commands';
import { MOBILE_T3_OPERATE_SCOPE, MOBILE_T3_READ_SCOPE } from './channel-types';

function expectCommandError(value: unknown, code: string): MobileT3CommandValidationError {
  try {
    validateMobileT3Command(value);
  } catch (error) {
    expect(error).toBeInstanceOf(MobileT3CommandValidationError);
    const commandError = error as MobileT3CommandValidationError;
    expect(commandError.code).toBe(code);
    return commandError;
  }
  throw new Error(`expected MobileT3CommandValidationError(${code})`);
}

describe('mobile T3 message.dispatch exact whitelist', () => {
  it('builds the exact plain-text command fields with the requested dispatchMode', () => {
    const command = createMobileT3MessageDispatchCommand({
      commandId: 'cmd-1',
      threadId: 'thread-1',
      messageId: 'msg-1',
      text: 'hello',
      dispatchMode: 'start_immediately',
    });
    expect(command).toEqual({
      type: 'message.dispatch',
      commandId: 'cmd-1',
      threadId: 'thread-1',
      messageId: 'msg-1',
      text: 'hello',
      attachments: [],
      dispatchMode: { type: 'start_immediately' },
    });
    expect(Object.keys(command).sort()).toEqual(
      [...MOBILE_T3_COMMAND_ALLOWED_FIELDS['message.dispatch']].sort(),
    );

    const queued = createMobileT3MessageDispatchCommand({
      commandId: 'cmd-2',
      threadId: 'thread-1',
      messageId: 'msg-2',
      text: 'later',
      dispatchMode: 'queue_after_active',
    });
    expect(queued.dispatchMode).toEqual({ type: 'queue_after_active' });

    // No override fields ever appear on the built command.
    const serialized = JSON.stringify(command);
    for (const forbidden of [
      'runtimeMode',
      'modelSelection',
      'permissions',
      'workspaceStrategy',
      'provider',
      'context',
      'createdBy',
      'creationSource',
      'deliveryIntent',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(command.attachments).toEqual([]);
  });

  it('rejects forged extra fields, wrong attachments and non-whitelisted dispatch modes', () => {
    const base = createMobileT3MessageDispatchCommand({
      commandId: 'cmd-1',
      threadId: 'thread-1',
      messageId: 'msg-1',
      text: 'hello',
      dispatchMode: 'start_immediately',
    });
    expectCommandError({ ...base, runtimeMode: 'full-access' }, 'invalid-field');
    expectCommandError({ ...base, modelSelection: { provider: 'x', model: 'y' } }, 'invalid-field');
    expectCommandError({ ...base, permissionOverride: { mode: 'yolo' } }, 'invalid-field');
    // Even an explicit `undefined` override key counts as an extra field.
    expectCommandError({ ...base, runtimeMode: undefined }, 'invalid-field');
    expectCommandError({ ...base, attachments: [{ id: 'a', name: 'f' }] }, 'invalid-attachments');
    expectCommandError({ ...base, attachments: 'none' }, 'invalid-attachments');
    expectCommandError(
      { ...base, dispatchMode: { type: 'steer_active', targetRunId: 'r' } },
      'invalid-dispatch-mode',
    );
    expectCommandError({ ...base, dispatchMode: { type: 'defer_start' } }, 'invalid-dispatch-mode');
    expectCommandError({ ...base, text: '   ' }, 'empty-text');
  });

  it('rejects non-whitelisted command types and arbitrary management commands', () => {
    for (const type of [
      'thread.delete',
      'thread.runtime-mode.set',
      'thread.model-selection.set',
      'server.updateSettings',
      'thread.fork',
      'checkpoint.rollback',
      'run.interrupt',
      'thread.user-input.dismiss',
    ]) {
      expectCommandError(
        { type, commandId: 'cmd-1', threadId: 'thread-1', decision: 'accept' },
        'command-not-allowed',
      );
    }
    expectCommandError(null, 'command-not-allowed');
    expectCommandError('message.dispatch', 'command-not-allowed');
    expect(MOBILE_T3_DISPATCH_COMMAND_RPC).toBe('orchestration.dispatchCommand');
    expect(Object.values(MOBILE_T3_COMMAND_IDS)).toEqual([
      'message.dispatch',
      'runtime-request.respond',
    ]);
  });

  it('validates a legitimate message command and rebuilds it from allowed fields only', () => {
    const command = validateMobileT3Command({
      type: 'message.dispatch',
      commandId: 'cmd-1',
      threadId: 'thread-1',
      messageId: 'msg-1',
      text: 'hello',
      attachments: [],
      dispatchMode: { type: 'queue_after_active' },
    });
    expect(command).toEqual({
      type: 'message.dispatch',
      commandId: 'cmd-1',
      threadId: 'thread-1',
      messageId: 'msg-1',
      text: 'hello',
      attachments: [],
      dispatchMode: { type: 'queue_after_active' },
    });
    expect(isSlashManagementText('/compact')).toBe(true);
    expect(isSlashManagementText('normal text')).toBe(false);
  });
});

describe('mobile T3 runtime-request.respond exact whitelist', () => {
  it('allows only accept and decline on the phone', () => {
    expect(MOBILE_T3_ALLOWED_APPROVAL_DECISIONS).toEqual(['accept', 'decline']);
    expect(isMobileT3ApprovalDecision('accept')).toBe(true);
    expect(isMobileT3ApprovalDecision('decline')).toBe(true);
    for (const forbidden of [
      'acceptAlways',
      'acceptForSession',
      'cancel',
      'fullAccessOverride',
      'answers',
      undefined,
    ]) {
      expect(isMobileT3ApprovalDecision(forbidden)).toBe(false);
    }

    const accept = createMobileT3RuntimeRequestRespondCommand({
      commandId: 'cmd-a',
      threadId: 'thread-1',
      requestId: 'req-1',
      decision: 'accept',
    });
    expect(accept).toEqual({
      type: 'runtime-request.respond',
      commandId: 'cmd-a',
      threadId: 'thread-1',
      requestId: 'req-1',
      decision: 'accept',
    });
    expect(Object.keys(accept).sort()).toEqual(
      [...MOBILE_T3_COMMAND_ALLOWED_FIELDS['runtime-request.respond']].sort(),
    );
    expect(
      createMobileT3RuntimeRequestRespondCommand({
        commandId: 'cmd-d',
        threadId: 'thread-1',
        requestId: 'req-2',
        decision: 'decline',
      }).decision,
    ).toBe('decline');
  });

  it('rejects answers, acceptAlways, acceptForSession, fullAccessOverride and forged fields', () => {
    const base = createMobileT3RuntimeRequestRespondCommand({
      commandId: 'cmd-a',
      threadId: 'thread-1',
      requestId: 'req-1',
      decision: 'accept',
    });
    expectCommandError({ ...base, answers: { q1: ['a'] } }, 'invalid-field');
    expectCommandError({ ...base, acceptAlways: true }, 'invalid-field');
    expectCommandError({ ...base, acceptForSession: true }, 'invalid-field');
    expectCommandError({ ...base, fullAccessOverride: 'ask_rule' }, 'invalid-field');
    expectCommandError({ ...base, feedback: 'because' }, 'invalid-field');
    expectCommandError({ ...base, decision: 'acceptAlways' }, 'invalid-decision');
    expectCommandError({ ...base, decision: 'acceptForSession' }, 'invalid-decision');
    expectCommandError({ ...base, decision: 'cancel' }, 'invalid-decision');
    expectCommandError({ ...base, decision: 'answers' }, 'invalid-decision');
    expectCommandError({ ...base, decision: undefined }, 'invalid-field');
  });

  it('rejects forged or malformed ids for threads, messages, requests and commands', () => {
    expectCommandError(
      {
        type: 'runtime-request.respond',
        commandId: 'cmd-a',
        threadId: 'thread-1',
        requestId: '../forged',
        decision: 'accept',
      },
      'invalid-request-id',
    );
    expectCommandError(
      {
        type: 'runtime-request.respond',
        commandId: 'cmd-a',
        threadId: 'thread 1',
        requestId: 'req-1',
        decision: 'accept',
      },
      'invalid-thread-id',
    );
    expectCommandError(
      {
        type: 'message.dispatch',
        commandId: '',
        threadId: 'thread-1',
        messageId: 'msg-1',
        text: 'hi',
        attachments: [],
        dispatchMode: { type: 'start_immediately' },
      },
      'invalid-command-id',
    );
    expectCommandError(
      {
        type: 'message.dispatch',
        commandId: 'cmd-1',
        threadId: 'thread-1',
        messageId: 'msg/../x',
        text: 'hi',
        attachments: [],
        dispatchMode: { type: 'start_immediately' },
      },
      'invalid-message-id',
    );
  });
});

describe('mobile T3 command session pre-check', () => {
  it('requires a valid read session and treats operate as part of the fixed pairing grant', () => {
    expect(
      checkMobileT3CommandSession({ valid: true, hasReadScope: true, hasOperateScope: true }),
    ).toEqual({ allowed: true });
    expect(
      checkMobileT3CommandSession({ valid: true, hasReadScope: true, hasOperateScope: true }, [
        MOBILE_T3_READ_SCOPE,
        MOBILE_T3_OPERATE_SCOPE,
      ]),
    ).toEqual({ allowed: true });
    expect(
      checkMobileT3CommandSession({ valid: false, hasReadScope: false, reason: 'expired' }),
    ).toEqual({
      allowed: false,
      reason: 'session-invalid',
    });
    expect(
      checkMobileT3CommandSession({ valid: true, hasReadScope: true }, [MOBILE_T3_OPERATE_SCOPE]),
    ).toEqual({ allowed: false, reason: 'scope-missing' });
    expect(
      checkMobileT3CommandSession({ valid: true, hasReadScope: true }, [MOBILE_T3_READ_SCOPE]),
    ).toEqual({ allowed: false, reason: 'permission-insufficient' });
    expect(
      checkMobileT3CommandSession({ valid: true, hasReadScope: true, hasOperateScope: false }),
    ).toEqual({ allowed: false, reason: 'permission-insufficient' });
    expect(checkMobileT3CommandSession(null)).toEqual({
      allowed: false,
      reason: 'session-invalid',
    });
  });
});
