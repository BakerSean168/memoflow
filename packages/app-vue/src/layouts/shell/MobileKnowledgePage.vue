<script setup lang="ts">
/**
 * MobileKnowledgePage（#1690 E1-b）— 手机知识库只读搜索与阅读入口。
 *
 * - 只读：搜索、阅读、返回；没有编辑/新建/删除/保存/重命名/上传/AI 改写入口。
 * - 顶部搜索框 300ms 防抖，新输入取消旧查询（AbortController + revision）。
 * - 点击结果打开全屏只读 Markdown 阅读；返回保留关键词与列表滚动位置。
 * - 不持久化正文缓存；解除配对/切号（可用性变为阻塞态）时清空内存结果。
 * - 通过独立端口 prop/inject 消费契约，不接公共 DI。
 */
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ArrowLeft, BookOpen, Search } from '@lucide/vue';
import { Button, Input } from '@memoflow/ui-vue-shadcn';
import {
  MOBILE_KNOWLEDGE_PORT_KEY,
  type MobileKnowledgeAvailability,
  type MobileKnowledgeDocument,
  type MobileKnowledgeFailureReason,
  type MobileKnowledgePort,
  type MobileKnowledgeSearchResult,
} from '../../di/mobile-knowledge';
import MobileKnowledgeReader from './MobileKnowledgeReader.vue';
import {
  MOBILE_KNOWLEDGE_SEARCH_DEBOUNCE_MS,
  formatMobileKnowledgeUpdatedAt,
  hasMobileKnowledgeQuery,
  normalizeMobileKnowledgeQuery,
  resolveMobileKnowledgeAction,
  resolveMobileKnowledgeActionLabelKey,
  resolveMobileKnowledgeBlockingState,
  resolveMobileKnowledgeMessageKey,
  resolveMobileKnowledgeReaderErrorState,
  type MobileKnowledgePageState,
  type MobileKnowledgeReaderState,
} from './mobile-knowledge-view';

const props = defineProps<{
  port?: MobileKnowledgePort | null;
}>();

const emit = defineEmits<{
  (e: 'back'): void;
  (e: 'connect'): void;
}>();

const { t } = useI18n();
const injectedPort = inject(MOBILE_KNOWLEDGE_PORT_KEY, null);
const activePort = computed<MobileKnowledgePort | null>(() => props.port ?? injectedPort);

const query = ref('');
const availability = ref<MobileKnowledgeAvailability | null>(null);
const searchPhase = ref<'initial' | 'searching' | 'results' | 'empty'>('initial');
const results = ref<MobileKnowledgeSearchResult[]>([]);
const searchScrollEl = ref<HTMLElement | null>(null);
let savedScrollTop = 0;

const readerOpen = ref(false);
const readerSource = ref<MobileKnowledgeSearchResult | null>(null);
const readerDocument = ref<MobileKnowledgeDocument | null>(null);
const readerState = ref<MobileKnowledgeReaderState>('loading');

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let searchController: AbortController | null = null;
let readController: AbortController | null = null;
let searchRevision = 0;
let readRevision = 0;

const blockingState = computed(() =>
  availability.value === null ? null : resolveMobileKnowledgeBlockingState(availability.value),
);

const pageState = computed<MobileKnowledgePageState>(() => {
  if (blockingState.value) return blockingState.value;
  return searchPhase.value;
});

const pageMessageKey = computed(() =>
  pageState.value === 'searching' || pageState.value === 'results'
    ? null
    : resolveMobileKnowledgeMessageKey(pageState.value),
);

const action = computed(() => resolveMobileKnowledgeAction(pageState.value));
const actionLabelKey = computed(() =>
  action.value ? resolveMobileKnowledgeActionLabelKey(action.value) : null,
);

