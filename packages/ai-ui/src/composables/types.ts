import type { KnowledgeContextSource } from '@memoflow/ai-contracts';
import type { Ref } from 'vue';
import type {
  AIContextEntityType,
  AssistantRuntimeEvent,
  AssistantRuntimeMessageView,
  AssistantRuntimeAttachment,
  ConversationListRes,
  LocalAgentConversation,
  LocalAgentRequest,
  LocalAgentActivity,
  AssistantRuntimeToolAnswerCommand,
  AssistantRuntimeAskUserAnswers,
  AssistantRuntimeAskUserQuestion,
  AssistantRuntimeItemView,
  GoalPlanDraft,
  GoalWorkflowLiveAction,
  AIWorkflowTerminalFailure,
  GoalPlanKnowledge,
  GoalPlanTask,
  QueryKnowledgeRes,
} from '@memoflow/ai-contracts';
import type { KnowledgeDocumentRef } from '@memoflow/repository-contracts';
import { type IAIClient, type IWorkflowRuntimeService } from '../ai-ui-host';

/** Options for useAIGoalWorkflow composable. */
export interface UseAIGoalWorkflowOptions {
  workflowRuntime: IWorkflowRuntimeService;
  selectedModel: Ref<ChatModelOption | null>;
  chatConversationId: Ref<string>;
  chatLoading: Ref<boolean>;
  chatTimeline: Ref<ChatItem[]>;
  conversationTitle: Ref<string>;
  hasWorkflowUserMessages: Ref<boolean>;
  buildConversationTranscript: () => string;
  scrollMessagesToBottom: () => void;
  maybeRenameCurrentConversation: (name: string) => Promise<void>;
}

export interface UseAITaskWorkflowOptions {
  workflowRuntime: IWorkflowRuntimeService;
  selectedModel: Ref<ChatModelOption | null>;
  chatConversationId: Ref<string>;
  chatLoading: Ref<boolean>;
  chatTimeline: Ref<ChatItem[]>;
  hasWorkflowUserMessages: Ref<boolean>;
  buildConversationTranscript: () => string;
  scrollMessagesToBottom: () => void;
  maybeRenameCurrentConversation: (name: string) => Promise<void>;
  openCreatedTask?: (taskId: string) => Promise<unknown>;
}

export interface UseAIKnowledgeCaptureOptions {
  workflowRuntime: IWorkflowRuntimeService;
  selectedModel: Ref<ChatModelOption | null>;
  chatConversationId: Ref<string>;
  chatLoading: Ref<boolean>;
  chatTimeline?: Ref<ChatItem[]>;
  hasWorkflowUserMessages: Ref<boolean>;
  buildConversationTranscript: () => string;
  scrollMessagesToBottom: () => void;
  maybeRenameCurrentConversation: (name: string) => Promise<void>;
  openCreatedNote?: (noteId: string) => Promise<unknown>;
}

export type TaskWorkflowStage =
  | 'collect'
  | 'clarification'
  | 'confirm'
  | 'result'
  | 'plan'
  | 'execute';
export type KnowledgeCaptureWorkflowStage =
  | 'collect'
  | 'clarification'
  | 'result'
  | 'plan'
  | 'execute';

/** Options for useAIKnowledgeQaWorkflow composable. */
export interface UseAIKnowledgeQaWorkflowOptions {
  service: Pick<AIChatService, 'queryKnowledge'>;
  selectedModel: Ref<ChatModelOption | null>;
  chatConversationId: Ref<string>;
  chatLoading: Ref<boolean>;
  chatTimeline: Ref<ChatItem[]>;
  hasWorkflowUserMessages: Ref<boolean>;
  scrollMessagesToBottom: () => void;
  requestOpenKnowledgeNote: (documentRef: KnowledgeDocumentRef) => Promise<unknown>;
}

export type WorkflowMode =
  | 'chat'
  | 'goal-create'
  | 'task-create'
  | 'knowledge-capture'
  | 'knowledge-qa';

export type MessageStatus = 'generating' | 'success' | 'error' | 'aborted' | 'interrupted';

export type ChatAttachmentView = {
  mediaType: string;
  filename?: string;
  /**
   * Client-local data URL for the live turn only. Persisted history intentionally
   * projects attachments down to metadata, so this never survives a reload.
   */
  previewDataUrl?: string;
};

