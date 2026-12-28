<template>
  <section class="space-y-2" data-testid="task-detail-description-section">
    <h2 class="text-sm font-medium text-muted-foreground">
      {{ t('task.detail.description') }}
    </h2>
    <ProductAutoTextarea
      v-model="descriptionDraftModel"
      :max-length="2000"
      :rows="4"
      data-testid="task-detail-description"
      class="-mx-1 min-h-20 rounded-md px-1 text-sm leading-6 text-foreground/90 transition-colors hover:bg-[hsl(var(--hover)/0.62)] focus-visible:bg-[hsl(var(--selected)/0.72)]"
      :placeholder="t('task.basicInfo.descPlaceholder')"
      :disabled="isSaving || !!isArchived"
      @blur="emit('save-description')"
      @keydown.ctrl.enter.prevent="emit('commit-description', $event)"
      @keydown.meta.enter.prevent="emit('commit-description', $event)"
      @keydown.esc.prevent="emit('reset-drafts')"
    />
    <div v-if="links.length" class="space-y-1" data-testid="task-detail-links">
      <p class="text-xs text-muted-foreground">{{ t('shell.webPanel.linksInTask') }}</p>
      <ul class="space-y-0.5">
        <li
          v-for="url in links"
          :key="url"
          class="flex min-w-0 items-center gap-1 rounded-md px-1 py-0.5 text-xs hover:bg-muted/40"
        >
          <a
            :href="url"
            target="_blank"
            rel="noopener noreferrer"
            class="min-w-0 flex-1 truncate text-primary underline-offset-4 hover:underline"
            @click="openExternal(url, $event)"
            >{{ url }}</a
          >
          <Button
            v-if="isDesktop"
            variant="ghost"
            size="sm"
            class="h-6 shrink-0 px-2 text-xs"
            data-testid="task-link-open-in-panel"
            @click="openInPanel(url)"
          >
            <PanelRight class="mr-1 h-3 w-3" />
            {{ t('shell.webPanel.openInPanel') }}
          </Button>
        </li>
      </ul>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { PanelRight } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import { requestExternalUrlOpen, requestWebPanelOpen } from '@memoflow/ui-host-contracts';
import { useTaskUiHost } from '../../task-ui-host';

const taskHost = useTaskUiHost();

const ProductAutoTextarea = taskHost.components['ProductAutoTextarea'];

defineProps<{ isSaving: boolean; isArchived: boolean }>();
const descriptionDraftModel = defineModel<string>('descriptionDraft', { required: true });

const emit = defineEmits<{
  'save-description': [];
  'commit-description': [event: KeyboardEvent];
  'reset-drafts': [];
}>();

const { t } = useI18n();
const isDesktop = computed(() => typeof window !== 'undefined' && 'electronAPI' in window);
const links = computed(() => extractDescriptionUrls(descriptionDraftModel.value));

function extractDescriptionUrls(value: string): string[] {
  const matches = value.match(/https?:\/\/[^\s<>"'`]+/gi) ?? [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const raw of matches) {
    const trimmed = raw.replace(/[.,;:!?)\]}，。；：！？）】》]+$/u, '');
    try {
      const url = new URL(trimmed);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      const normalized = url.href;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      urls.push(normalized);
      if (urls.length >= 8) break;
    } catch {
      /* Not a complete URL yet while the user is typing. */
    }
  }
  return urls;
}

function openExternal(url: string, event: MouseEvent): void {
  if (!isDesktop.value) return;
  event.preventDefault();
  requestExternalUrlOpen(url);
}

function openInPanel(url: string): void {
  requestWebPanelOpen(url, { kind: 'task' });
}
</script>
