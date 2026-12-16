<script setup lang="ts">
import type { MemoryDeliveryReceipt } from '@memoflow/ai-contracts';
import { useI18n } from 'vue-i18n';

defineProps<{receipt: MemoryDeliveryReceipt}>();
const { t } = useI18n();
</script>

<template>
  <details class="mt-2 break-words text-xs text-muted-foreground" data-testid="memory-receipt">
    <summary class="cursor-pointer">{{ t('aiAssistant.memory.receipt') }} · {{ t('aiAssistant.memory.' + receipt.status) }}</summary>
    <ol class="mt-1 list-inside list-decimal space-y-1">
      <li v-for="(item, index) in receipt.items" :key="index">
        {{ item.sourceId ?? t('common.unknown') }} · {{ t('aiAssistant.memory.' + item.status) }}
        <span v-if="item.status === 'omitted'"> · {{ t('aiAssistant.memory.' + item.reason) }}</span>
        <span v-else-if="item.truncated"> · {{ t('aiAssistant.memory.truncated') }}</span>
      </li>
    </ol>
  </details>
</template>
