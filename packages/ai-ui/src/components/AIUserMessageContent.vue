<template>
  <div>
    <div
      class="relative"
      :class="collapsed ? 'max-h-44 overflow-hidden' : ''"
      :style="clipStyle"
      data-testid="ai-user-message-body"
      :data-thread-find-fold="collapsed ? '' : undefined"
      @beforematch="revealedForFind = true"
      :data-collapsed="collapsed ? 'true' : 'false'"
      :data-collapsible="tallEnough ? 'true' : 'false'"
    >
      <p data-thread-find-text ref="contentRef" class="whitespace-pre-wrap break-words">
        {{ content }}
      </p>
    </div>
    <div v-if="tallEnough" class="mt-1.5 flex justify-end">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        class="-me-1 text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        :aria-expanded="!collapsed"
        data-testid="ai-user-message-fold-toggle"
        @click="toggleFold"
      >
        {{
          !collapsed
            ? t('aiAssistant.chatPage.message.showLess')
            : t('aiAssistant.chatPage.message.showFullMessage')
        }}
      </Button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn/components/ui/button';
import {
  USER_MESSAGE_FADE_HEIGHT_REM,
  useTallEnoughToFold,
} from '../composables/useUserMessageFold';

const props = defineProps<{ content: string; findActive?: boolean }>();
const { t } = useI18n();

const expanded = ref(false);
const revealedForFind = ref(false);
watch(
  () => props.findActive,
  (active) => {
    if (!active) revealedForFind.value = false;
  },
);
const { contentRef, tallEnough } = useTallEnoughToFold(() => props.content.trim().length > 0);
const collapsed = computed(() => tallEnough.value && !expanded.value && !revealedForFind.value);

function toggleFold() {
  expanded.value = collapsed.value;
  revealedForFind.value = false;
}

const clipStyle = computed(() => {
  if (!collapsed.value) return undefined;
  const mask = `linear-gradient(to bottom, black calc(100% - ${USER_MESSAGE_FADE_HEIGHT_REM}rem), transparent)`;
  return { maskImage: mask, WebkitMaskImage: mask };
});
</script>
