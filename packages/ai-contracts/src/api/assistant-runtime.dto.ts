import { GoalIntentClarificationSchema } from './goal-intent-clarification';
import { z } from 'zod';
import {
  AssistantRuntimeKindSchema,
  LocalAgentActivitySchema,
  LocalAgentModelOptionsSchema,
  AgentInstanceSlugSchema,
} from './local-agent.dto';
/**
 * MemoFlow AI vNext cross-boundary contracts.
 *
 * These schemas intentionally do not expose BYOA private event/snapshot types.
 * The host owns authentication and injects identity from ExecutionContext; any
 * client payload that attempts to smuggle identityId is rejected.
 */

import { PermissionPresetSchema } from './ai-permission.dto';
import { AIChatPermissionModeSchema } from './runtime-permission';
export { AIChatPermissionModeSchema } from './runtime-permission';
export type { AIChatPermissionMode } from './runtime-permission';

export const AIRuntimeSurfaceSchema = z.enum(['web', 'desktop', 'mobile', 'server']);
export type AIRuntimeSurface = z.infer<typeof AIRuntimeSurfaceSchema>;

export const ASSISTANT_RUNTIME_ATTACHMENT_MAX_COUNT = 4;
export const ASSISTANT_RUNTIME_NATIVE_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const ASSISTANT_RUNTIME_NATIVE_TOTAL_MAX_BYTES = 20 * 1024 * 1024;
const NATIVE_MAX_DATA_URL_CHARS = Math.ceil(ASSISTANT_RUNTIME_NATIVE_FILE_MAX_BYTES / 3) * 4 + 160;
export const ASSISTANT_RUNTIME_ATTACHMENT_MEDIA_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'text/markdown',
]);

export const AssistantRuntimeAttachmentSchema = z
  .object({
    data: z
      .string()
      .min(1)
      .max(NATIVE_MAX_DATA_URL_CHARS)
      .regex(/^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/iu),
    mediaType: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/iu),
    filename: z.string().trim().min(1).max(255).optional(),
  })
  .strict()
  .superRefine((attachment, context) => {
    const prefix = `data:${attachment.mediaType};base64,`.toLowerCase();
    if (!attachment.data.toLowerCase().startsWith(prefix)) {
      context.addIssue({
        code: 'custom',
        path: ['data'],
        message: 'Attachment data media type must match mediaType',
      });
    }
  });
export type AssistantRuntimeAttachment = z.infer<typeof AssistantRuntimeAttachmentSchema>;

