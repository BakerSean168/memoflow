<script setup lang="ts">
import { computed } from 'vue';
import type { MemoryDeliveryReceipt } from '@memoflow/ai-contracts';
import { useI18n } from 'vue-i18n';
import { Badge } from '@memoflow/ui-vue-shadcn';

const props = defineProps<{ receipt: MemoryDeliveryReceipt }>();
const { t } = useI18n();
// `assembled` means the item entered the turn's context, not that the Agent
// read, adopted or remembered it; `delivered` means the turn reached the
// provider. Failed or cancelled items are "not delivered", never "withdrawn":
// the provider may already hold what was sent.
const assembled = computed(
  () => props.receipt.items.filter((item) => item.status === 'assembled').length,
);
const delivered = computed(
  () => props.receipt.items.filter((item) => item.status === 'delivered').length,
);
const omitted = computed(() => props.receipt.items.length - assembled.value - delivered.value);
</script>

<template>
  <details class="mt-2 break-words text-xs text-muted-foreground" data-testid="memory-receipt">
    <summary class="cursor-pointer">
      {{ t('aiAssistant.memory.receipt') }} · {{ t(`aiAssistant.memory.${receipt.status}`) }} ·
      {{ t('aiAssistant.memory.receiptCounts', { assembled, delivered, omitted }) }}
    </summary>
    <ol class="mt-2 list-inside list-decimal space-y-1">
      <li v-for="(item, index) in receipt.items" :key="index" class="space-x-2">
        <span>{{ item.sourceId ?? t('common.unknown') }}</span>
        <Badge :variant="item.status === 'omitted' ? 'destructive' : 'secondary'">
          {{ t(`aiAssistant.memory.${item.status}`) }}
        </Badge>
        <span v-if="item.status !== 'omitted' && item.truncated">
          {{ t('aiAssistant.memory.truncated') }}
        </span>
        <span v-else-if="item.status === 'omitted'">
          {{
            t('aiAssistant.memory.omittedReason', {
              reason: t(`aiAssistant.memory.${item.reason}`),
            })
          }}
        </span>
      </li>
    </ol>
  </details>
</template>
