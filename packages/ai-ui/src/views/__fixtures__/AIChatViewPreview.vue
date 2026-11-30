<template>
  <div
    class="flex min-h-0 overflow-hidden"
    style="height: 100dvh"
    data-testid="ai-chat-view-preview"
  >
    <AIConversationSidebar
      :conversations="conversations"
      :active-conversation-id="activeId"
      :conversation-statuses="attention"
      :loading="false"
      :recent-goals="recentGoals"
      :recent-knowledge-notes="recentNotes"
      @select="selectConversation"
      @new-conversation="newConversation"
      @rename="renameConversation"
      @archive="changeStatus($event, 'Archived')"
      @restore="changeStatus($event, 'Active')"
    />
    <section
      class="@container/ai relative flex min-w-0 flex-1 flex-col overflow-hidden bg-[hsl(var(--surface-sunken))]"
    >
      <header class="flex h-9 shrink-0 items-center px-4 @md/ai:px-5" data-testid="ai-chat-header">
        <h1 class="min-w-0 truncate text-sm font-medium text-foreground">
          {{ title }}
        </h1>
      </header>
      <div class="relative flex min-h-0 flex-1 flex-col">
        <AIMessagePanel
          ref="panel"
          :timeline="timeline"
          :conversation-id="activeId"
          :content-inset-end-adjustment="inset"
          tool-mode="chat"
        />
        <div
          v-if="!isFollowing && timeline.length"
          :style="{ bottom: `${inset + 12}px` }"
          class="pointer-events-none absolute inset-x-0 z-20 flex justify-center px-4"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            class="pointer-events-auto rounded-full bg-[hsl(var(--surface-raised)/0.92)] shadow-md backdrop-blur"
            data-testid="ai-scroll-to-end"
            @click="scrollToEnd({ force: true })"
          >
            <ChevronDown class="size-3.5" aria-hidden="true" />
            {{ t('aiAssistant.chatPage.scrollToEnd') }}
          </Button>
        </div>
      </div>
      <div
        ref="dock"
        data-testid="global-composer"
        class="pointer-events-none absolute inset-x-0 bottom-0 z-20 pt-1.5 sm:pt-2"
      >
        <AIFooterComposer
          v-model="draft"
          class="pointer-events-auto"
          :loading="loading"
          :can-send="Boolean(draft.trim())"
          :model-groups="modelGroups"
          :selected-model-key="selectedModelKey"
          :recent-goals="recentGoals"
          :recent-tasks="recentTasks"
          :recent-knowledge-notes="recentNotes"
          :context-entities="context"
          @send="send"
          @stop="stop"
          @toggle-context-entity="toggleContext"
          @remove-context-entity="removeContext"
        >
          <template #provider-options>
            <AIComposerControls
              :agents="agents"
              :selected-agent-id="agents[0]!.id"
              :models="models"
              :selected-model-key="selectedModelKey"
              :native="false"
              :disabled="loading"
              :loading="false"
              permission-mode="approval-required"
              @select-model="selectedModelKey = $event"
            />
          </template>
        </AIFooterComposer>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
// Story-only composition of production chat components. No account, network or persistence.
import { computed, nextTick, onBeforeUnmount, ref, watch, watchEffect } from 'vue';
import { ChevronDown } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import AIConversationSidebar from '../../components/AIConversationSidebar.vue';
import AIMessagePanel from '../../components/AIMessagePanel.vue';
import AIFooterComposer from '../../components/AIFooterComposer.vue';
import AIComposerControls from '../../components/AIComposerControls.vue';
import { useTimelineScrollAnchoring } from '../../composables/useTimelineScrollAnchoring';
import type { ComposerModel } from '../../composables/useAIModelCatalog';
import type { ConversationAttentionMap } from '../../composables/useConversationAttention';
import type {
  AIWorkspaceRecentGoal,
  AIWorkspaceRecentKnowledgeNote,
  AIWorkspaceRecentTask,
  ChatItem,
  ComposerContextEntity,
  ConversationSummary,
} from '../../composables/types';

