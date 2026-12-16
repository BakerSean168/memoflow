import { MemoryDeliveryReceiptSchema } from './memory.dto';
import { z } from 'zod';
import {
  AssistantRuntimeAskUserAnswersSchema,
  AssistantRuntimeAskUserOptionSchema,
  AssistantRuntimeAskUserQuestionSchema,
  AssistantRuntimeAskUserSelectionModeSchema,
  AssistantToolNameSchema,
  AssistantToolDetailSchema,
  AssistantRuntimeItemDetailSchema,
  AssistantRuntimeItemKindSchema,
  AssistantRuntimeItemPhaseSchema,
  AssistantRuntimeItemViewSchema,
} from './assistant-runtime.dto';
import { RuntimeEventBaseShape } from './runtime-event-base';
import { AIRuntimeUsageSchema } from './runtime-usage.dto';
import { LocalAgentRequestSchema, LocalAgentActivitySchema } from './local-agent.dto';
const AssistantToolShape = {
  toolCallId: z.string().min(1).max(512),
  toolName: AssistantToolNameSchema,
  category: z.enum(['read', 'edit', 'execute']),
  risk: z.enum(['low', 'high']),
};

/** Minimal identity attached to a streamed text frame so clients can group it. */
export const AssistantRuntimeItemRefSchema = z
  .object({
    itemId: z.string().min(1).max(512),
    providerItemId: z.string().min(1).max(512),
    ordinal: z.number().int().nonnegative().max(100_000),
    kind: AssistantRuntimeItemKindSchema,
    phase: AssistantRuntimeItemPhaseSchema,
  })
  .strict();
export type AssistantRuntimeItemRef = z.infer<typeof AssistantRuntimeItemRefSchema>;

