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
  </section>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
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
</script>