const props = defineProps<{ scene?: 'conversation' | 'streaming' | 'empty' }>();
const { t } = useI18n();
const now = Date.now();
const agents = [
  {
    id: 'agent:demo',
    name: 'MemoFlow AI',
    driver: 'mastra' as const,
    enabled: true,
    configured: true,
  },
];
const models: ComposerModel[] = [
  {
    key: 'agent:demo::demo::gpt',
    agentKey: agents[0]!.id,
    agentInstanceId: 'demo',
    providerId: 'demo',
    providerName: 'Demo',
    modelId: 'gpt',
    modelName: 'GPT-6.1-Sol',
  },
  {
    key: 'agent:demo::demo::claude',
    agentKey: agents[0]!.id,
    agentInstanceId: 'demo',
    providerId: 'demo',
    providerName: 'Demo',
    modelId: 'claude',
    modelName: 'Claude Sonnet',
  },
];
const modelGroups = [{ providerId: 'demo', providerName: 'Demo', models }];
const selectedModelKey = ref(models[0]!.key);
const recentGoals: AIWorkspaceRecentGoal[] = [
  {
    id: 'goal-demo',
    title: '完成 MemoFlow 1.0.0 发布',
    status: 'Active',
    updatedAt: now,
    progress: 64,
  },
];
const recentTasks: AIWorkspaceRecentTask[] = [
  { id: 'task-demo', title: '验证桌面端聊天界面', updatedAt: now },
];
const recentNotes: AIWorkspaceRecentKnowledgeNote[] = [
  {
    id: 'note-demo',
    contextId: 'context-demo',
    title: 'AI 界面设计笔记',
    path: 'notes/ai-design.md',
    updatedAt: now,
  },
];

