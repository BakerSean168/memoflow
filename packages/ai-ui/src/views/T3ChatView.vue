<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, ref, shallowRef, watch } from 'vue';
import { ArrowUp, Square, RefreshCw } from '@lucide/vue';
import type { T3Projection, T3Provider, T3Shell } from '@memoflow/ai-client';
import { T3_CLIENT_KEY } from '../ai-ui-host';
import T3Questions from '../components/T3Questions.vue';
import T3MessageList from '../components/T3MessageList.vue';

withDefaults(defineProps<{ composerVisible?: boolean; hideConversationSidebar?: boolean }>(), {
  composerVisible: true,
});
const connection = inject(T3_CLIENT_KEY)?.value;
if (!connection) throw new Error('Missing T3 connection');
const client = connection;
const shell = shallowRef<T3Shell>();
const projection = shallowRef<T3Projection>();
const providers = shallowRef<T3Provider[]>([]);
const chatConversationId = ref('');
const selected = ref('');
const draft = ref('');
const input = ref<HTMLTextAreaElement>();
const error = ref('');
const pending = ref(false);
const revision = ref(0);
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
});
function disconnected() {
  error.value = '本地 AI 服务连接中断，请重新连接。';
}
watch(
  revision,
  (_, __, cleanup) => {
    error.value = '';
    const stop = client.shell((value) => {
      shell.value = value;
    }, disconnected);
    const stopProviders = client.onProviders((rows) => {
      providers.value = rows;
    }, disconnected);
    cleanup(() => {
      stopProviders();
      stop();
    });
  },
  { immediate: true },
);
watch(
  [chatConversationId, revision],
  ([id], _, cleanup) => {
    projection.value = undefined;
    if (id)
      cleanup(
        client.thread(
          id,
          (data) => {
            if (data.thread.id === chatConversationId.value) projection.value = data;
          },
          disconnected,
        ),
      );
  },
  { immediate: true, flush: 'sync' },
);
const question = computed(() => projection.value?.pending?.userInputs[0]);
const queue = computed(() => projection.value?.queue);
const timeline = computed(() => {
  const queued = new Set(queue.value?.rows.map((row) => row.messageId));
  return projection.value?.messages.filter((message) => !queued.has(message.id)) ?? [];
});
const approval = computed(() => projection.value?.pending?.approvals[0]);
const approvalChoices = computed(
  () =>
    approval.value?.options?.filter((option) =>
      ['accept', 'decline', 'cancel'].includes(option.decision),
    ) ?? [
      { decision: 'decline', label: '拒绝', warning: '' },
      { decision: 'accept', label: '允许一次', warning: '' },
    ],
);
const current = computed(() =>
  shell.value?.threads.find((row) => row.id === chatConversationId.value),
);
const conversationList = computed(() =>
  [...(shell.value?.threads ?? []), ...(shell.value?.archivedThreads ?? [])].map((row) => ({
    id: row.id,
    name: row.title,
    updatedAt: Date.parse(row.updatedAt),
    status: shell.value?.archivedThreads.includes(row) ? 'Archived' : 'Active',
  })),
);
const options = computed(() =>
  providers.value
    .filter((p) => p.enabled && p.installed)
    .flatMap((p) =>
      p.models.map((m) => ({
        key: JSON.stringify([p.instanceId, m.slug]),
        label: (p.displayName ?? p.driver) + ' · ' + m.name,
        selection: { instanceId: p.instanceId, model: m.slug },
      })),
    ),
);
const selection = computed(
  () =>
    options.value.find((o) => o.key === selected.value)?.selection ??
    current.value?.modelSelection ??
    projection.value?.thread.modelSelection,
);
function requestComposerFocus() {
  void nextTick(() => input.value?.focus());
}
function selectConversation({ id }: { id: string }) {
  chatConversationId.value = id;
  selected.value = '';
  draft.value = '';
  error.value = '';
  requestComposerFocus();
}
function startNewConversation() {
  selectConversation({ id: '' });
}
async function send(enqueue = false) {
  const text = draft.value.trim();
  const modelSelection = selection.value;
  if (!text || pending.value || !modelSelection) return;
  pending.value = true;
  error.value = '';
  let threadId = chatConversationId.value;
  const author = { createdBy: 'user', creationSource: 'web' };
  try {
    if (!threadId) {
      const { projectId } = await client.scratch();
      if (disposed || chatConversationId.value) return;
      threadId = crypto.randomUUID();
      await client.command({
        type: 'thread.create',
        threadId,
        projectId,
        title: text.slice(0, 80),
        modelSelection,
        runtimeMode: 'approval-required',
        interactionMode: 'default',
        branch: null,
        worktreePath: null,
        ...author,
      });
      if (disposed || chatConversationId.value) return;
      chatConversationId.value = threadId;
    }
    await client.command({
      type: 'message.dispatch',
      threadId,
      messageId: crypto.randomUUID(),
      text,
      modelSelection,
      attachments: [],
      ...author,
      ...(enqueue
        ? { dispatchMode: { type: 'queue_after_active' } }
        : { deliveryIntent: 'auto', dispatchMode: { type: 'start_immediately' } }),
    });
    if (chatConversationId.value === threadId && draft.value.trim() === text) draft.value = '';
  } catch {
    error.value = '发送失败，请检查模型和连接后重试。';
  } finally {
    pending.value = false;
  }
}
function keydown(event: KeyboardEvent) {
  if (!event.isComposing && !event.shiftKey) {
    event.preventDefault();
    void send(!!current.value?.activeRunId && event.altKey);
  }
}
async function command(type: string, threadId: string, fields: Record<string, unknown> = {}) {
  try {
    await client.command({ type, threadId, ...fields });
    if (
      (type === 'thread.archive' || type === 'thread.delete') &&
      threadId === chatConversationId.value
    )
      startNewConversation();
    return true;
  } catch {
    error.value = '会话操作失败，请重试。';
    return false;
  }
}
function bulk(type: string) {
  return async (ids: string[]) => {
    const results = [];
    for (const id of ids) results.push({ id, success: await command(type, id) });
    return results;
  };
}
function loadConversationList() {
  revision.value++;
}
defineExpose({
  conversationList,
  chatConversationId,
  conversationListLoading: computed(() => !shell.value && !error.value),
  selectConversation,
  startNewConversation,
  requestComposerFocus,
  loadConversationList,
  archiveConversation: (id: string) => command('thread.archive', id),
  restoreConversation: (id: string) => command('thread.unarchive', id),
  deleteConversation: (id: string) => command('thread.delete', id),
  renameConversation: (id: string, title: string) =>
    command('thread.metadata.update', id, { title }),
  regenerateConversationTitle: (id: string) =>
    command('thread.metadata.update', id, { regenerateTitle: true }),
  archiveConversations: bulk('thread.archive'),
  restoreConversations: bulk('thread.unarchive'),
  deleteConversations: bulk('thread.delete'),
});
</script>
<template>
  <section
    class="flex h-full min-h-0 flex-col"
    style="--chat-content-max-width: 46rem"
    data-testid="t3-chat-view"
  >
    <header class="flex h-12 shrink-0 items-center gap-2 px-3">
      <slot name="header-start" /><span class="truncate text-sm font-medium">{{
        current?.title ?? projection?.thread.title ?? '新对话'
      }}</span>
    </header>
    <div class="min-h-0 flex-1 px-3">
      <T3MessageList v-if="projection" :key="projection.thread.id" :messages="timeline" />
      <div
        v-else
        class="grid h-full place-items-center text-sm text-muted-foreground"
        role="status"
      >
        {{
          error
            ? ''
            : !shell
              ? '正在连接本地 AI 服务…'
              : chatConversationId
                ? '正在打开会话…'
                : '选择模型，开始新对话'
        }}
      </div>
    </div>
    <div v-if="composerVisible !== false" class="mx-auto w-full max-w-[46rem] p-3">
      <p v-if="error || current?.lastError" role="alert" class="mb-2 text-sm text-destructive">
        {{ error || current?.lastError }}
      </p>
      <aside v-if="approval" class="mb-2 max-h-60 overflow-y-auto rounded-xl border p-3 text-sm">
        <strong>{{ approval.requestKind }}</strong>
        <p class="whitespace-pre-wrap break-words">{{ approval.detail }}</p>
        <p>{{ approval.reason }}</p>
        <div v-if="approval.responseCapability === 'live'" class="flex flex-wrap gap-2 pt-2">
          <button
            v-for="choice in approvalChoices"
            :key="choice.decision"
            type="button"
            class="rounded-lg border px-3 py-1 hover:bg-muted"
            :disabled="!approval.detail && choice.decision === 'accept'"
            @click="
              command('runtime-request.respond', chatConversationId, {
                requestId: approval.requestId,
                decision: choice.decision,
              })
            "
          >
            {{ choice.label }} {{ choice.warning }}
          </button>
        </div>
        <span v-else>此请求已无法恢复。</span>
      </aside>
      <T3Questions
        v-else-if="question"
        :key="question.requestId"
        :request="question"
        :respond="(type, fields) => command(type, chatConversationId, fields)"
      />
      <p v-else-if="current?.pendingRuntimeRequest" role="status" class="mb-2 text-sm">
        模型正在等待确认，当前可停止本轮运行。
      </p>
      <aside
        v-if="queue?.rows.length"
        class="mb-2 max-h-44 overflow-auto rounded-xl border p-2 text-sm"
        aria-label="队列"
      >
        <button v-if="queue.isHeld" @click="command('queue.resume', chatConversationId)">
          继续队列
        </button>
        <div v-for="row in queue.rows" :key="row.runId" class="flex items-center gap-2 p-1">
          <span class="min-w-0 flex-1 truncate" :title="row.text">{{ row.text }}</span>
          <button
            v-for="move in row.moves"
            :key="move.id"
            :disabled="move.beforeRunId === undefined"
            @click="
              command('queued-run.reorder', chatConversationId, {
                runId: row.runId,
                beforeRunId: move.beforeRunId,
              })
            "
          >
            {{ move.title }}
          </button>
          <button
            v-if="row.targetRunId"
            @click="
              command('queued-message.promote-to-steer', chatConversationId, {
                queuedRunId: row.runId,
                targetRunId: row.targetRunId,
              })
            "
          >
            立即引导
          </button>
          <button @click="command('queued-run.cancel', chatConversationId, { runId: row.runId })">
            取消排队
          </button>
        </div>
      </aside>
      <form class="rounded-2xl border bg-background p-2 shadow-sm" @submit.prevent="send()">
        <textarea
          ref="input"
          v-model="draft"
          rows="3"
          aria-label="消息"
          placeholder="输入消息，Shift + Enter 换行"
          class="w-full resize-none bg-transparent px-2 py-1 text-sm outline-none"
          @keydown.enter="keydown"
        />
        <div class="flex items-center gap-2">
          <select
            v-model="selected"
            aria-label="模型"
            class="min-w-0 max-w-[72%] truncate rounded-md bg-transparent p-1 text-xs"
          >
            <option value="">
              {{ current?.modelSelection.model ?? (options.length ? '选择模型' : '暂无可用模型') }}
            </option>
            <option v-for="option in options" :key="option.key" :value="option.key">
              {{ option.label }}
            </option>
          </select>
          <button
            type="button"
            aria-label="重新连接并刷新模型"
            class="rounded p-1 hover:bg-muted"
            @click="loadConversationList"
          >
            <RefreshCw class="size-4" />
          </button>
          <button
            v-if="current?.activeRunId"
            type="button"
            title="Alt + Enter"
            :disabled="pending || !draft.trim() || !selection"
            @click="send(true)"
          >
            排队
          </button>
          <button
            v-if="current?.activeRunId"
            type="button"
            aria-label="停止"
            class="ml-auto rounded-full bg-foreground p-2 text-background"
            @click="
              command('run.interrupt', current.id, { runId: current.activeRunId, holdQueue: true })
            "
          >
            <Square class="size-4" />
          </button>
          <button
            type="submit"
            aria-label="发送"
            :disabled="pending || !draft.trim() || !selection"
            class="rounded-full bg-foreground p-2 text-background disabled:opacity-40"
            :class="{ 'ml-auto': !current?.activeRunId }"
          >
            <ArrowUp class="size-4" />
          </button>
        </div>
      </form>
    </div>
  </section>
</template>