/** Invocation-scoped, read-only locator. It never grants file-write permission. */
export const KnowledgeContextSourceSchema = z
  .object({
    kind: z.enum(['local_vault', 'github_projection']),
    bindingId: z.string().min(1).max(128),
    relativePath: z
      .string()
      .min(1)
      .max(1024)
      .regex(
        /^(?!\/)(?![a-zA-Z]:)(?!.*\\)(?!.*\x00)(?!.*(?:^|\/)\.\.(?:\/|$)).+\.(?:md|markdown)$/i,
      ),
    contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type KnowledgeContextSource = z.infer<typeof KnowledgeContextSourceSchema>;

export const AssistantRuntimeSelectedEntitySchema = z.discriminatedUnion('entityType', [
  z
    .object({
      entityType: z.enum(['goal', 'task', 'knowledge_document']),
      id: z.string().trim().min(1).max(512),
      label: z.string().trim().min(1).max(240).optional(),
    })
    .strict(),
  z
    .object({
      entityType: z.literal('knowledge_source'),
      id: z.string().trim().min(1).max(100),
      label: z.string().trim().min(1).max(240).optional(),
      source: KnowledgeContextSourceSchema,
    })
    .strict(),
]);
export type AssistantRuntimeSelectedEntity = z.infer<typeof AssistantRuntimeSelectedEntitySchema>;

export const AssistantToolNameSchema = z.enum([
  'ask_user',
  'knowledge_search',
  'workspace_overview',
  'planner_today_summary',
  'planner_conflicts',
  'planner_upcoming_tasks',
  'notification_unread_summary',
  'routine_create',
  'routine_set_profile_active',
  'routine_set_temporary_override',
  'routine_clear_temporary_override',
  'routine_start_protocol',
  'notification_execute_action',
  'routine_pause_protocol',
  'routine_resume_protocol',
  'routine_end_protocol',
]);
export type AssistantToolName = z.infer<typeof AssistantToolNameSchema>;

export const AssistantRuntimeApprovalCommandSchema = z
  .object({
    type: z.literal('tool_approval'),
    conversationId: z.string().min(1).max(512),
    runId: z.string().min(1).max(512),
    toolCallId: z.string().min(1).max(512),
    decision: z.enum(['approve', 'decline']),
    identityId: z.never().optional(),
  })
  .strict();
export type AssistantRuntimeApprovalCommand = z.infer<typeof AssistantRuntimeApprovalCommandSchema>;
export const AssistantRuntimeApprovalResultSchema = z.object({ accepted: z.boolean() }).strict();
export type AssistantRuntimeApprovalResult = z.infer<typeof AssistantRuntimeApprovalResultSchema>;

/** One selectable option, mirroring Claude's AskUserQuestion option shape. */
export const AssistantRuntimeAskUserOptionSchema = z
  .object({
    label: z.string().min(1).max(500),
    description: z.string().max(1000).optional(),
    preview: z.string().max(8000).optional(),
  })
  .strict();
export type AssistantRuntimeAskUserOption = z.infer<typeof AssistantRuntimeAskUserOptionSchema>;

export const AssistantRuntimeAskUserSelectionModeSchema = z.enum(['single_select', 'multi_select']);
export type AssistantRuntimeAskUserSelectionMode = z.infer<
  typeof AssistantRuntimeAskUserSelectionModeSchema
>;

/**
 * One AskUserQuestion prompt. `header` is the short chip label, `question` the
 * full text (also the answer key), and `options` the 2-4 structured choices the
 * runtime tool emits. The lower bound stays 1 so historical payloads that asked
 * an open-ended question keep parsing.
 */
export const AssistantRuntimeAskUserQuestionSchema = z
  .object({
    header: z.string().trim().min(1).max(120),
    question: z.string().trim().min(1).max(2000),
    options: z.array(AssistantRuntimeAskUserOptionSchema).min(1).max(20).optional(),
    selectionMode: AssistantRuntimeAskUserSelectionModeSchema.default('single_select'),
  })
  .strict();
export type AssistantRuntimeAskUserQuestion = z.infer<typeof AssistantRuntimeAskUserQuestionSchema>;

/**
 * Answers keyed by question text, as Claude's AskUserQuestion receives them:
 * a selected label or free text, and an array of labels for multi-select.
 */
export const AssistantRuntimeAskUserAnswerValueSchema = z.union([
  z.string().max(4000),
  z.array(z.string().min(1).max(500)).min(1).max(20),
]);
export type AssistantRuntimeAskUserAnswerValue = z.infer<
  typeof AssistantRuntimeAskUserAnswerValueSchema
>;
export const AssistantRuntimeAskUserAnswersSchema = z.record(
  z.string().min(1).max(2000),
  AssistantRuntimeAskUserAnswerValueSchema,
);
export type AssistantRuntimeAskUserAnswers = z.infer<typeof AssistantRuntimeAskUserAnswersSchema>;

export const AssistantRuntimeAskUserSuspensionSchema = z
  .object({
    approval: z
      .object({
        toolName: AssistantToolNameSchema,
        category: z.enum(['read', 'edit', 'execute']),
        risk: z.enum(['low', 'high']),
      })
      .strict()
      .optional(),
    runId: z.string().min(1).max(512),
    toolCallId: z.string().min(1).max(512),
    /** Preferred shape: every question a single ask_user call carries (1-4). */
    questions: z.array(AssistantRuntimeAskUserQuestionSchema).min(1).max(4).optional(),
    /** Legacy single-question fields; parsed and normalized into `questions[0]`. */
    question: z.string().trim().min(1).max(2000).optional(),
    options: z.array(AssistantRuntimeAskUserOptionSchema).max(20).optional(),
    selectionMode: AssistantRuntimeAskUserSelectionModeSchema.optional(),
  })
  .strict()
  .superRefine((suspension, context) => {
    if (!suspension.questions?.length && !suspension.question) {
      context.addIssue({
        code: 'custom',
        path: ['questions'],
        message: 'Ask user suspension requires questions',
      });
    }
  });
export type AssistantRuntimeAskUserSuspension = z.infer<
  typeof AssistantRuntimeAskUserSuspensionSchema
>;

/**
 * Read a suspension in the current shape. Legacy single-question projections
 * become one question so clients never branch on the payload vintage.
 */
export function assistantRuntimeAskUserQuestions(
  suspension: Pick<
    AssistantRuntimeAskUserSuspension,
    'questions' | 'question' | 'options' | 'selectionMode'
  >,
): AssistantRuntimeAskUserQuestion[] {
  if (suspension.questions?.length) return suspension.questions;
  if (!suspension.question) return [];
  return [
    {
      header: 'Question 1',
      question: suspension.question,
      ...(suspension.options?.length ? { options: suspension.options } : {}),
      selectionMode: suspension.selectionMode ?? 'single_select',
    },
  ];
}
export const AssistantRuntimeAskUserSuspensionsSchema = z
  .array(AssistantRuntimeAskUserSuspensionSchema)
  .max(100);

/**
 * Answer claim result. `streamId` is the background continuation stream when the
 * answer was accepted and resumed; null when nothing was resumed (built-in
 * runtime, stale answer, or cancellation).
 */
export const AssistantRuntimeToolAnswerResultSchema = z
  .object({
    accepted: z.boolean(),
    streamId: z.string().min(1).max(512).nullable(),
  })
  .strict();
export type AssistantRuntimeToolAnswerResult = z.infer<
  typeof AssistantRuntimeToolAnswerResultSchema
>;

export const AssistantRuntimeToolAnswerCommandSchema = z
  .object({
    type: z.literal('tool_answer'),
    runtimeKind: AssistantRuntimeKindSchema.optional(),
    action: z.enum(['answer', 'cancel']).default('answer'),
    conversationId: z.string().min(1).max(512),
    runId: z.string().min(1).max(512),
    toolCallId: z.string().min(1).max(512),
    /** Legacy single answer; still accepted for one-question suspensions. */
    answer: AssistantRuntimeAskUserAnswerValueSchema.optional(),
    /** Preferred shape for multi-question suspensions, keyed by question text. */
    answers: AssistantRuntimeAskUserAnswersSchema.optional(),
    identityId: z.never().optional(),
  })
  .strict()
  .superRefine((command, context) => {
    if (command.action !== 'answer') return;
    if (command.answers === undefined && command.answer === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['answers'],
        message: 'Answering requires answers or answer',
      });
    }
    if (command.answers !== undefined && command.answer !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['answers'],
        message: 'Provide either answers or answer, not both',
      });
    }
  });
