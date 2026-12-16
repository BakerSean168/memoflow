<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue';
import { useI18n } from 'vue-i18n';
import { BookOpen, Search, X } from '@lucide/vue';
import {
  Badge,
  Button,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Skeleton,
} from '@memoflow/ui-vue-shadcn';
import type { MemoryBindingSummary, MemoryPreview } from '@memoflow/ai-contracts';
import { targetOf, type ChatMemoryContext } from '../composables/useChatMemory';

const props = defineProps<{ memory: ChatMemoryContext }>();
const { t } = useI18n();
const memory = props.memory;

const open = ref(false);
const queries = ref<Record<string, string>>({});
const busy = ref(false);
const notice = ref('');
type Consent = {
  binding: MemoryBindingSummary;
  operation: 'search' | 'get';
  query: string;
};
const consent = shallowRef<Consent>();
const preview = shallowRef<{ binding: MemoryBindingSummary; value: MemoryPreview }>();

const catalogError = computed(() =>
  memory.catalog.value && memory.catalog.value.status !== 'ok' ? memory.catalog.value.status : '',
);
const selectedRefs = computed(() => new Set(memory.selection.items.value.map((item) => item.ref)));
const selectedTokens = computed(() =>
  memory.selection.items.value.reduce((sum, item) => sum + item.tokenCount, 0),
);

function kindLabel(binding: MemoryBindingSummary) {
  const kind = memory.source(binding)?.kind;
  return kind ? t(`aiAssistant.memory.${kind}`) : t('common.unknown');
}
function askConsent(binding: MemoryBindingSummary, operation: 'search' | 'get') {
  const query = (queries.value[binding.bindingId] ?? '').trim();
  if (operation === 'search' && !query) return;
  notice.value = '';
  preview.value = undefined;
  consent.value = { binding, operation, query };
}
function refuseConsent() {
  // Refusing must not issue any query: the consent step is the only gate to preview().
  consent.value = undefined;
  notice.value = t('aiAssistant.memory.consentRefused');
}
async function confirmConsent() {
  const pending = consent.value;
  if (!pending || busy.value) return;
  busy.value = true;
  notice.value = '';
  try {
    const result = await memory.preview(
      pending.operation === 'search'
        ? { ...targetOf(pending.binding), operation: 'search', query: pending.query }
        : { ...targetOf(pending.binding), operation: 'get' },
    );
    consent.value = undefined;
    if (result.status === 'ok') {
      preview.value = { binding: pending.binding, value: result.value };
    } else {
      notice.value = t('aiAssistant.memory.previewFailed', {
        name: pending.binding.displayName,
        reason: t(`aiAssistant.memory.${result.status}`),
      });
    }
  } finally {
    busy.value = false;
  }
}
function toggleItem(item: MemoryPreview['items'][number]) {
  if (!preview.value) return;
  const outcome = memory.selection.toggle(
    preview.value.value,
    preview.value.binding.displayName,
    item,
  );
  notice.value =
    outcome === 'full'
      ? t('aiAssistant.memory.selectionFull')
      : outcome === 'expired'
        ? t('aiAssistant.memory.previewExpired', { name: preview.value.binding.displayName })
        : '';
}
</script>