export type ComposerAttachment = AssistantRuntimeAttachment & {
  id: string;
  size: number;
};

export type ComposerContextEntity = {
  entityType: AIContextEntityType;
  id: string;
  label: string;
  origin: 'explicit' | 'surface';
  source?: KnowledgeContextSource;
  path?: string;
};

export type ChatToolApproval = Extract<
  AssistantRuntimeEvent,
  { type: 'assistant.approval.required' }
>['data'] & {
  conversationId: string;
  runId: string;
  status:
    | 'pending'
    | 'sending'
    | 'approved'
    | 'declined'
    | 'cancelled'
    | 'failed'
    | 'stale'
    | 'unknown';
  errorMessage?: string;
  parked?: boolean;
};

export type ChatItem = {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  reasoning?: string;
  reasoningTruncated?: boolean;
  status: MessageStatus;
  /** Message creation time (epoch ms); absent for items the runtime did not timestamp. */
  createdAt?: number;
  attachments?: ChatAttachmentView[];
  errorMessage?: string;
  workflowInterruption?: {
    failure?: AIWorkflowTerminalFailure;
    draftPreserved: boolean;
    confirmation?: 'stopped' | 'unconfirmed';
    requestedModel?: { name: string; provider: string };
  };
  /** Local receipt emitted only after the native owner successfully applies a command. */
  businessOperation?: {
    runId: string;
    revision: number;
    operation: 'goal.patch' | GoalWorkflowLiveAction['operation'];
  };
  /** Local observation time; not persisted or interpreted as a provider heartbeat. */
  activityUpdatedAt?: number;
  toolActivity?: Extract<
    Extract<AssistantRuntimeEvent, { type: 'assistant.activity' }>['data'],
    { activityType: 'tool' }
  >;
  toolActivities?: NonNullable<AssistantRuntimeMessageView['toolActivities']>;
  approvals?: ChatToolApproval[];
  nativeActivity?: { toolCallId: string; label: string };
  nativeActivities?: LocalAgentActivity[];
  /**
   * Ordered native item projection. Present only for runs whose provider
   * exposes item identity; legacy history keeps a single `content` body.
   */
  items?: AssistantRuntimeItemView[];
  localAgentSource?: AssistantRuntimeMessageView['localAgentSource'];
  nativeRequests?: ChatNativeRequest[];
  askUserRequests?: ChatAskUserRequest[];
};

export type ChatNativeRequest = {
  request: LocalAgentRequest;
  conversationId: string;
  runId: string;
  status: 'pending' | 'sending' | 'answered' | 'expired';
  errorMessage?: string;
};

export type ChatAskUserQuestion = AssistantRuntimeAskUserQuestion;

export type ChatAskUserRequest = {
  toolCallId: string;
  /** Mirror of `questions[0]`, kept for legacy payloads and single-question cards. */
  question: string;
  options?: { label: string; description?: string; preview?: string }[];
  selectionMode?: 'single_select' | 'multi_select';
  /** Every question carried by the ask_user call, in order. */
  questions?: ChatAskUserQuestion[];
  /** Answers keyed by question text once the user has answered. */
  answers?: AssistantRuntimeAskUserAnswers;
  conversationId: string;
  runId: string;
  status: 'pending' | 'sending' | 'answered' | 'expired';
  errorMessage?: string;
};
export type ChatAskUserAnswer =
  | AssistantRuntimeToolAnswerCommand['answer']
  | AssistantRuntimeAskUserAnswers;

export type ConversationSummary =
  | (ConversationListRes['data'][number] & { runtimeKind?: 'builtin' })
  | LocalAgentConversation;

export type ProviderListItem = {
  id: string;
  name?: string;
  defaultModel?: string | null;
  availableModels?: Array<{
    id: string;
    name?: string;
  }>;
  isDefault?: boolean;
};

export type ChatModelOption = {
  key: string;
  /** Set for an Agent-bound model, absent for historical provider-only selections. */
  agentInstanceId?: string;
  providerId: string;
  providerName: string;
  modelId: string;
  modelName: string;
};

export type AIChatService = Pick<
  IAIClient,
  | 'listConversations'
  | 'createConversation'
  | 'updateConversation'
  | 'deleteConversation'
  | 'queryKnowledge'
>;