function clearDebounce(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

function resetKnowledgeMemory(): void {
  clearDebounce();
  searchController?.abort();
  searchController = null;
  readController?.abort();
  readController = null;
  ++searchRevision;
  ++readRevision;
  results.value = [];
  searchPhase.value = 'initial';
  readerOpen.value = false;
  readerSource.value = null;
  readerDocument.value = null;
  readerState.value = 'loading';
}

async function resolveAvailability(): Promise<MobileKnowledgeAvailability> {
  const port = activePort.value;
  if (!port) return 'unpaired';
  try {
    return await port.getAvailability();
  } catch {
    return 'desktop-offline';
  }
}

async function runSearch(rawQuery: string): Promise<void> {
  const normalized = normalizeMobileKnowledgeQuery(rawQuery);
  if (!normalized) {
    searchPhase.value = 'initial';
    return;
  }
  const revision = ++searchRevision;
  searchController?.abort();
  const controller = new AbortController();
  searchController = controller;
  searchPhase.value = 'searching';

  const port = activePort.value;
  if (!port) {
    availability.value = 'unpaired';
    return;
  }

  let outcome;
  try {
    outcome = await port.search({ query: normalized, signal: controller.signal });
  } catch {
    if (controller.signal.aborted || revision !== searchRevision) return;
    outcome = { status: 'error' as const, reason: 'desktop-offline' as const };
  }
  if (controller.signal.aborted || revision !== searchRevision) return;
  if (normalizeMobileKnowledgeQuery(query.value) !== normalized) return;

  if (outcome.status === 'error') {
    const reason: MobileKnowledgeFailureReason = outcome.reason;
    if (reason === 'document-invalid' || reason === 'read-failed') {
      availability.value = 'desktop-offline';
    } else {
      availability.value = reason;
    }
    return;
  }
  results.value = [...outcome.results];
  searchPhase.value = results.value.length > 0 ? 'results' : 'empty';
}

function onQueryInput(): void {
  clearDebounce();
  searchController?.abort();
  searchController = null;
  ++searchRevision;
  results.value = [];
  searchPhase.value = 'initial';
  if (blockingState.value) return;
  if (!hasMobileKnowledgeQuery(query.value)) return;
  const pendingQuery = query.value;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    void runSearch(pendingQuery);
  }, MOBILE_KNOWLEDGE_SEARCH_DEBOUNCE_MS);
}

async function retryAvailability(): Promise<void> {
  clearDebounce();
  searchController?.abort();
  searchController = null;
  ++searchRevision;
  const next = await resolveAvailability();
  availability.value = next;
  if (next !== 'ready') return;
  if (hasMobileKnowledgeQuery(query.value)) {
    await runSearch(query.value);
  } else {
    searchPhase.value = 'initial';
  }
}

function handleAction(): void {
  if (action.value === 'connect') {
    emit('connect');
    return;
  }
  if (action.value === 'retry') {
    void retryAvailability();
  }
}

async function loadReader(result: MobileKnowledgeSearchResult): Promise<void> {
  const revision = ++readRevision;
  readController?.abort();
  const controller = new AbortController();
  readController = controller;
  readerState.value = 'loading';
  readerDocument.value = null;

  const port = activePort.value;
  if (!port) {
    readerState.value = 'read-failed';
    return;
  }
  let outcome;
  try {
    outcome = await port.read({ documentId: result.id, signal: controller.signal });
  } catch {
    if (controller.signal.aborted || revision !== readRevision) return;
    outcome = { status: 'error' as const, reason: 'read-failed' as const };
  }
  if (controller.signal.aborted || revision !== readRevision) return;
  if (outcome.status === 'error') {
    readerState.value = resolveMobileKnowledgeReaderErrorState(outcome.reason);
    return;
  }
  readerDocument.value = outcome.document;
  readerState.value = 'ready';
}

function openResult(result: MobileKnowledgeSearchResult): void {
  savedScrollTop = searchScrollEl.value?.scrollTop ?? 0;
  readerOpen.value = true;
  readerSource.value = result;
  void loadReader(result);
}

function closeReader(): void {
  ++readRevision;
  readController?.abort();
  readController = null;
  readerOpen.value = false;
  readerSource.value = null;
  readerDocument.value = null;
  readerState.value = 'loading';
  void nextTick(() => {
    if (searchScrollEl.value) searchScrollEl.value.scrollTop = savedScrollTop;
  });
}

function searchAgain(): void {
  closeReader();
  if (hasMobileKnowledgeQuery(query.value)) {
    void runSearch(query.value);
  }
}

function retryRead(): void {
  if (readerSource.value) void loadReader(readerSource.value);
}

watch(query, () => {
  onQueryInput();
});

watch(availability, (next) => {
  if (next !== null && next !== 'ready') resetKnowledgeMemory();
});

