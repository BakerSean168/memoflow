<script setup lang="ts" generic="T">
import { shallowRef, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { List } from '@lucide/vue';
import { Button, Popover, PopoverContent, PopoverTrigger } from '@memoflow/ui-vue-shadcn';

const props = defineProps<{
  title: string;
  total: number;
  load: () => Promise<readonly T[]>;
  itemKey: (item: T) => string;
}>();

defineSlots<{ row(props: { item: T; close: () => void }): unknown }>();
const { t } = useI18n();
const open = ref(false);
const items = shallowRef<readonly T[]>([]);
const status = ref<'loading' | 'ready' | 'error'>('loading');
let generation = 0;

async function loadItems() {
  const request = ++generation;
  status.value = 'loading';
  items.value = [];
  try {
    const result = await props.load();
    if (!open.value || request !== generation) return;
    items.value = result;
    status.value = 'ready';
  } catch {
    if (open.value && request === generation) status.value = 'error';
  }
}

function close() {
  open.value = false;
}

watch(open, (visible) => {
  if (visible) void loadItems();
  else ++generation;
});
</script>

<template>
  <Popover v-model:open="open">
    <PopoverTrigger as-child>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        class="h-7 gap-1 rounded-full px-2 font-normal"
        :aria-label="`${title}: ${t('common.linkedCollectionCount', { count: total })}`"
      >
        <List class="size-4" aria-hidden="true" />
        {{ t('common.linkedCollectionCount', { count: total }) }}
      </Button>
    </PopoverTrigger>
    <PopoverContent align="start" class="w-104 max-w-full p-3" :aria-label="title">
      <h3 class="mb-2 text-sm font-semibold">{{ title }}</h3>
      <p v-if="status === 'loading'" role="status" class="text-sm text-muted-foreground">
        {{ t('common.loading') }}
      </p>
      <div v-else-if="status === 'error'" class="flex items-center justify-between gap-2">
        <p role="alert" class="text-sm text-muted-foreground">
          {{ t('common.linkedCollectionLoadFailed') }}
        </p>
        <Button type="button" variant="outline" size="sm" @click="loadItems">
          {{ t('common.retry') }}
        </Button>
      </div>
      <p v-else-if="!items.length" class="text-sm text-muted-foreground">
        {{ t('common.noData') }}
      </p>
      <ul v-else class="max-h-80 space-y-1 overflow-y-auto scrollbar-gutter-stable">
        <li v-for="item in items" :key="itemKey(item)">
          <slot name="row" :item="item" :close="close" />
        </li>
      </ul>
    </PopoverContent>
  </Popover>
</template>
