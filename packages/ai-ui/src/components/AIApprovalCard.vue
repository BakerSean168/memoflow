<template>
  <section
    class="mb-3 min-w-0 rounded-xl border border-border p-3"
    data-testid="ai-tool-approval"
    :aria-label="t('aiAssistant.chatPage.tools.approvalTitle')"
  >
    <p class="break-words text-sm font-medium">
      {{ t(`aiAssistant.chatPage.tools.capabilities.${approval.toolName}`) }}
    </p>
    <p class="mt-1 text-xs text-muted-foreground" role="status">
      {{ t(`aiAssistant.chatPage.tools.${approval.status}`) }}
    </p>
    <p v-if="approval.status === 'pending'" class="mt-1 text-xs text-muted-foreground">
      {{ t('aiAssistant.chatPage.tools.impact') }}
    </p>
    <p v-if="approval.errorMessage" role="alert" class="mt-2 break-words text-xs text-destructive">
      {{ approval.errorMessage }}
    </p>
    <div
      v-if="approval.status === 'pending' || approval.status === 'sending'"
      class="mt-3 flex flex-wrap gap-2"
    >
      <Button
        type="button"
        size="lg"
        class="px-3"
        :disabled="approval.status !== 'pending'"
        data-testid="ai-tool-approve"
        @click="emit('decision', approval, 'approve')"
      >
        {{ t('aiAssistant.chatPage.tools.approve') }}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="lg"
        class="px-3"
        :disabled="approval.status !== 'pending'"
        data-testid="ai-tool-decline"
        @click="emit('decision', approval, 'decline')"
      >
        {{ t('aiAssistant.chatPage.tools.decline') }}
      </Button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import type { ChatToolApproval } from '../composables/types';

defineProps<{ approval: ChatToolApproval }>();
const emit = defineEmits<{
  decision: [approval: ChatToolApproval, decision: 'approve' | 'decline'];
}>();
const { t } = useI18n();
</script>