export type AssistantRuntimeToolAnswerCommand = z.infer<
  typeof AssistantRuntimeToolAnswerCommandSchema
>;

export const AssistantRuntimeClientCommandSchema = z
  .discriminatedUnion('type', [
    AssistantRuntimeToolAnswerCommandSchema,
    AssistantRuntimeApprovalCommandSchema,
    z
      .object({
        type: z.literal('message'),
        runtimeKind: AssistantRuntimeKindSchema.optional(),
        conversationId: z.string().min(1),
        content: z.string().max(200_000),
        surface: AIRuntimeSurfaceSchema,
        providerId: z.string().min(1).optional(),
        modelId: z.string().min(1).optional(),
        /** Stable BYOA instance chosen in the composer (never API vendor ID). */
        agentInstanceId: AgentInstanceSlugSchema.optional(),
        permissionMode: AIChatPermissionModeSchema.optional(),
        conversationBusinessPreset: PermissionPresetSchema.optional(),
        /** Desktop native-agent only; validated against the current host model catalog. */
        nativeModelOptions: LocalAgentModelOptionsSchema.optional(),
        locale: z.enum(['zh-CN', 'en-US']).optional(),
        attachments: z
          .array(AssistantRuntimeAttachmentSchema)
          .max(ASSISTANT_RUNTIME_ATTACHMENT_MAX_COUNT)
          .default([]),
        selectedEntities: z.array(AssistantRuntimeSelectedEntitySchema).max(12).default([]),
        identityId: z.never().optional(),
      })
      .strict(),
    z
      .object({
        type: z.literal('cancel_run'),
        runtimeKind: AssistantRuntimeKindSchema.optional(),
        runId: z.string().min(1),
        identityId: z.never().optional(),
      })
      .strict(),
  ])
  .superRefine((command, context) => {
    if (
      command.type === 'message' &&
      command.nativeModelOptions &&
      command.runtimeKind !== 'local_agent'
    ) {
      context.addIssue({
        code: 'custom',
        path: ['nativeModelOptions'],
        message: 'Native model options require a local Agent',
      });
    }
    if (command.type === 'message') {
      const isNative = command.runtimeKind === 'local_agent' && command.surface === 'desktop';
      const totalAttachmentChars = command.attachments.reduce(
        (total, attachment) => total + attachment.data.length,
        0,
      );
      const maxTotalChars = isNative
        ? Math.ceil(ASSISTANT_RUNTIME_NATIVE_TOTAL_MAX_BYTES / 3) * 4 +
          ASSISTANT_RUNTIME_ATTACHMENT_MAX_COUNT * 160
        : 1_800_000;
      if (totalAttachmentChars > maxTotalChars) {
        context.addIssue({
          code: 'custom',
          path: ['attachments'],
          message: 'Assistant attachment payload is too large',
        });
      }
      if (!isNative) {
        for (const [index, attachment] of command.attachments.entries()) {
          if (
            attachment.data.length > 1_500_000 ||
            !ASSISTANT_RUNTIME_ATTACHMENT_MEDIA_TYPES.has(attachment.mediaType.toLowerCase())
          ) {
            context.addIssue({
              code: 'custom',
              path: ['attachments', index],
              message: 'Unsupported or oversized built-in assistant attachment',
            });
          }
        }
      }
    }
    if (
      command.type === 'message' &&
      command.content.trim().length === 0 &&
      command.attachments.length === 0
    ) {
      context.addIssue({
        code: 'custom',
        path: ['content'],
        message: 'Message requires text or at least one attachment',
      });
    }
  });