onMounted(async () => {
  const next = await resolveAvailability();
  availability.value = next;
});

onBeforeUnmount(() => {
  resetKnowledgeMemory();
});
</script>

<template>
  <div
    class="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    data-testid="mobile-knowledge-page"
    :data-mobile-knowledge-state="pageState"
  >
    <MobileKnowledgeReader
      v-if="readerOpen"
      :document="readerDocument"
      :state="readerState"
      @back="closeReader"
      @retry="retryRead"
      @search-again="searchAgain"
    />

    <template v-else>
      <header
        class="flex shrink-0 items-center gap-1 border-b border-border bg-background px-2 py-1"
      >
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-testid="mobile-knowledge-back"
          :aria-label="t('shell.mobile.knowledge.backToBusiness')"
          @click="emit('back')"
        >
          <ArrowLeft class="size-4" aria-hidden="true" />
        </Button>
        <h1
          class="flex min-w-0 flex-1 items-center gap-1.5 truncate text-sm font-semibold"
          data-testid="mobile-knowledge-title"
        >
          <BookOpen class="size-4 shrink-0" aria-hidden="true" />
          {{ t('shell.mobile.knowledge.title') }}
        </h1>
      </header>

      <div class="shrink-0 px-3 py-2" data-testid="mobile-knowledge-search-box">
        <div class="relative">
          <Search
            class="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            v-model="query"
            type="search"
            class="h-10 pl-8"
            data-testid="mobile-knowledge-search-input"
            :placeholder="t('shell.mobile.knowledge.searchPlaceholder')"
            :aria-label="t('shell.mobile.knowledge.searchPlaceholder')"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
          />
        </div>
      </div>

      <div
        ref="searchScrollEl"
        class="min-h-0 flex-1 overflow-y-auto px-3 pb-3"
        data-testid="mobile-knowledge-search-scroll"
      >
        <p
          v-if="pageState === 'searching'"
          class="py-6 text-center text-sm text-muted-foreground"
          role="status"
          data-testid="mobile-knowledge-loading"
        >
          {{ t('shell.mobile.knowledge.searching') }}
        </p>

        <ul
          v-else-if="pageState === 'results'"
          class="flex flex-col gap-2"
          data-testid="mobile-knowledge-results"
        >
          <li v-for="result in results" :key="result.id">
            <Button
              type="button"
              variant="ghost"
              class="flex h-auto w-full flex-col items-stretch justify-start gap-1 whitespace-normal rounded-xl border border-border bg-card px-3 py-2.5 text-left font-normal text-foreground hover:bg-accent hover:text-foreground active:scale-100 focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="mobile-knowledge-result"
              :data-result-id="result.id"
              @click="openResult(result)"
            >
              <span
                class="truncate text-sm font-medium text-foreground"
                data-testid="mobile-knowledge-result-title"
                >{{ result.title }}</span
              >
              <span
                class="overflow-hidden text-xs text-muted-foreground [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2]"
                data-testid="mobile-knowledge-result-excerpt"
                >{{ result.excerpt }}</span
              >
              <span
                v-if="formatMobileKnowledgeUpdatedAt(result.updatedAt)"
                class="text-xs text-muted-foreground"
                data-testid="mobile-knowledge-result-updated"
                >{{
                  t('shell.mobile.knowledge.updatedAt', {
                    time: formatMobileKnowledgeUpdatedAt(result.updatedAt),
                  })
                }}</span
              >
            </Button>
          </li>
        </ul>

        <div
          v-else
          class="flex flex-col items-start gap-3 py-6"
          data-testid="mobile-knowledge-state"
          :data-state="pageState"
        >
          <p
            class="text-sm text-muted-foreground"
            :role="action ? 'alert' : undefined"
            data-testid="mobile-knowledge-state-message"
          >
            {{ pageMessageKey ? t(pageMessageKey) : '' }}
          </p>
          <Button
            v-if="action && actionLabelKey"
            type="button"
            variant="outline"
            class="h-10"
            data-testid="mobile-knowledge-action"
            :data-action="action"
            @click="handleAction"
          >
            {{ t(actionLabelKey) }}
          </Button>
        </div>
      </div>
    </template>
  </div>
</template>
