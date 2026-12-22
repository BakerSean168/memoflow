import { z } from 'zod';

/** AI-VNEXT: MemoFlow exposes external Agent execution across supported hosts. */
export const AIRuntimeModeSchema = z.literal('byoa');
export type AIRuntimeMode = z.infer<typeof AIRuntimeModeSchema>;

export const AICapabilitiesSchema = z.object({
  runtimeMode: AIRuntimeModeSchema,
  supportsChat: z.boolean(),
  supportsKnowledgeNotes: z.boolean(),
  supportsAnalyticsQuery: z.boolean(),
  supportsAssistantRuntime: z.boolean(),
  supportsWorkflowRuntime: z.boolean(),
  supportsEvaluationReports: z.boolean(),
  advancedFeaturesReason: z.string().optional(),
});

export type AICapabilities = z.infer<typeof AICapabilitiesSchema>;