export type AssistantRuntimeClientCommand = z.infer<typeof AssistantRuntimeClientCommandSchema>;

export const AssistantRuntimeHistoryClientRequestSchema = z
  .object({
    runtimeKind: AssistantRuntimeKindSchema.optional(),
    conversationId: z.string().min(1),
    identityId: z.never().optional(),
  })
  .strict();
export type AssistantRuntimeHistoryClientRequest = z.infer<
  typeof AssistantRuntimeHistoryClientRequestSchema
>;

// Only Desktop local history supports paging. Delete and pending approvals use the base schema.
const HistoryCursorSchema = z.number().int().nonnegative();
export const AssistantRuntimeHistoryReadRequestSchema =
  AssistantRuntimeHistoryClientRequestSchema.extend({
    beforeCreatedAt: HistoryCursorSchema.optional(),
  }).refine(
    (request) => request.beforeCreatedAt === undefined || request.runtimeKind === 'local_agent',
  );
export type AssistantRuntimeHistoryReadRequest = z.infer<
  typeof AssistantRuntimeHistoryReadRequestSchema
>;

export const AssistantRuntimeMessageAttachmentViewSchema = z
  .object({
    mediaType: z.string().trim().min(1).max(120),
    filename: z.string().trim().min(1).max(255).optional(),
    /** Profile-owned image bytes for replay after native staging files are removed. */
    previewDataUrl: z
      .string()
      .max(NATIVE_MAX_DATA_URL_CHARS)
      .regex(/^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/iu)
      .optional(),
  })
  .strict();