export const AssistantRuntimeEventSchema = z.discriminatedUnion('type', [
  z.object({
    ...RuntimeEventBaseShape,
    type: z.literal('assistant.run.started'),
    data: z.object({
      modelId: z.string().min(1).optional(),
      providerId: z.string().min(1).optional(),
    }),
  }),
  z.object({
    ...RuntimeEventBaseShape,
    type: z.literal('assistant.message.delta'),
    data: z.object({
      content: z.string(),
      /** Present when the provider exposes item identity; absent for legacy streams. */
      item: AssistantRuntimeItemRefSchema.optional(),
    }),
  }),
  /**
   * Provider reasoning, streamed separately from the reply so a turn never mixes
   * thinking into the answer. Each frame is a chunk of the same accumulated text;
   * a turn whose model produced no reasoning emits none of these.
   */
  z.object({
    ...RuntimeEventBaseShape,
    type: z.literal('assistant.reasoning.delta'),
    data: z.object({
      content: z.string().min(1).max(4_000),
      itemId: z.string().min(1).max(512).optional(),
      providerItemId: z.string().min(1).max(512).optional(),
      ordinal: z.number().int().nonnegative().max(100_000).optional(),
    }),
  }),
  /** A native item reached a terminal state; `content` is the authoritative text. */
  z.object({
    ...RuntimeEventBaseShape,
    type: z.literal('assistant.item.completed'),
    data: z.object({ item: AssistantRuntimeItemViewSchema }),
  }),
  z.object({
    ...RuntimeEventBaseShape,
    type: z.literal('assistant.activity'),
    data: z.union([
      z
        .object({
          activityType: z.literal('tool'),
          ...AssistantToolShape,
          state: z.enum(['running', 'completed', 'failed', 'denied']),
          detail: AssistantToolDetailSchema.optional(),
        })
        .strict(),
      LocalAgentActivitySchema.extend({
        activityType: z.literal('native_tool'),
        kind: AssistantRuntimeItemKindSchema.optional(),
        phase: AssistantRuntimeItemPhaseSchema.optional(),
        ordinal: z.number().int().nonnegative().max(100_000).optional(),
        detail: AssistantRuntimeItemDetailSchema.optional(),
      }).strict(),
      z
        .object({
          activityType: z.literal('generating'),
          message: z.string().max(240).optional(),
        })
        .strict(),
    ]),
  }),
  z
    .object({
      ...RuntimeEventBaseShape,
      type: z.literal('assistant.request.required'),
      data: LocalAgentRequestSchema,
    })
    .strict(),

  z
    .object({
      ...RuntimeEventBaseShape,
      type: z.literal('assistant.ask_user.required'),
      data: z
        .object({
          toolCallId: z.string().min(1).max(512),
          /** Current shape: every question carried by the ask_user call. */
          questions: z.array(AssistantRuntimeAskUserQuestionSchema).min(1).max(4).optional(),
          /** Legacy single-question fields, kept parseable for older emitters. */
          question: z.string().trim().min(1).max(2000).optional(),
          options: z.array(AssistantRuntimeAskUserOptionSchema).max(20).optional(),
          selectionMode: AssistantRuntimeAskUserSelectionModeSchema.optional(),
        })
        .strict()
        .superRefine((data, context) => {
          if (!data.questions?.length && !data.question) {
            context.addIssue({
              code: 'custom',
              path: ['questions'],
              message: 'Ask user event requires questions',
            });
          }
        }),
    })
    .strict(),
  z
    .object({
      ...RuntimeEventBaseShape,
      type: z.literal('assistant.ask_user.resolved'),
      data: z
        .object({
          toolCallId: z.string().min(1).max(512),
          resolution: z.enum(['answered', 'cancelled', 'failed']),
          questions: z.array(AssistantRuntimeAskUserQuestionSchema).min(1).max(4).optional(),
          answers: AssistantRuntimeAskUserAnswersSchema.optional(),
        })
        .strict(),
    })
    .strict(),

  z
    .object({
      ...RuntimeEventBaseShape,
      type: z.literal('assistant.request.resolved'),
      data: z
        .object({
          requestId: z.string().min(1),
          resolution: z.enum(['answered', 'cancelled', 'failed']),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...RuntimeEventBaseShape,
      type: z.literal('assistant.approval.required'),
      data: z.object({ ...AssistantToolShape }).strict(),
    })
    .strict(),
  z
    .object({
      ...RuntimeEventBaseShape,
      type: z.literal('assistant.approval.resolved'),
      data: z
        .object({
          toolCallId: AssistantToolShape.toolCallId,
          resolution: z.enum(['approved', 'declined', 'cancelled', 'failed']),
        })
        .strict(),
    })
    .strict(),
  z.object({
    ...RuntimeEventBaseShape,
    type: z.literal('assistant.usage.updated'),
    data: AIRuntimeUsageSchema,
  }),
  z.object({
    ...RuntimeEventBaseShape,
    type: z.literal('assistant.workflow.linked'),
    data: z.object({
      workflowRunId: z.string().min(1),
      kind: z.string().min(1),
    }),
  }),
  z.object({
    ...RuntimeEventBaseShape,
    type: z.literal('assistant.run.completed'),
    data: z.object({
      memoryReceipt: MemoryDeliveryReceiptSchema.optional(),
      content: z.string(),
      assistantMessageId: z.string().min(1).optional(),
      items: z.array(AssistantRuntimeItemViewSchema).max(256).optional(),
    }),
  }),
  z.object({
    ...RuntimeEventBaseShape,
    type: z.literal('assistant.run.failed'),
    data: z.object({
      memoryReceipt: MemoryDeliveryReceiptSchema.optional(),
      code: z.string().min(1),
      message: z.string(),
    }),
  }),
  z.object({
    ...RuntimeEventBaseShape,
    type: z.literal('assistant.run.cancelled'),
    data: z.object({
      reason: z.string().optional(),
      memoryReceipt: MemoryDeliveryReceiptSchema.optional(),
    }),
  }),
]);
export type AssistantRuntimeEvent = z.infer<typeof AssistantRuntimeEventSchema>;
