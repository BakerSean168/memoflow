import { describe, expect, it } from 'vitest';
import { readCustomModelEntries, providerModelsFromSettings } from './custom-models';
import { LocalAgentConnectionInputSchema } from './local-agent.dto';
import { AssistantRuntimeItemDetailSchema } from './assistant-runtime.dto';
import {
  AssistantRuntimeClientCommandSchema,
  AssistantRuntimeEventSchema,
  AssistantRuntimeAskUserSuspensionsSchema,
  assistantRuntimeAskUserQuestions,
  AssistantRuntimeHistoryClientRequestSchema,
  AssistantRuntimeHistoryReadRequestSchema,
  AssistantRuntimeHistoryViewSchema,
  AIWorkflowCancelClientRequestSchema,
  AIWorkflowGetClientRequestSchema,
  AIWorkflowListClientRequestSchema,
  AIWorkflowResumeClientRequestSchema,
  AIWorkflowRunViewSchema,
  AIWorkflowStartClientRequestSchema,
} from './ai-runtime.dto';

describe('AI vNext runtime contracts', () => {
  // T3 Code 1019012e5 packages/shared/src/model.test.ts, without capability overrides.
  it('resolves bare slugs and entries, trimming and deduplicating on slug', () => {
    expect(
      readCustomModelEntries([
        ' bare ',
        { slug: 'named', name: ' Named ' },
        'bare',
        { slug: 'named', name: 'Second' },
        '',
        { name: 'no slug' },
        42,
      ]),
    ).toEqual([
      { slug: 'bare', name: 'bare', capabilities: null },
      { slug: 'named', name: 'Named', capabilities: null },
    ]);
    const models = [{ id: 'named', name: 'Original', reasoningEfforts: ['high'] }];
    expect(
      providerModelsFromSettings(models, [
        { slug: 'named', name: 'Renamed' },
        { slug: 'team/Bare' },
      ]),
    ).toEqual([
      { id: 'named', name: 'Renamed', reasoningEfforts: ['high'] },
      { id: 'team/Bare', name: 'team/Bare', isCustom: true },
    ]);
    expect(models[0]!.name).toBe('Original');
  });
  it('rejects duplicate custom IDs, unsupported drivers and unimplemented capabilities', () => {
    const base = {
      name: 'Work',
      driver: 'codex',
      executablePath: 'codex',
      enabled: false,
      customModels: [{ slug: 'team/Work' }],
    };
    expect(LocalAgentConnectionInputSchema.safeParse(base).success).toBe(true);
    for (const patch of [
      { driver: 'pi' },
      { customModels: [{ slug: 'm' }, { slug: ' m ' }] },
      { customModels: [{ slug: 'm', capabilities: {} }] },
    ]) {
      expect(LocalAgentConnectionInputSchema.safeParse({ ...base, ...patch }).success).toBe(false);
    }
  });
  it('keeps absent native counts distinct from zero without admitting raw output', () => {
    for (const detail of [
      { kind: 'search' },
      { kind: 'search', query: 'example', resultCount: 0 },
      { kind: 'file' },
      { kind: 'command', command: 'x'.repeat(240), truncated: true },
    ]) {
      expect(AssistantRuntimeItemDetailSchema.parse(detail)).toEqual(detail);
    }
    for (const detail of [
      { kind: 'search', results: [] },
      { kind: 'search', resultCount: 1001 },
      { kind: 'command', command: 'example', output: 'private' },
      { kind: 'command', command: 'x'.repeat(241), truncated: true },
    ]) {
      expect(AssistantRuntimeItemDetailSchema.safeParse(detail).success).toBe(false);
    }
  });

  it('accepts only explicit supported permission names without widening native configuration', () => {
    const input = {
      type: 'message',
      conversationId: 'c',
      content: 'Read this',
      surface: 'web',
    };
    for (const permissionMode of ['approval-required', 'auto-accept-edits', 'auto', 'full-access'])
      expect(
        AssistantRuntimeClientCommandSchema.safeParse({
          ...input,
          permissionMode,
        }).success,
      ).toBe(true);
    for (const permissionMode of [
      'supervised',
      'read-only',
      'auto-approve',
      'fullAccess',
      'ignore-security',
      { yolo: true },
    ])
      expect(
        AssistantRuntimeClientCommandSchema.safeParse({
          ...input,
          permissionMode,
        }).success,
      ).toBe(false);
    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        ...input,
        permissionMode: 'full-access',
        writeScopes: ['*'],
      }).success,
    ).toBe(false);
  });

  it.each(['goal.create', 'task.create', 'knowledge.capture'] as const)(
    'binds recovery receipts and failure operations to %s',
    (kind) => {
      const view = {
        runId: 'r',
        conversationId: 'c',
        kind,
        status: 'suspended',
        createdAt: 1,
        updatedAt: 2,
      };
      const receipt = {
        workflowRunId: 'r',
        revision: 1,
        status: 'success',
        retryable: false,
      };
      const operations = {
        'goal.create': 'goal_create',
        'task.create': 'task_plan',
        'knowledge.capture': 'knowledge_note',
      };
      for (const candidate of ['goal.create', 'task.create', 'knowledge.capture'] as const) {
        const base = {
          type: 'recovery_required',
          message: 'Retry',
          retryable: true,
        };
        expect(
          AIWorkflowRunViewSchema.safeParse({
            ...view,
            suspension: {
              ...base,
              receipt: { kind: candidate, receipt },
            },
          }).success,
        ).toBe(candidate === kind);
        expect(
          AIWorkflowRunViewSchema.safeParse({
            ...view,
            suspension: {
              ...base,
              failures: [
                {
                  operation: operations[candidate],
                  ...(candidate === 'knowledge.capture'
                    ? {}
                    : {
                        draftRef: candidate === 'task.create' ? 'task:one' : 'goal',
                      }),
                  code: 'FAILED',
                  message: 'Retry',
                  retryable: true,
                },
              ],
            },
          }).success,
        ).toBe(candidate === kind);
      }
    },
  );

  it('rejects a Goal review on a Task or Knowledge run', () => {
    const suspension = {
      type: 'goal_draft_review',
      revision: 1,
      draft: {
        revision: 1,
        goal: { draftRef: 'goal', name: 'Goal', status: 'Planned' },
      },
      ownerCreate: { goalId: 'goal-id', keyResultIds: {} },
    };
    for (const kind of ['goal.create', 'task.create', 'knowledge.capture']) {
      expect(
        AIWorkflowRunViewSchema.safeParse({
          runId: 'r',
          conversationId: 'c',
          kind,
          status: 'suspended',
          suspension,
          createdAt: 1,
          updatedAt: 2,
        }).success,
      ).toBe(kind === 'goal.create');
    }
  });

  it('accepts only bound approve/decline commands and safe typed approval events', () => {
    const command = {
      type: 'tool_approval',
      conversationId: 'c',
      runId: 'r',
      toolCallId: 't',
      decision: 'approve',
    };
    expect(AssistantRuntimeClientCommandSchema.safeParse(command).success).toBe(true);
    for (const extra of [
      { identityId: 'foreign' },
      { decision: 'always_allow_category' },
      { args: { secret: 'secret' } },
    ]) {
      expect(AssistantRuntimeClientCommandSchema.safeParse({ ...command, ...extra }).success).toBe(
        false,
      );
    }
    const event = {
      eventId: 'r:1',
      runId: 'r',
      conversationId: 'c',
      sequence: 1,
      createdAt: 0,
      type: 'assistant.approval.required',
      data: {
        toolCallId: 't',
        toolName: 'routine_create',
        category: 'edit',
        risk: 'high',
      },
    };
    expect(AssistantRuntimeEventSchema.safeParse(event).success).toBe(true);
    expect(
      AssistantRuntimeEventSchema.safeParse({
        ...event,
        data: { ...event.data, args: 'private' },
      }).success,
    ).toBe(false);
  });
  it('accepts a stable Agent instance ID on new chat messages, but never accepts identity or arbitrary runtime configuration', () => {
    const command = {
      type: 'message',
      conversationId: 'conversation-1',
      surface: 'web',
      content: 'new chat',
      agentInstanceId: 'mastra-anyrouter',
      providerId: 'provider-1',
      modelId: 'model-1',
    };
    expect(AssistantRuntimeClientCommandSchema.parse(command)).toMatchObject(command);
    for (const extra of [
      { agentInstanceId: 'Bad Mixed Case' },
      { agentInstanceId: 'codex/../../../tmp' },
      { agentInstanceId: '' },
      { agentInstanceId: 'a'.repeat(65) },
      { identityId: 'foreign-account' },
      { apiKey: 'must-never-cross-transport' },
      { agentNativeOptions: { executablePath: 'sh' } },
    ]) {
      expect(AssistantRuntimeClientCommandSchema.safeParse({ ...command, ...extra }).success).toBe(
        false,
      );
    }
    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        ...command,
        agentInstanceId: undefined,
      }).success,
    ).toBe(true); // historic provider-only commands remain compatible
  });

  it('rejects client identity injection for assistant commands', () => {
    const result = AssistantRuntimeClientCommandSchema.safeParse({
      type: 'message',
      conversationId: 'conversation-1',
      content: 'hello',
      surface: 'web',
      identityId: 'attacker-controlled',
    });

    expect(result.success).toBe(false);
  });

  it('accepts bounded attachments and explicit entity context without client-owned provenance', () => {
    const parsed = AssistantRuntimeClientCommandSchema.parse({
      type: 'message',
      conversationId: 'conversation-1',
      content: 'compare these',
      surface: 'web',
      attachments: [
        {
          data: 'data:image/png;base64,aGVsbG8=',
          mediaType: 'image/png',
          filename: 'screen.png',
        },
      ],
      selectedEntities: [
        { entityType: 'goal', id: 'goal-1', label: 'Ship v1' },
        { entityType: 'task', id: 'task-1', label: 'Review release' },
      ],
    });

    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.selectedEntities).toEqual([
      { entityType: 'goal', id: 'goal-1', label: 'Ship v1' },
      { entityType: 'task', id: 'task-1', label: 'Review release' },
    ]);
    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        ...parsed,
        selectedEntities: [
          {
            entityType: 'goal',
            id: 'goal-1',
            label: 'Ship v1',
            source: 'attacker-controlled',
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        ...parsed,
        attachments: [
          {
            data: 'https://example.invalid/screen.png',
            mediaType: 'image/png',
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        ...parsed,
        attachments: [{ data: 'data:image/jpeg;base64,aGVsbG8=', mediaType: 'image/png' }],
      }).success,
    ).toBe(false);

    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        ...parsed,
        attachments: [
          {
            data: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
            mediaType: 'image/svg+xml',
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        ...parsed,
        selectedEntities: [{ entityType: 'conversation', id: 'conversation-2' }],
      }).success,
    ).toBe(false);

    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        ...parsed,
        attachments: [
          {
            data: `data:text/plain;base64,${'a'.repeat(950_000)}`,
            mediaType: 'text/plain',
          },
          {
            data: `data:text/plain;base64,${'a'.repeat(950_000)}`,
            mediaType: 'text/plain',
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        ...parsed,
        content: '',
      }).success,
    ).toBe(true);

    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        type: 'message',
        conversationId: 'conversation-1',
        content: '   ',
        surface: 'web',
      }).success,
    ).toBe(false);
  });

  it('accepts an exclusive cursor only on local history reads', () => {
    const page = { conversationId: 'chat', runtimeKind: 'local_agent', beforeCreatedAt: 100 };
    expect(AssistantRuntimeHistoryReadRequestSchema.parse(page)).toEqual(page);
    expect(AssistantRuntimeHistoryClientRequestSchema.safeParse(page).success).toBe(false);
    for (const invalid of [
      { runtimeKind: 'builtin' },
      { runtimeKind: undefined },
      { beforeCreatedAt: -1 },
      { beforeCreatedAt: 1.5 },
      { identityId: 'other' },
    ]) {
      expect(
        AssistantRuntimeHistoryReadRequestSchema.safeParse({ ...page, ...invalid }).success,
      ).toBe(false);
    }
  });

  it('rejects identity injection and private fields on assistant history transport', () => {
    expect(
      AssistantRuntimeHistoryClientRequestSchema.safeParse({
        conversationId: 'conversation-1',
        identityId: 'attacker-controlled',
      }).success,
    ).toBe(false);

    expect(
      AssistantRuntimeHistoryViewSchema.safeParse({
        conversationId: 'conversation-1',
        messages: [
          {
            id: 'message-1',
            conversationId: 'conversation-1',
            role: 'assistant',
            content: 'hello',
            createdAt: 1,
            providerMetadata: { apiKey: 'must-not-cross-boundary' },
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('requires strictly monotonic-capable positive event sequences, rejects unknown event types, and strips credential-shaped extras', () => {
    const valid = AssistantRuntimeEventSchema.safeParse({
      eventId: 'run-1:1',
      runId: 'run-1',
      conversationId: 'conversation-1',
      sequence: 1,
      createdAt: 1,
      type: 'assistant.message.delta',
      data: { content: 'hi' },
    });
    const invalidSequence = AssistantRuntimeEventSchema.safeParse({
      eventId: 'run-1:0',
      runId: 'run-1',
      conversationId: 'conversation-1',
      sequence: 0,
      createdAt: 1,
      type: 'assistant.message.delta',
      data: { content: 'hi' },
    });
    const unknownType = AssistantRuntimeEventSchema.safeParse({
      eventId: 'run-1:2',
      runId: 'run-1',
      conversationId: 'conversation-1',
      sequence: 2,
      createdAt: 1,
      type: 'assistant.private.mastra.event',
      data: {},
    });

    expect(valid.success).toBe(true);
    expect(invalidSequence.success).toBe(false);
    expect(unknownType.success).toBe(false);

    const credentialAttempt = AssistantRuntimeEventSchema.parse({
      eventId: 'run-1:3',
      runId: 'run-1',
      conversationId: 'conversation-1',
      sequence: 3,
      createdAt: 1,
      type: 'assistant.run.started',
      data: { providerId: 'provider-1', apiKey: 'must-not-cross-boundary' },
      apiKey: 'must-not-cross-boundary',
    });
    expect(JSON.stringify(credentialAttempt)).not.toContain('must-not-cross-boundary');
    expect(JSON.stringify(credentialAttempt)).not.toContain('apiKey');
  });

  it('carries reasoning frames and only a finite, per-kind tool detail', () => {
    const base = {
      eventId: 'run-1:1',
      runId: 'run-1',
      conversationId: 'conversation-1',
      sequence: 1,
      createdAt: 1,
    };
    expect(
      AssistantRuntimeEventSchema.safeParse({
        ...base,
        type: 'assistant.reasoning.delta',
        data: { content: 'weighing the options' },
      }).success,
    ).toBe(true);
    expect(
      AssistantRuntimeEventSchema.safeParse({
        ...base,
        type: 'assistant.reasoning.delta',
        data: { content: '' },
      }).success,
    ).toBe(false);

    const tool = {
      activityType: 'tool',
      toolCallId: 'call-1',
      toolName: 'knowledge_search',
      category: 'read',
      risk: 'low',
      state: 'completed',
    };
    expect(
      AssistantRuntimeEventSchema.safeParse({
        ...base,
        type: 'assistant.activity',
        data: { ...tool, detail: { kind: 'result', resultCount: 2 } },
      }).success,
    ).toBe(true);
    expect(
      AssistantRuntimeEventSchema.safeParse({
        ...base,
        type: 'assistant.activity',
        data: { ...tool, detail: { kind: 'command', command: 'routine_end_protocol s-1' } },
      }).success,
    ).toBe(true);
    // A detail is a projection, never the provider's argument or result object.
    expect(
      AssistantRuntimeEventSchema.safeParse({
        ...base,
        type: 'assistant.activity',
        data: { ...tool, detail: { kind: 'search', query: 'release notes', resultCount: 2 } },
      }).success,
    ).toBe(false);
    expect(
      AssistantRuntimeEventSchema.safeParse({
        ...base,
        type: 'assistant.activity',
        data: { ...tool, detail: { kind: 'result', notes: [{ excerpt: 'x' }] } },
      }).success,
    ).toBe(false);
    expect(
      AssistantRuntimeEventSchema.safeParse({
        ...base,
        type: 'assistant.activity',
        data: { ...tool, detail: { kind: 'command', command: 'x'.repeat(241) } },
      }).success,
    ).toBe(false);

    const message = {
      id: 'message-1',
      conversationId: 'conversation-1',
      role: 'assistant',
      content: 'answer',
      createdAt: 1,
      reasoning: 'because',
      reasoningTruncated: false,
      toolActivities: [
        {
          toolCallId: 'call-1',
          toolName: 'knowledge_search',
          state: 'completed',
          detail: { kind: 'result', resultCount: 1 },
        },
      ],
    };
    expect(
      AssistantRuntimeHistoryViewSchema.safeParse({
        conversationId: 'conversation-1',
        messages: [message],
      }).success,
    ).toBe(true);
    expect(
      AssistantRuntimeHistoryViewSchema.safeParse({
        conversationId: 'conversation-1',
        messages: [{ ...message, reasoning: 'x'.repeat(16_385) }],
      }).success,
    ).toBe(false);
  });

  it('validates Mastra-native Ask User answer commands and suspension projections', () => {
    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        type: 'tool_answer',
        conversationId: 'c',
        runId: 'r',
        toolCallId: 't',
        answer: ['A', 'B'],
      }).success,
    ).toBe(true);
    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        type: 'tool_answer',
        conversationId: 'c',
        runId: 'r',
        toolCallId: 't',
        answer: 'A',
        identityId: 'foreign',
      }).success,
    ).toBe(false);
    expect(
      AssistantRuntimeAskUserSuspensionsSchema.safeParse([
        {
          runId: 'r',
          toolCallId: 't',
          question: 'Choose',
          options: [{ label: 'A' }],
        },
      ]).success,
    ).toBe(true);
    const approval = {
      runId: 'r',
      toolCallId: 't',
      question: 'routine_create',
      approval: { toolName: 'routine_create', category: 'edit', risk: 'high' },
    };
    expect(AssistantRuntimeAskUserSuspensionsSchema.safeParse([approval]).success).toBe(true);
    expect(
      AssistantRuntimeAskUserSuspensionsSchema.safeParse([
        {
          ...approval,
          approval: { ...approval.approval, args: { secret: 'private' } },
        },
      ]).success,
    ).toBe(false);
    expect(
      AssistantRuntimeEventSchema.safeParse({
        eventId: 'r:1',
        runId: 'r',
        conversationId: 'c',
        sequence: 1,
        createdAt: 1,
        type: 'assistant.ask_user.required',
        data: {
          toolCallId: 't',
          question: 'Choose',
          options: [{ label: 'A' }],
        },
      }).success,
    ).toBe(true);
  });

  it('accepts multi-question suspensions and answers without breaking the single-question shape', () => {
    const questions = [
      {
        header: 'Approach',
        question: 'Which approach?',
        options: [
          { label: 'Simple', description: 'Fewer moving parts' },
          { label: 'Safe', description: 'Keep the current setup' },
        ],
        selectionMode: 'single_select',
      },
      {
        header: 'Scope',
        question: 'Which areas?',
        options: [{ label: 'Chat' }, { label: 'Timeline' }],
        selectionMode: 'multi_select',
      },
    ];
    const suspension = AssistantRuntimeAskUserSuspensionsSchema.safeParse([
      { runId: 'r', toolCallId: 't', questions },
    ]);
    expect(suspension.success).toBe(true);
    if (suspension.success) {
      expect(assistantRuntimeAskUserQuestions(suspension.data[0]!)).toEqual(questions);
    }
    expect(
      assistantRuntimeAskUserQuestions({
        runId: 'r',
        toolCallId: 't',
        question: 'Legacy question',
        options: [{ label: 'A' }],
      }),
    ).toEqual([
      {
        header: 'Question 1',
        question: 'Legacy question',
        options: [{ label: 'A' }],
        selectionMode: 'single_select',
      },
    ]);
    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        type: 'tool_answer',
        conversationId: 'c',
        runId: 'r',
        toolCallId: 't',
        answers: { 'Which approach?': 'Simple', 'Which areas?': ['Chat', 'Timeline'] },
      }).success,
    ).toBe(true);
    expect(
      AssistantRuntimeClientCommandSchema.safeParse({
        type: 'tool_answer',
        conversationId: 'c',
        runId: 'r',
        toolCallId: 't',
      }).success,
    ).toBe(false);
    expect(
      AssistantRuntimeEventSchema.safeParse({
        eventId: 'r:2',
        runId: 'r',
        conversationId: 'c',
        sequence: 2,
        createdAt: 1,
        type: 'assistant.ask_user.resolved',
        data: {
          toolCallId: 't',
          resolution: 'answered',
          questions,
          answers: { 'Which approach?': 'Simple', 'Which areas?': ['Chat'] },
        },
      }).success,
    ).toBe(true);
  });

  it('rejects identity injection on workflow resume and keeps resume commands typed', () => {
    expect(
      AIWorkflowResumeClientRequestSchema.safeParse({
        runId: 'workflow-1',
        command: { type: 'approve' },
        identityId: 'attacker-controlled',
      }).success,
    ).toBe(false);

    expect(
      AIWorkflowResumeClientRequestSchema.safeParse({
        runId: 'workflow-1',
        command: {
          type: 'revise_natural_language',
          instruction: 'make it smaller',
        },
        workflowTurn: 'Please make it smaller',
      }).success,
    ).toBe(true);
  });

  it('rejects identity injection across every workflow transport request', () => {
    for (const result of [
      AIWorkflowStartClientRequestSchema.safeParse({
        kind: 'goal.create',
        conversationId: 'conversation-1',
        input: {},
        identityId: 'attacker-controlled',
      }),
      AIWorkflowGetClientRequestSchema.safeParse({
        runId: 'workflow-1',
        identityId: 'attacker-controlled',
      }),
      AIWorkflowListClientRequestSchema.safeParse({
        conversationId: 'conversation-1',
        identityId: 'attacker-controlled',
      }),
      AIWorkflowCancelClientRequestSchema.safeParse({
        runId: 'workflow-1',
        identityId: 'attacker-controlled',
      }),
    ]) {
      expect(result.success).toBe(false);
    }
  });

  it('accepts a revisioned Goal candidate draft on clarification suspension', () => {
    const parsed = AIWorkflowRunViewSchema.parse({
      runId: 'workflow-partial-goal',
      kind: 'goal.create',
      conversationId: 'conversation-1',
      status: 'suspended',
      suspension: {
        type: 'clarification_required',
        questions: ['Which target?'],
        round: 1,
        candidateDraft: {
          revision: 1,
          goal: { draftRef: 'goal', name: 'Study goal', status: 'Planned' },
        },
      },
      createdAt: 1,
      updatedAt: 2,
    });

    expect(parsed.suspension).toMatchObject({
      type: 'clarification_required',
      candidateDraft: { revision: 1, goal: { name: 'Study goal' } },
    });
  });

  it('accepts a secret-safe terminal workflow failure projection', () => {
    const parsed = AIWorkflowRunViewSchema.parse({
      runId: 'workflow-rate-limited',
      kind: 'goal.create',
      conversationId: 'conversation-1',
      status: 'failed',
      failure: {
        code: 'RATE_LIMITED',
        message: 'AI provider rate limit exceeded',
      },
      createdAt: 1,
      updatedAt: 2,
    });

    expect(parsed).toMatchObject({
      status: 'failed',
      failure: { code: 'RATE_LIMITED' },
    });
    const enriched = {
      ...parsed,
      failure: {
        ...parsed.failure,
        details: { limitKind: 'quota_exhausted' },
        retryHint: { kind: 'after', afterMs: 30000 },
      },
    };
    expect(AIWorkflowRunViewSchema.safeParse(enriched).success).toBe(true);
    expect(
      AIWorkflowRunViewSchema.safeParse({
        ...enriched,
        failure: {
          ...enriched.failure,
          details: { limitKind: 'quota_exhausted', apiKey: 'SECRET' },
        },
      }).success,
    ).toBe(false);
    expect(
      AIWorkflowRunViewSchema.safeParse({
        ...enriched,
        failure: {
          ...enriched.failure,
          retryHint: { kind: 'after', afterMs: -1 },
        },
      }).success,
    ).toBe(false);
  });

  it('projects only product workflow state and not framework snapshots', () => {
    const parsed = AIWorkflowRunViewSchema.parse({
      runId: 'workflow-1',
      kind: 'goal.create',
      conversationId: 'conversation-1',
      status: 'suspended',
      suspension: {
        type: 'clarification_required',
        questions: ['How much time can you spend each day?'],
      },
      createdAt: 1,
      updatedAt: 2,
    });

    expect(parsed.status).toBe('suspended');
    expect('snapshot' in parsed).toBe(false);
    expect('steps' in parsed).toBe(false);
  });

  it('rejects identity injection on knowledge.capture start request', () => {
    const result = AIWorkflowStartClientRequestSchema.safeParse({
      kind: 'knowledge.capture',
      conversationId: 'conversation-1',
      input: { topic: 'Mastra workflows', identityId: 'attacker-controlled' },
    });
    expect(result.success).toBe(false);
  });

  it('enforces vault-relative knowledge draft paths on the typed draft review suspension', () => {
    const absolute = AIWorkflowRunViewSchema.safeParse({
      runId: 'knowledge-1',
      kind: 'knowledge.capture',
      conversationId: 'conversation-1',
      status: 'suspended',
      suspension: {
        type: 'knowledge_draft_review',
        draft: {
          title: 'Mastra Workflows',
          topic: 'Reference',
          markdown: '# Mastra',
          knowledgeDocumentId: 'kdoc_550e8400-e29b-41d4-a716-446655440701',
          targetSubpath: '/var/local-vault/notes/mastra.md',
          revision: 1,
        },
        revision: 1,
      },
      createdAt: 1,
      updatedAt: 2,
    });
    expect(absolute.success).toBe(false);

    const relative = AIWorkflowRunViewSchema.safeParse({
      runId: 'knowledge-1',
      kind: 'knowledge.capture',
      conversationId: 'conversation-1',
      status: 'suspended',
      suspension: {
        type: 'knowledge_draft_review',
        draft: {
          title: 'Mastra Workflows',
          topic: 'Reference',
          markdown: '# Mastra',
          knowledgeDocumentId: 'kdoc_550e8400-e29b-41d4-a716-446655440701',
          targetSubpath: 'notes/mastra.md',
          revision: 1,
        },
        warnings: ['Duplicate risk'],
        revision: 1,
      },
      createdAt: 1,
      updatedAt: 2,
    });
    expect(relative.success).toBe(true);
  });

  it('accepts task.create recovery failures on the shared workflow view', () => {
    const parsed = AIWorkflowRunViewSchema.parse({
      runId: 'task-recovery-1',
      kind: 'task.create',
      conversationId: 'conversation-1',
      status: 'suspended',
      suspension: {
        type: 'recovery_required',
        message: 'The approved task plan could not be applied.',
        retryable: true,
        failures: [
          {
            operation: 'task_plan',
            draftRef: 'task:recovery',
            code: 'SERVICE_UNAVAILABLE',
            message: 'internal persistence detail',
            retryable: true,
          },
        ],
        receipt: {
          kind: 'task.create',
          receipt: {
            workflowRunId: 'task-recovery-1',
            revision: 2,
            status: 'partial',
            referenceMap: { 'task:recovery': 'TaskId_recovery' },
            failures: [
              {
                operation: 'task_plan',
                draftRef: 'task:recovery',
                code: 'SERVICE_UNAVAILABLE',
                message: 'internal persistence detail',
                retryable: true,
              },
            ],
            retryable: true,
          },
        },
      },
      createdAt: 1,
      updatedAt: 2,
    });

    expect(parsed.kind).toBe('task.create');
    expect(parsed.suspension?.type).toBe('recovery_required');
    if (parsed.suspension?.type === 'recovery_required') {
      expect(parsed.suspension.failures[0]?.operation).toBe('task_plan');
      expect(parsed.suspension.failures[0]?.draftRef).toBe('task:recovery');
      expect(parsed.suspension.receipt).toMatchObject({
        kind: 'task.create',
        receipt: {
          status: 'partial',
          referenceMap: { 'task:recovery': 'TaskId_recovery' },
        },
      });
    }
  });

  it('projects typed knowledge.capture result receipt', () => {
    const parsed = AIWorkflowRunViewSchema.parse({
      runId: 'knowledge-1',
      kind: 'knowledge.capture',
      conversationId: 'conversation-1',
      status: 'completed',
      result: {
        workflowRunId: 'knowledge-1',
        revision: 1,
        status: 'success',
        noteId: 'knowledge-note-abc',
        notePath: 'notes/mastra.md',
        noteName: 'mastra.md',
        failures: [],
        retryable: false,
      },
      createdAt: 1,
      updatedAt: 2,
    });
    expect(parsed.status).toBe('completed');
    if (parsed.kind === 'knowledge.capture') {
      expect(parsed.result?.status).toBe('success');
      expect(parsed.result?.noteId).toBe('knowledge-note-abc');
    }
  });
});