export type AssistantRuntimeMessageAttachmentView = z.infer<
  typeof AssistantRuntimeMessageAttachmentViewSchema
>;

export const ASSISTANT_TOOL_DETAIL_MAX_TEXT = 240;
export const ASSISTANT_REASONING_MAX_CHARS = 16_384;

/**
 * Bounded, per-tool-kind detail projection. Only the fields a tool kind actually
 * produces are carried; provider arguments, results and model-authored text never
 * cross this boundary, so a detail is always a finite shape rather than JSON.
 */
export const AssistantToolDetailSchema = z.discriminatedUnion('kind', [
  /** A deterministic product action: the verb and the identifiers it targeted. */
  z
    .object({
      kind: z.literal('command'),
      command: z.string().min(1).max(ASSISTANT_TOOL_DETAIL_MAX_TEXT),
      truncated: z.boolean().optional(),
    })
    .strict(),
  /** A retrieval's bounded output summary; counts only, never the returned bodies. */
  z
    .object({
      kind: z.literal('result'),
      resultCount: z.number().int().nonnegative().max(1_000),
      truncated: z.boolean().optional(),
    })
    .strict(),
]);
export type AssistantToolDetail = z.infer<typeof AssistantToolDetailSchema>;

/**
 * Native item detail. A native item has no product tool name, so it may expose
 * only a sanitized provider kind: a search query, a tool name, or a file count.
 */
export const AssistantRuntimeItemDetailSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('command'),
      command: z.string().min(1).max(ASSISTANT_TOOL_DETAIL_MAX_TEXT),
      truncated: z.boolean().optional(),
    })
    .strict(),
  /** A native web search: the provider-authored query and how many hits came back. */
  z
    .object({
      kind: z.literal('search'),
      query: z.string().min(1).max(ASSISTANT_TOOL_DETAIL_MAX_TEXT).optional(),
      // Omitted/null provider results mean unknown, not an empty result set.
      resultCount: z.number().int().nonnegative().max(1_000).optional(),
      truncated: z.boolean().optional(),
    })
    .strict(),
  /** A tool whose arguments are not public: only its sanitized name crosses this boundary. */
  z
    .object({
      kind: z.literal('tool'),
      name: z.string().min(1).max(120),
      truncated: z.boolean().optional(),
    })
    .strict(),
  /** A native file mutation: how many files changed, never their contents or paths. */
  z
    .object({
      kind: z.literal('file'),
      changeCount: z.number().int().nonnegative().max(1_000).optional(),
      truncated: z.boolean().optional(),
    })
    .strict(),
]);
export type AssistantRuntimeItemDetail = z.infer<typeof AssistantRuntimeItemDetailSchema>;

/**
 * The public phase of a provider-native assistant text item. `unknown` is the
 * only safe default: a provider that does not expose a phase must never be
 * guessed into commentary/partial/final.
 */
export const AssistantRuntimeItemPhaseSchema = z.enum([
  'commentary',
  'partial_answer',
  'final_answer',
  'unknown',
]);
export type AssistantRuntimeItemPhase = z.infer<typeof AssistantRuntimeItemPhaseSchema>;