export type AIWorkspaceRecentGoal = {
  id: string;
  title: string;
  status: string;
  updatedAt: number;
  progress: number | null;
};
export type AIWorkspaceRecentTask = {
  id: string;
  title: string;
  updatedAt: number;
};
export type AIWorkspaceRecentKnowledgeNote = {
  source?: KnowledgeContextSource;
  /** Navigation id/path used by the Repository surface. */
  id: string;
  /** Composer identity: source fingerprint for transient references, stable document id otherwise. */
  contextId: string | null;
  title: string;
  path: string;
  updatedAt: number;
};
export type KnowledgeRelatedNote = {
  documentRef: KnowledgeDocumentRef;
  sourcePath: string;
  title?: string;
  excerpt?: string;
  score?: number;
};
export type KnowledgeAnswer = QueryKnowledgeRes & {
  question: string;
  evidenceStatus: 'grounded' | 'insufficient';
  relatedNotes?: KnowledgeRelatedNote[];
};
export type GoalWorkflowStage =
  | 'collect'
  | 'clarification'
  | 'draft'
  | 'plan'
  | 'confirm'
  | 'execute'
  | 'result';

export interface GoalClarificationView {
  needsClarification: true;
  questions: Array<{ question: string; context: string | null }>;
  rationale: string | null;
}

export type EditableGoal = {
  name: string;
  summary: string;
  status: GoalPlanDraft['goal']['status'];
  start: GoalPlanDraft['goal']['start'];
  target: GoalPlanDraft['goal']['target'];
};

export type EditableKeyResult = {
  draftRef: GoalPlanDraft['keyResults'][number]['draftRef'];
  title: string;
  description: string;
  aggregationMethod: GoalPlanDraft['keyResults'][number]['aggregationMethod'];
  initialValue: number;
  currentValue: number;
  targetValue: number;
  target: GoalPlanDraft['keyResults'][number]['target'];
  unit: string;
  weight: number;
};

/** UI projection of canonical GoalPlanDraft V2 Task. Schedule remains owner vocabulary. */
export type EditableGoalTask = GoalPlanTask;

/** UI projection of canonical GoalPlanDraft V2 Knowledge create/linkExisting entry. */
export type EditableGoalKnowledge = GoalPlanKnowledge;

/**
 * The only workflow state the Vue shell may retain across a reload.
 *
 * `activeRunId` is a recoverable pointer, not a workflow projection. The
 * optional overlay contains only edits the user has made locally and not yet
 * accepted by the authoritative Mastra Workflow. Runtime status, suspension,
 * result, and draft state deliberately do not belong here.
 */
export type PersistedWorkflowEditorOverlay =
  | {
      kind: 'goal.create';
      phase: 'clarification';
      runId: string;
      /** Mastra run updatedAt for a clarification suspension. */
      revision: number;
      answers: string[];
    }
  | {
      kind: 'goal.create';
      phase: 'draft-review';
      runId: string;
      /** GoalPlanDraft.revision for the authoritative draft being edited. */
      revision: number;
      editableTasks: EditableGoalTask[];
      editableKnowledge: EditableGoalKnowledge[];
    };

export type PersistedWorkflowState = {
  activeRunId: string;
  editorOverlay?: PersistedWorkflowEditorOverlay;
};

export type PersistedConversationModelMap = Record<string, string>;

export function createEmptyGoalDraft(): EditableGoal {
  return {
    name: '',
    summary: '',
    status: 'Planned',
    start: null,
    target: null,
  };
}

export function getToolLocaleKey(mode: WorkflowMode): string {
  return {
    chat: 'chat',
    'goal-create': 'goalCreate',
    'task-create': 'taskCreate',
    'knowledge-capture': 'knowledgeCapture',
    'knowledge-qa': 'knowledgeQa',
  }[mode];
}

export function normalizeWorkflowMode(mode: string | null | undefined): WorkflowMode {
  if (mode === 'goal') return 'goal-create';
  if (mode === 'knowledge-note') return 'knowledge-capture';
  if (mode === 'task' || mode === 'task.create') return 'task-create';
  if (
    mode === 'goal-create' ||
    mode === 'task-create' ||
    mode === 'knowledge-capture' ||
    mode === 'knowledge-qa'
  ) {
    return mode;
  }
  return 'chat';
}
