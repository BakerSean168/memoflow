<script setup lang="ts">
/**
 * MobileKnowledgeReader（#1690 E1-b）— 全屏只读 Markdown 阅读。
 *
 * 只展示标题与安全渲染后的 Markdown；不包含编辑、新建、删除、保存、重命名、
 * 上传或 AI 改写入口。失效与读取失败分别给出明确状态与动作。
 */
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { ArrowLeft } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import type { MobileKnowledgeDocument } from '../../di/mobile-knowledge';
import {
  formatMobileKnowledgeUpdatedAt,
  renderMobileKnowledgeMarkdown,
  resolveMobileKnowledgeMessageKey,
  type MobileKnowledgeReaderState,
} from './mobile-knowledge-view';

const props = defineProps<{
  document: MobileKnowledgeDocument | null;
  state: MobileKnowledgeReaderState;
}>();

const emit = defineEmits<{
  (e: 'back'): void;
  (e: 'retry'): void;
  (e: 'search-again'): void;
}>();

const { t } = useI18n();

const renderedMarkdown = computed(() =>
  props.state === 'ready' && props.document
    ? renderMobileKnowledgeMarkdown(props.document.markdown)
    : '',
);
const updatedAt = computed(() => formatMobileKnowledgeUpdatedAt(props.document?.updatedAt ?? null));
const title = computed(() => props.document?.title ?? t('shell.mobile.knowledge.readerTitle'));
</script>

<template>
  <div
    class="flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    data-testid="mobile-knowledge-reader"
    :data-reader-state="state"
  >
    <header class="flex shrink-0 items-center gap-1 border-b border-border bg-background px-2 py-1">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        data-testid="mobile-knowledge-reader-back"
        :aria-label="t('shell.mobile.knowledge.backToSearch')"
        @click="emit('back')"
      >
        <ArrowLeft class="size-4" aria-hidden="true" />
      </Button>
      <h1
        class="min-w-0 flex-1 truncate text-sm font-semibold"
        data-testid="mobile-knowledge-reader-title"
      >
        {{ title }}
      </h1>
    </header>

    <div
      class="min-h-0 flex-1 overflow-y-auto px-4 py-3"
      data-testid="mobile-knowledge-reader-scroll"
    >
      <p
        v-if="state === 'loading'"
        class="text-sm text-muted-foreground"
        role="status"
        data-testid="mobile-knowledge-reader-loading"
      >
        {{ t('shell.mobile.knowledge.reading') }}
      </p>

      <template v-else-if="state === 'ready'">
        <p
          v-if="updatedAt"
          class="mb-2 text-xs text-muted-foreground"
          data-testid="mobile-knowledge-reader-updated"
        >
          {{ t('shell.mobile.knowledge.updatedAt', { time: updatedAt }) }}
        </p>
        <article
          class="mobile-knowledge-markdown text-sm leading-relaxed text-foreground [&_a]:text-primary [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_h1]:mb-2 [&_h1]:text-lg [&_h1]:font-semibold [&_h2]:mb-2 [&_h2]:text-base [&_h2]:font-semibold [&_h3]:mb-1.5 [&_h3]:text-sm [&_h3]:font-semibold [&_li]:ml-4 [&_ol]:list-decimal [&_p]:mb-2 [&_pre]:overflow-x-auto [&_pre]:rounded [&_pre]:bg-muted [&_pre]:p-2 [&_ul]:list-disc"
          data-testid="mobile-knowledge-reader-content"
          v-html="renderedMarkdown"
        />
      </template>

      <div
        v-else
        class="flex flex-col items-start gap-3"
        :data-testid="`mobile-knowledge-reader-${state}`"
      >
        <p class="text-sm text-muted-foreground" role="alert">
          {{ t(resolveMobileKnowledgeMessageKey(state)) }}
        </p>
        <Button
          v-if="state === 'document-invalid'"
          type="button"
          variant="outline"
          data-testid="mobile-knowledge-reader-search-again"
          @click="emit('search-again')"
        >
          {{ t('shell.mobile.knowledge.searchAgainAction') }}
        </Button>
        <Button
          v-else
          type="button"
          variant="outline"
          data-testid="mobile-knowledge-reader-retry"
          @click="emit('retry')"
        >
          {{ t('shell.mobile.knowledge.retryAction') }}
        </Button>
      </div>
    </div>
  </div>
</template>