export const AssistantRuntimeItemKindSchema = z.enum([
  'assistant_text',
  'reasoning_summary',
  'web_search',
  'mcp_tool',
  'command',
  'file_change',
  'tool',
  'unknown',
]);
export type AssistantRuntimeItemKind = z.infer<typeof AssistantRuntimeItemKindSchema>;

export const AssistantRuntimeItemStatusSchema = z.enum([
  'running',
  'completed',
  'failed',
  'cancelled',
]);
export type AssistantRuntimeItemStatus = z.infer<typeof AssistantRuntimeItemStatusSchema>;

export const ASSISTANT_RUNTIME_ITEM_TEXT_MAX = 200_000;
export const ASSISTANT_RUNTIME_ITEM_MAX_COUNT = 256;

/**
 * One ordered, replayable slice of a native turn. Identity is split into the
 * provider's own item id (`providerItemId`) and a stable local id
 * (`itemId`) that survives persistence and reload. Only public content and a
 * bounded, sanitized detail cross the contract; provider arguments, results and
 * private reasoning never do.
 */
export const AssistantRuntimeItemViewSchema = z
  .object({
    itemId: z.string().min(1).max(512),
    runId: z.string().min(1).max(512),
    providerItemId: z.string().min(1).max(512),
    turnId: z.string().min(1).max(512).optional(),
    ordinal: z.number().int().nonnegative().max(100_000),
    kind: AssistantRuntimeItemKindSchema,
    phase: AssistantRuntimeItemPhaseSchema,
    status: AssistantRuntimeItemStatusSchema,
    content: z.string().max(ASSISTANT_RUNTIME_ITEM_TEXT_MAX),
    detail: AssistantRuntimeItemDetailSchema.optional(),
    startedAt: z.number().int().nonnegative().optional(),
    completedAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type AssistantRuntimeItemView = z.infer<typeof AssistantRuntimeItemViewSchema>;

/** Safe tool lifecycle projection; provider arguments/results stay in the runtime. */
export const AssistantToolActivityViewSchema = z
  .object({
    toolCallId: z.string().min(1).max(512),
    toolName: AssistantToolNameSchema,
    state: z.enum(['running', 'completed', 'failed', 'denied']),
    detail: AssistantToolDetailSchema.optional(),
  })
  .strict();
export type AssistantToolActivityView = z.infer<typeof AssistantToolActivityViewSchema>;

export const AssistantApprovalReceiptSchema = z
  .object({
    runId: z.string().min(1).max(512),
    toolCallId: z.string().min(1).max(512),
    toolName: AssistantToolNameSchema,
    decision: z.enum(['approve', 'decline']),
    category: z.enum(['read', 'edit', 'execute']),
    risk: z.literal('high'),
  })
  .strict();
export type AssistantApprovalReceipt = z.infer<typeof AssistantApprovalReceiptSchema>;

export const AssistantRunOutcomeSchema = z
  .object({
    runId: z.string().min(1).max(512),
    // `interrupted`: the run left no terminal record (process exit, teardown),
    // so history restore cannot honestly call it failed, cancelled or done.
    status: z.enum(['failed', 'cancelled', 'interrupted']),
  })
  .strict();
export type AssistantRunOutcome = z.infer<typeof AssistantRunOutcomeSchema>;

export const AssistantRunTimingSchema = z
  .object({
    runId: z.string().min(1).max(512),
    startedAt: z.number().int().nonnegative().nullable().optional(),
    completedAt: z.number().int().nonnegative().nullable().optional(),
    pausedDurationMs: z.number().int().nonnegative().optional(),
  })
  .strict();
export type AssistantRunTiming = z.infer<typeof AssistantRunTimingSchema>;

export const AssistantRuntimeMessageViewSchema = z
  .object({
    id: z.string().min(1),
    conversationId: z.string().min(1),
    role: z.enum(['user', 'assistant', 'system']),
    content: z.string(),
    /** Provider reasoning replayed from the persisted assistant message, when it had any. */
    reasoning: z.string().max(ASSISTANT_REASONING_MAX_CHARS).optional(),
    /** Set when the stored reasoning exceeded the replay bound and was cut. */
    reasoningTruncated: z.boolean().optional(),
    attachments: z.array(AssistantRuntimeMessageAttachmentViewSchema).max(4).default([]),
    approvalReceipt: AssistantApprovalReceiptSchema.optional(),
    runOutcome: AssistantRunOutcomeSchema.optional(),
    runTiming: AssistantRunTimingSchema.optional(),
    toolActivities: z.array(AssistantToolActivityViewSchema).max(256).optional(),
    nativeActivities: z.array(LocalAgentActivitySchema).max(256).optional(),
    /**
     * Ordered native item projection for runs that expose item identity. Absent
     * on legacy history, which keeps rendering `content` as one body.
     */
    items: z.array(AssistantRuntimeItemViewSchema).max(ASSISTANT_RUNTIME_ITEM_MAX_COUNT).optional(),
    goalClarification: GoalIntentClarificationSchema.extend({
      /** Original turn execution parameters, replayed verbatim on continuation. */
      execution: z
        .object({
          modelId: z.string().min(1).max(512),
          permissionMode: AIChatPermissionModeSchema.optional(),
          modelOptions: LocalAgentModelOptionsSchema.optional(),
          selectedEntities: z.array(AssistantRuntimeSelectedEntitySchema).max(12).optional(),
        })
        .strict()
        .optional(),
    }).optional(),
    localAgentSource: z
      .object({
        connectionId: z.string().min(1).max(512),
        modelId: z.string().min(1).max(512),
        runId: z.string().min(1).max(512),
      })
      .strict()
      .optional(),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type AssistantRuntimeMessageView = z.infer<typeof AssistantRuntimeMessageViewSchema>;

/**
 * Retired host-memory fields that older BYOA rows may still carry. They are
 * dropped at the persisted-history read boundary so a legacy message keeps
 * parsing instead of failing the whole history as a protocol error. Only these
 * exact keys are removed; the message schema stays `.strict()`, so any other
 * unknown key is still rejected and the read boundary is not relaxed.
 */
const RETIRED_ASSISTANT_MESSAGE_FIELDS = ['memoryReceipt'] as const;

function stripRetiredAssistantMessageFields(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  if (!RETIRED_ASSISTANT_MESSAGE_FIELDS.some((field) => field in record)) return value;
  const stripped = { ...record };
  for (const field of RETIRED_ASSISTANT_MESSAGE_FIELDS) delete stripped[field];
  return stripped;
}

/** Persisted-history read face: legacy rows lose retired fields, not the message. */
const AssistantRuntimeMessageViewReadSchema = z.preprocess(
  stripRetiredAssistantMessageFields,
  AssistantRuntimeMessageViewSchema,
);

export const AssistantRuntimeHistoryViewSchema = z
  .object({
    conversationId: z.string().min(1),
    messages: z.array(AssistantRuntimeMessageViewReadSchema),
    olderBeforeCreatedAt: HistoryCursorSchema.optional(),
    /** Point-in-time observation only; not a reattachment token. */
    activeRunId: z.string().min(1).optional(),
    incomplete: z.boolean().optional(),
  })
  .strict();
export type AssistantRuntimeHistoryView = z.infer<typeof AssistantRuntimeHistoryViewSchema>;

export const AssistantRuntimeConversationDeleteResultSchema = z
  .object({ deleted: z.boolean() })
  .strict();
export type AssistantRuntimeConversationDeleteResult = z.infer<
  typeof AssistantRuntimeConversationDeleteResultSchema
>;

export const AssistantRuntimeCancelResultSchema = z.object({ cancelled: z.boolean() }).strict();
export type AssistantRuntimeCancelResult = z.infer<typeof AssistantRuntimeCancelResultSchema>;
