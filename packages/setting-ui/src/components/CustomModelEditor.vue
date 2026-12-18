<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { Plus, Trash2 } from '@lucide/vue';
import { Button, Input } from '@memoflow/ui-vue-shadcn';
import {
  LocalAgentCustomModelsSchema,
  type LocalAgentConnectionInput,
} from '@memoflow/ai-contracts';

defineProps<{ disabled: boolean; hideHeader?: boolean }>();
const models = defineModel<LocalAgentConnectionInput['customModels']>();
const { t } = useI18n();
const valid = computed(() => LocalAgentCustomModelsSchema.safeParse(models.value ?? []).success);
function update(index: number, field: 'slug' | 'name', value: string | number) {
  models.value = models.value?.map((entry, i) =>
    i === index ? { ...entry, [field]: String(value) } : entry,
  );
}
</script>

<template>
  <fieldset
    v-if="!hideHeader || models?.length"
    class="mt-3 min-w-0 space-y-2"
    :disabled="disabled"
  >
    <div v-if="!hideHeader" class="flex items-center justify-between gap-2">
      <span class="text-xs font-medium">{{ t('setting.agentInstances.customModel') }}</span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="h-6 px-1 text-xs"
        data-testid="ai-custom-model-add"
        :disabled="disabled || (models?.length ?? 0) >= 100"
        @click="models = [...(models ?? []), { slug: '' }]"
      >
        <Plus class="mr-1 size-3" />{{ t('setting.agentInstances.addCustomModel') }}
      </Button>
    </div>
    <p v-if="models?.length" class="text-xs text-muted-foreground">
      {{ t('setting.agentInstances.customModelHint') }}
    </p>
    <div v-for="(entry, index) in models" :key="index" class="flex items-center gap-2">
      <Input
        :model-value="entry.slug"
        :maxlength="240"
        :aria-label="t('setting.agentInstances.modelSlug')"
        :placeholder="t('setting.agentInstances.modelSlug')"
        class="h-8 min-w-0 flex-1 font-mono text-xs"
        data-testid="ai-custom-model-slug"
        @update:model-value="update(index, 'slug', $event)"
      />
      <Input
        :model-value="entry.name ?? ''"
        :maxlength="240"
        :aria-label="t('setting.agentInstances.customModelName')"
        :placeholder="t('setting.agentInstances.customModelName')"
        class="h-8 min-w-0 flex-1 text-xs"
        data-testid="ai-custom-model-name"
        @update:model-value="update(index, 'name', $event)"
      />
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        :aria-label="t('setting.agentInstances.removeCustomModel')"
        data-testid="ai-custom-model-remove"
        @click="models = models?.filter((_, i) => i !== index)"
      >
        <Trash2 class="size-3.5" />
      </Button>
    </div>
    <p v-if="!valid" role="alert" class="text-xs text-destructive">
      {{ t('setting.agentInstances.invalidCustomModel') }}
    </p>
  </fieldset>
</template>
