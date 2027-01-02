<script setup lang="ts">
/**
 * Settings section navigation (Issue #927 shell).
 *
 * Owns the section-name filter only: the search box narrows the visible rows,
 * it does not search inside a section. Sections keep their existing order and
 * labels from the shell; `settings-tab-{value}` remains the stable E2E contract.
 */
import { computed, ref, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import { Search, X } from '@lucide/vue';
import {
  DEFAULT_LIST_AUTO_ANIMATE_OPTIONS,
  LinearSidebarItem,
  Motion,
  vAutoAnimate,
} from '@memoflow/ui-vue-shadcn';
import { Button } from '@memoflow/ui-vue-shadcn/components/ui/button';
import { Input } from '@memoflow/ui-vue-shadcn/components/ui/input';

export interface SettingsNavigationItem {
  value: string;
  label: string;
  group?: string;
  groupLabel?: string;
  icon?: Component;
}

interface SettingsNavigationSection {
  key: string;
  label?: string;
  items: SettingsNavigationItem[];
}

const props = defineProps<{
  items: readonly SettingsNavigationItem[];
  active: string;
}>();
const emit = defineEmits<{
  select: [value: string];
}>();
const { t } = useI18n();

const query = ref('');
const normalizedQuery = computed(() => query.value.trim().toLowerCase());
const visibleItems = computed(() =>
  normalizedQuery.value
    ? props.items.filter((item) => item.label.toLowerCase().includes(normalizedQuery.value))
    : props.items,
);

const groupedSections = computed<SettingsNavigationSection[]>(() => {
  const sections: SettingsNavigationSection[] = [];
  for (const item of visibleItems.value) {
    const key = item.group ?? '__default__';
    const current = sections[sections.length - 1];
    if (current && current.key === key) {
      current.items.push(item);
    } else {
      sections.push({
        key,
        label: item.groupLabel,
        items: [item],
      });
    }
  }
  return sections;
});

function clearQuery(): void {
  query.value = '';
}

function select(value: string): void {
  // Restore the full list so the section that was just picked stays reachable.
  clearQuery();
  emit('select', value);
}
</script>

<template>
  <div class="flex h-full min-h-0 flex-col bg-sidebar/70" data-testid="settings-navigation">
    <div class="shrink-0 px-3 pb-1 pt-3">
      <div
        class="flex h-8 items-center gap-2 rounded-md px-2 py-1.5 text-sm text-muted-foreground transition-colors focus-within:bg-[hsl(var(--hover))] hover:bg-[hsl(var(--hover))]"
      >
        <Search class="size-4 shrink-0 text-muted-foreground/80" aria-hidden="true" />
        <Input
          v-model="query"
          type="text"
          class="h-auto min-w-0 flex-1 rounded-none border-0 bg-transparent p-0 text-sm text-foreground shadow-none focus-visible:ring-0"
          :placeholder="t('setting.navSearch.placeholder')"
          :aria-label="t('setting.navSearch.label')"
          data-testid="settings-nav-search"
          @keydown.esc.stop="clearQuery"
        />
        <Button
          v-if="query"
          type="button"
          variant="ghost"
          size="icon"
          class="size-4 shrink-0 rounded-sm text-muted-foreground hover:bg-transparent hover:text-foreground"
          :aria-label="t('setting.navSearch.clear')"
          data-testid="settings-nav-search-clear"
          @click="clearQuery"
        >
          <X class="size-3" aria-hidden="true" />
        </Button>
      </div>
    </div>

    <nav
      v-auto-animate="DEFAULT_LIST_AUTO_ANIMATE_OPTIONS"
      class="min-h-0 flex-1 space-y-3 overflow-y-auto scrollbar-gutter-stable px-3 py-2"
      :aria-label="t('setting.title')"
    >
      <div
        v-for="section in groupedSections"
        :key="section.key"
        class="space-y-0.5"
        :data-testid="
          section.key !== '__default__' ? `settings-nav-group-${section.key}` : undefined
        "
      >
        <div
          v-if="section.label"
          class="px-2.5 pb-1 pt-1 text-[11px] font-medium tracking-wide text-muted-foreground/75 select-none"
        >
          {{ section.label }}
        </div>
        <div v-for="item in section.items" :key="item.value" class="relative">
          <Motion
            v-if="props.active === item.value"
            layout-id="settings-nav-active-indicator"
            :transition="{ type: 'spring', stiffness: 380, damping: 30 }"
            class="pointer-events-none absolute top-1.5 bottom-1.5 left-0 z-10 w-0.5 rounded-full bg-primary"
            aria-hidden="true"
          />
          <LinearSidebarItem
            :label="item.label"
            :active="props.active === item.value"
            :data-testid="`settings-tab-${item.value}`"
            :aria-current="props.active === item.value ? 'page' : undefined"
            class="h-8"
            @click="select(item.value)"
          >
            <template v-if="item.icon" #icon>
              <component
                :is="item.icon"
                class="size-4 shrink-0 transition-colors"
                :class="
                  props.active === item.value ? 'text-foreground' : 'text-muted-foreground/80'
                "
                aria-hidden="true"
              />
            </template>
          </LinearSidebarItem>
        </div>
      </div>
      <p
        v-if="visibleItems.length === 0"
        role="status"
        class="px-2 py-6 text-center text-xs text-muted-foreground"
        data-testid="settings-nav-empty"
      >
        {{ t('setting.navSearch.empty') }}
      </p>
    </nav>
  </div>
</template>
