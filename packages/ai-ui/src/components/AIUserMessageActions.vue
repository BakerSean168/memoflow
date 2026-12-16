<template>
  <div class="flex flex-wrap items-center justify-end gap-x-2 gap-y-0.5 text-xs tabular-nums">
    <span
      v-if="createdAt !== undefined"
      class="whitespace-nowrap text-muted-foreground"
      :title="formatMessageTimestampTooltip(createdAt)"
      data-testid="ai-user-message-time"
    >
      {{ formatMessageTimestamp(createdAt) }}
    </span>
    <div class="flex items-center gap-0.5">
      <Button
        v-if="content.trim()"
        type="button"
        variant="ghost"
        size="icon-xs"
        class="text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        :title="t('aiAssistant.chatPage.message.copy')"
        :aria-label="copiedMessage ? t('aiAssistant.chatPage.message.copied') : copyLabel"
        data-testid="ai-user-message-copy"
        @click="copyMessage"
      >
        <Check v-if="copiedMessage" class="h-3.5 w-3.5" />
        <Copy v-else class="h-3.5 w-3.5" />
      </Button>
      <AIMemorySave v-if="content.trim()" :content="content" />
      <Button
        v-if="promptLink"
        type="button"
        variant="ghost"
        size="icon-xs"
        class="text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        :title="promptLinkLabel"
        :aria-label="copiedPromptLink ? t('aiAssistant.chatPage.message.copied') : promptLinkLabel"
        data-testid="ai-user-message-prompt-link"
        @click="copyPromptLink"
      >
        <Check v-if="copiedPromptLink" class="h-3.5 w-3.5" />
        <Link v-else class="h-3.5 w-3.5" />
      </Button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, Copy, Link } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn/components/ui/button';
import AIMemorySave from './AIMemorySave.vue';
import { useAIFormatters } from '../composables/useAIFormatters';
import { promptLinkFor } from '../composables/promptLink';

const props = defineProps<{
  content: string;
  createdAt?: number;
}>();

const { t } = useI18n();
const { formatMessageTimestamp, formatMessageTimestampTooltip } = useAIFormatters();

const promptLink = computed(() => promptLinkFor(props.content));
const copyLabel = computed(() => t('aiAssistant.chatPage.message.copy'));
const promptLinkLabel = computed(() => t('aiAssistant.chatPage.message.copyPromptLink'));

const copiedMessage = ref(false);
const copiedPromptLink = ref(false);
let messageTimer: ReturnType<typeof setTimeout> | null = null;
let promptLinkTimer: ReturnType<typeof setTimeout> | null = null;

async function writeClipboard(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

async function copyMessage() {
  if (!props.content.trim()) return;
  if (!(await writeClipboard(props.content))) return;
  copiedMessage.value = true;
  if (messageTimer) clearTimeout(messageTimer);
  messageTimer = setTimeout(() => {
    copiedMessage.value = false;
  }, 1600);
}

async function copyPromptLink() {
  const link = promptLink.value;
  if (!link) return;
  if (!(await writeClipboard(link))) return;
  copiedPromptLink.value = true;
  if (promptLinkTimer) clearTimeout(promptLinkTimer);
  promptLinkTimer = setTimeout(() => {
    copiedPromptLink.value = false;
  }, 1600);
}

onBeforeUnmount(() => {
  if (messageTimer) clearTimeout(messageTimer);
  if (promptLinkTimer) clearTimeout(promptLinkTimer);
});
</script>