function conversation(
  id: string,
  name: string,
  status: 'Active' | 'Archived' = 'Active',
): ConversationSummary {
  return {
    id,
    identityId: 'storybook',
    name,
    status,
    version: 1,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    runtimeKind: 'builtin',
  } as ConversationSummary;
}
const conversations = ref([
  conversation('demo-1', 'AI 应用与产品设计趋势'),
  conversation('demo-2', 'MemoFlow 界面优化'),
  conversation('demo-3', '本周开发计划'),
  conversation('demo-4', '旧版本发布记录', 'Archived'),
]);
const longReply = [
  '如果从实际落地能力和长期价值来判断，可以把 AI 应用的发展分为以下几个方向。',
  '### 1. 智能体与工作流\n\n智能体的核心不只是生成内容，而是能读取上下文、使用工具、执行任务并根据反馈调整结果。衡量价值时，需要关注真实任务完成率、人工干预次数和单次成功成本。',
  '### 2. 人机协作与产品体验\n\n在复杂应用中，用户应该能够清楚看到系统正在做什么、哪些操作需要确认、哪些结果已经完成。将工作状态与对话结合，可以减少认知负担。',
  '### 3. 持久化上下文\n\n将用户的目标、任务、知识笔记作为可引用的上下文，让对话不再局限于单次问答。重要的是保留清晰的权限边界和可追踪的操作记录。',
  '### 4. 可靠的交互设计\n\n- 消息列表保留用户当前阅读位置。\n- 正在运行的工具显示进度和状态。\n- 输入区悬浮于聊天内容上方，并使用独立的不透明表面。\n- 在浅色和深色主题中保持清晰的文字对比度。',
  '### 5. 验收方式\n\n除单元测试之外，还需要使用真实的生产构建验证完整操作路径，包括滚动、输入、选择模型和切换会话。',
].join('\n\n');
function history(id: string): ChatItem[] {
  if (id === 'demo-1')
    return [
      {
        id: 'u1',
        role: 'user',
        content: '目前 AI 应用的发展有哪些值得关注的方向？',
        status: 'success',
        createdAt: now - 120000,
      },
      {
        id: 'a1',
        role: 'assistant',
        content: longReply,
        status: 'success',
        createdAt: now - 90000,
      },
      {
        id: 'u2',
        role: 'user',
        content: '进一步讲讲桌面应用中的 AI 对话交互。',
        status: 'success',
        createdAt: now - 60000,
      },
      {
        id: 'a2',
        role: 'assistant',
        content: '可以将消息区、会话列表和输入区统一为一个完整的工作空间。\n\n' + longReply,
        status: 'success',
        createdAt: now - 30000,
        nativeActivities: [{ toolCallId: 'review', label: 'search', state: 'completed' }],
      },
    ];
  if (id.startsWith('demo-'))
    return [
      {
        id: id + '-u',
        role: 'user',
        content: '整理一下接下来的工作。',
        status: 'success',
        createdAt: now,
      },
      {
        id: id + '-a',
        role: 'assistant',
        content: longReply,
        status: 'success',
        createdAt: now,
      },
    ];
  return [];
}
const activeId = ref(props.scene === 'empty' ? '' : 'demo-1');
const timeline = ref<ChatItem[]>(history(activeId.value));
const draft = ref('');
const context = ref<ComposerContextEntity[]>([]);
const loading = computed(() => timeline.value.some((item) => item.status === 'generating'));
const attention = computed<ConversationAttentionMap>(() =>
  loading.value ? { [activeId.value]: 'working' } : {},
);
const title = computed(
  () =>
    conversations.value.find((item) => item.id === activeId.value)?.name ??
    t('aiAssistant.dialogs.chat.defaultConversationName'),
);
const panel = ref<InstanceType<typeof AIMessagePanel> | null>(null);
const viewport = ref<HTMLElement | null>(null);
const dock = ref<HTMLElement | null>(null);
const inset = ref(0);
let resize: ResizeObserver | undefined;
let sequence = 0;
watchEffect(() => {
  viewport.value = panel.value?.viewport ?? null;
});
const { isFollowing, scrollToEnd } = useTimelineScrollAnchoring(viewport, activeId, timeline);
watch(
  dock,
  (element) => {
    resize?.disconnect();
    if (!element) return;
    const measure = () => {
      inset.value = Math.ceil(element.getBoundingClientRect().height);
    };
    resize = new ResizeObserver(measure);
    resize.observe(element);
    measure();
  },
  { flush: 'post' },
);
onBeforeUnmount(() => resize?.disconnect());
function workingItem(): ChatItem {
  return {
    id: 'working-' + ++sequence,
    role: 'assistant',
    content: '正在检查聊天区域的布局和样式依赖。',
    status: 'generating',
    activityUpdatedAt: Date.now(),
    nativeActivities: [
      { toolCallId: 'scan', label: 'search', state: 'completed' },
      { toolCallId: 'inspect', label: 'commandExecution', state: 'running' },
    ],
  };
}
if (props.scene === 'streaming') timeline.value = [...timeline.value, workingItem()];
function selectConversation(item: ConversationSummary) {
  activeId.value = item.id;
  timeline.value = history(item.id);
  draft.value = '';
  context.value = [];
  void nextTick(() => scrollToEnd({ force: true }));
}
function newConversation() {
  const item = conversation(
    'new-' + ++sequence,
    t('aiAssistant.dialogs.chat.defaultConversationName'),
  );
  conversations.value = [item, ...conversations.value];
  selectConversation(item);
}
function renameConversation(id: string, name: string) {
  conversations.value = conversations.value.map((item) =>
    item.id === id ? { ...item, name } : item,
  );
}
function changeStatus(id: string, status: 'Active' | 'Archived') {
  conversations.value = conversations.value.map((item) =>
    item.id === id ? { ...item, status } : item,
  );
}
function send() {
  if (!draft.value.trim() || loading.value) return;
  const content = draft.value;
  if (!activeId.value) newConversation();
  timeline.value = [
    ...timeline.value,
    {
      id: 'u-' + ++sequence,
      role: 'user',
      content,
      status: 'success',
      createdAt: Date.now(),
    },
    workingItem(),
  ];
  draft.value = '';
  scrollToEnd({ force: true });
}
function stop() {
  timeline.value = timeline.value.map((item) =>
    item.status === 'generating' ? { ...item, status: 'interrupted', nativeActivities: [] } : item,
  );
}
function removeContext(type: ComposerContextEntity['entityType'], id: string) {
  context.value = context.value.filter((item) => item.entityType !== type || item.id !== id);
}
function toggleContext(entity: Omit<ComposerContextEntity, 'origin'>) {
  if (context.value.some((item) => item.entityType === entity.entityType && item.id === entity.id))
    removeContext(entity.entityType, entity.id);
  else context.value = [...context.value, { ...entity, origin: 'explicit' }];
}
</script>