<template>
  <Popover v-model:open="open">
    <PopoverTrigger as-child>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="gap-1 px-2"
        data-testid="memory-picker-trigger"
        :aria-label="t('aiAssistant.memory.picker')"
        :title="t('aiAssistant.memory.picker')"
      >
        <BookOpen class="size-4" aria-hidden="true" />
        <Badge v-if="memory.selection.items.value.length" variant="secondary">
          {{ memory.selection.items.value.length }}
        </Badge>
      </Button>
    </PopoverTrigger>
    <PopoverContent
      class="max-h-[70vh] w-96 max-w-[calc(100vw-2rem)] overflow-y-auto p-3"
      align="start"
      data-testid="memory-picker"
    >
      <div class="space-y-3 text-sm">
        <div>
          <p class="font-medium">{{ t('aiAssistant.memory.pickerTitle') }}</p>
          <p class="text-xs text-muted-foreground">
            {{ t('aiAssistant.memory.recipient', { agent: memory.agentName.value ?? '' }) }}
          </p>
        </div>
        <p v-if="notice" role="status" class="text-xs">{{ notice }}</p>

        <div v-if="memory.catalogLoading.value" class="space-y-2" aria-busy="true">
          <Skeleton class="h-4 w-2/3" />
          <Skeleton class="h-4 w-1/2" />
          <p role="status" class="text-xs text-muted-foreground">{{ t('common.loading') }}</p>
        </div>
        <div v-else-if="catalogError" class="space-y-2">
          <p role="status" class="text-xs">
            {{
              t('aiAssistant.memory.catalogFailed', {
                reason: t(`aiAssistant.memory.${catalogError}`),
              })
            }}
          </p>
          <Button size="sm" variant="outline" @click="memory.refresh()">
            {{ t('aiAssistant.memory.retry') }}
          </Button>
        </div>
        <p v-else-if="!memory.bindings.value.length" class="text-xs text-muted-foreground">
          {{ t('aiAssistant.memory.pickerEmpty') }}
        </p>

        <template v-else>
          <ul class="divide-y">
            <li
              v-for="binding in memory.bindings.value"
              :key="binding.bindingId"
              class="space-y-2 py-2"
            >
              <div class="flex flex-wrap items-center gap-2">
                <span class="min-w-0 flex-1 truncate font-medium">{{ binding.displayName }}</span>
                <Badge variant="outline">{{ kindLabel(binding) }}</Badge>
                <Badge variant="secondary">{{ t(`aiAssistant.memory.${binding.access}`) }}</Badge>
                <Badge v-if="binding.defaultWrite" variant="secondary">
                  {{ t('aiAssistant.memory.defaultWrite') }}
                </Badge>
              </div>
              <div
                v-if="memory.source(binding)?.capabilities.search"
                class="flex items-center gap-2"
              >
                <Input
                  v-model="queries[binding.bindingId]"
                  class="min-w-0 flex-1"
                  :placeholder="t('aiAssistant.memory.searchPlaceholder')"
                  :aria-label="t('aiAssistant.memory.searchIn', { name: binding.displayName })"
                  @keydown.enter.prevent="askConsent(binding, 'search')"
                />
                <Button
                  size="sm"
                  variant="outline"
                  :disabled="busy || !(queries[binding.bindingId] ?? '').trim()"
                  @click="askConsent(binding, 'search')"
                >
                  <Search class="size-4" aria-hidden="true" />
                  {{ t('aiAssistant.memory.search') }}
                </Button>
              </div>
              <Button
                v-if="memory.source(binding)?.capabilities.get"
                size="sm"
                variant="outline"
                :disabled="busy"
                @click="askConsent(binding, 'get')"
              >
                {{ t('aiAssistant.memory.previewAll') }}
              </Button>
            </li>
          </ul>

          <div
            v-if="consent"
            class="space-y-2 rounded-lg border p-3"
            role="group"
            :aria-label="t('aiAssistant.memory.consentTitle')"
            data-testid="memory-consent"
          >
            <p class="font-medium">{{ t('aiAssistant.memory.consentTitle') }}</p>
            <p class="text-xs text-muted-foreground">
              {{
                t('aiAssistant.memory.consentBody', {
                  destination: consent.binding.displayName,
                  sourceId: consent.binding.sourceId,
                  agent: memory.agentName.value ?? '',
                  scope:
                    consent.operation === 'search'
                      ? t('aiAssistant.memory.consentQuery', { query: consent.query })
                      : t('aiAssistant.memory.consentAll'),
                })
              }}
            </p>
            <div class="flex flex-wrap gap-2">
              <Button size="sm" :disabled="busy" @click="confirmConsent">
                {{ busy ? t('common.loading') : t('aiAssistant.memory.consentConfirm') }}
              </Button>
              <Button size="sm" variant="ghost" :disabled="busy" @click="refuseConsent">
                {{ t('aiAssistant.memory.consentRefuse') }}
              </Button>
            </div>
          </div>

          <div v-if="preview" class="space-y-2" data-testid="memory-preview">
            <div class="flex items-center gap-2">
              <p class="min-w-0 flex-1 text-xs text-muted-foreground">
                {{
                  t('aiAssistant.memory.previewMeta', {
                    name: preview.binding.displayName,
                    agent: memory.agentName.value ?? '',
                    tokens: selectedTokens,
                  })
                }}
              </p>
              <Button
                size="sm"
                variant="ghost"
                class="px-2"
                :aria-label="t('aiAssistant.memory.closePreview')"
                @click="preview = undefined"
              >
                <X class="size-4" aria-hidden="true" />
              </Button>
            </div>
            <p v-if="!preview.value.items.length" class="text-xs text-muted-foreground">
              {{ t('aiAssistant.memory.previewEmpty', { name: preview.binding.displayName }) }}
            </p>
            <ul v-else class="space-y-2">
              <li v-for="item in preview.value.items" :key="item.ref">
                <Button
                  type="button"
                  variant="outline"
                  class="h-auto w-full justify-start whitespace-normal p-2 text-left"
                  :aria-pressed="selectedRefs.has(item.ref)"
                  @click="toggleItem(item)"
                >
                  <span class="min-w-0 flex-1 space-y-1">
                    <span class="block break-words text-xs">{{ item.text }}</span>
                    <span class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span>{{ t('aiAssistant.memory.tokens', { count: item.tokenCount }) }}</span>
                      <Badge v-if="item.truncated" variant="outline">
                        {{ t('aiAssistant.memory.truncated') }}
                      </Badge>
                      <span v-if="selectedRefs.has(item.ref)">
                        {{ t('aiAssistant.memory.selectedRemove') }}
                      </span>
                    </span>
                  </span>
                </Button>
              </li>
            </ul>
          </div>
        </template>
      </div>
    </PopoverContent>
  </Popover>
</template>