it('accepts desktop native generic file attachments but preserves the builtin attachment allowlist', () => {
  const command = {
    type: 'message',
    conversationId: 'c',
    content: '',
    surface: 'desktop',
    runtimeKind: 'local_agent',
    attachments: [
      {
        mediaType: 'application/octet-stream',
        filename: 'main.ts',
        data: 'data:application/octet-stream;base64,AQID',
      },
    ],
  };
  expect(AssistantRuntimeClientCommandSchema.safeParse(command).success).toBe(true);
  expect(
    AssistantRuntimeClientCommandSchema.safeParse({ ...command, runtimeKind: 'builtin' }).success,
  ).toBe(false);
  expect(
    AssistantRuntimeClientCommandSchema.safeParse({ ...command, surface: 'web' }).success,
  ).toBe(false);
});

it('accepts optional backward-compatible runTiming on assistant history messages', () => {
  const baseMessage = {
    id: 'message-1',
    conversationId: 'conversation-1',
    role: 'assistant' as const,
    content: 'done',
    createdAt: 1000,
  };
  expect(
    AssistantRuntimeHistoryViewSchema.safeParse({
      conversationId: 'conversation-1',
      messages: [baseMessage],
    }).success,
  ).toBe(true);

  const timed = AssistantRuntimeHistoryViewSchema.safeParse({
    conversationId: 'conversation-1',
    messages: [
      {
        ...baseMessage,
        runTiming: {
          runId: 'run-1',
          startedAt: 1000,
          completedAt: 5200,
          pausedDurationMs: 200,
        },
      },
    ],
  });
  expect(timed.success).toBe(true);
  expect(timed.data?.messages[0]?.runTiming).toEqual({
    runId: 'run-1',
    startedAt: 1000,
    completedAt: 5200,
    pausedDurationMs: 200,
  });

  expect(
    AssistantRuntimeHistoryViewSchema.safeParse({
      conversationId: 'conversation-1',
      messages: [
        {
          ...baseMessage,
          runTiming: {
            runId: 'run-1',
            startedAt: null,
            completedAt: null,
          },
        },
      ],
    }).success,
  ).toBe(true);

  expect(
    AssistantRuntimeHistoryViewSchema.safeParse({
      conversationId: 'conversation-1',
      messages: [
        {
          ...baseMessage,
          runTiming: {
            runId: 'run-1',
            startedAt: -1,
            extraField: true,
          },
        },
      ],
    }).success,
  ).toBe(false);
});
