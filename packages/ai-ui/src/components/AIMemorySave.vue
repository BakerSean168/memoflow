<script setup lang="ts">
import { computed, inject, ref, shallowRef } from 'vue';
import { useI18n } from 'vue-i18n';
import { BookmarkPlus } from '@lucide/vue';
import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  RadioGroup,
  RadioGroupItem,
  Textarea,
} from '@memoflow/ui-vue-shadcn';
import { MEMORY_MAX_TEXT_CHARS, type MemoryWriteDraft } from '@memoflow/ai-contracts';
import { ChatMemoryKey, targetOf } from '../composables/useChatMemory';

const props = defineProps<{ content: string }>();
const { t } = useI18n();
const memory = inject(ChatMemoryKey, undefined);

const open = ref(false);
const text = ref('');
const targetId = ref('');
const draft = shallowRef<MemoryWriteDraft>();
const preparedKey = ref('');
const busy = ref(false);
const notice = ref('');
const savedSource = ref('');

const writable = computed(() => memory?.writable.value ?? []);
const target = computed(() =>
  writable.value.find((binding) => binding.bindingId === targetId.value),
);
const currentKey = computed(() => JSON.stringify([text.value, targetId.value]));
const draftStale = computed(() => !!draft.value && preparedKey.value !== currentKey.value);
const overLimit = computed(() => props.content.length > MEMORY_MAX_TEXT_CHARS);

function show() {
  text.value = props.content.slice(0, MEMORY_MAX_TEXT_CHARS);
  targetId.value = memory?.defaultWritable.value?.bindingId ?? '';
  draft.value = undefined;
  preparedKey.value = '';
  notice.value = '';
  savedSource.value = '';
  open.value = true;
}
async function prepare() {
  if (!memory || !target.value || busy.value || !text.value.trim()) return;
  busy.value = true;
  notice.value = '';
  try {
    const result = await memory.prepare({ ...targetOf(target.value), text: text.value });
    if (result.status === 'ok') {
      draft.value = result.value;
      preparedKey.value = currentKey.value;
    } else {
      draft.value = undefined;
      notice.value = t('aiAssistant.memory.prepareFailed', {
        name: target.value.displayName,
        reason: t(`aiAssistant.memory.${result.status}`),
      });
    }
  } finally {
    busy.value = false;
  }
}
async function confirmSave() {
  if (!memory || !draft.value || draftStale.value || busy.value || savedSource.value) return;
  busy.value = true;
  notice.value = '';
  try {
    const result = await memory.confirm(draft.value);
    if (result.status === 'saved') {
      savedSource.value = result.sourceId;
      notice.value = t('aiAssistant.memory.savedReceipt', {
        name: draft.value.displayName,
        sourceId: result.sourceId,
      });
    } else if (result.status === 'unknown') {
      notice.value = t('aiAssistant.memory.saveUnknown', { name: draft.value.displayName });
    } else {
      notice.value = t('aiAssistant.memory.saveFailed', {
        name: draft.value.displayName,
        reason: t(`aiAssistant.memory.${result.status}`),
      });
    }
  } finally {
    busy.value = false;
  }
}
function close(next: boolean) {
  if (!next && memory && draft.value && !savedSource.value && !busy.value) {
    void memory.cancel(draft.value);
    draft.value = undefined;
  }
  open.value = next;
}
</script>

<template>
  <template v-if="memory?.agent.value">
    <Button
      type="button"
      variant="ghost"
      size="sm"
      class="px-2"
      data-testid="memory-save-trigger"
      :aria-label="t('aiAssistant.memory.saveAsMemory')"
      :title="t('aiAssistant.memory.saveAsMemory')"
      @click="show"
    >
      <BookmarkPlus class="size-4" aria-hidden="true" />
    </Button>
    <Dialog :open="open" @update:open="close">
      <DialogContent class="max-w-lg" data-testid="memory-save-dialog">
        <DialogHeader>
          <DialogTitle>{{ t('aiAssistant.memory.saveTitle') }}</DialogTitle>
          <DialogDescription>{{ t('aiAssistant.memory.saveDescription') }}</DialogDescription>
        </DialogHeader>
        <div class="space-y-3 text-sm">
          <p v-if="!writable.length" role="status" class="text-muted-foreground">
            {{ t('aiAssistant.memory.noWritable') }}
          </p>
          <template v-else>
            <div class="space-y-2">
              <Label for="memory-save-body">{{ t('aiAssistant.memory.body') }}</Label>
              <Textarea
                id="memory-save-body"
                v-model="text"
                :rows="6"
                :maxlength="MEMORY_MAX_TEXT_CHARS"
              />
              <p v-if="overLimit" class="text-xs text-muted-foreground">
                {{ t('aiAssistant.memory.bodyTruncated', { max: MEMORY_MAX_TEXT_CHARS }) }}
              </p>
            </div>
            <fieldset class="space-y-2">
              <legend class="text-sm font-medium">{{ t('aiAssistant.memory.writeTarget') }}</legend>
              <RadioGroup v-model="targetId" class="gap-2">
                <Label
                  v-for="binding in writable"
                  :key="binding.bindingId"
                  class="flex items-center gap-2 font-normal"
                >
                  <RadioGroupItem :value="binding.bindingId" />
                  <span class="min-w-0 flex-1 truncate">{{ binding.displayName }}</span>
                  <Badge v-if="binding.defaultWrite" variant="secondary">
                    {{ t('aiAssistant.memory.defaultWrite') }}
                  </Badge>
                </Label>
              </RadioGroup>
            </fieldset>
            <div v-if="draft" class="space-y-2 rounded-lg border p-3" data-testid="memory-draft">
              <p class="font-medium">
                {{
                  t('aiAssistant.memory.draftTarget', {
                    name: draft.displayName,
                    sourceId: draft.sourceId,
                  })
                }}
              </p>
              <p class="text-xs text-muted-foreground">
                {{ t('aiAssistant.memory.draftScope') }}
              </p>
              <p class="text-xs text-muted-foreground">
                {{
                  t('aiAssistant.memory.draftAgents', {
                    agents: draft.accessibleAgentInstanceIds.join(', '),
                  })
                }}
              </p>
              <p v-if="draftStale" role="status" class="text-xs">
                {{ t('aiAssistant.memory.draftStale') }}
              </p>
            </div>
          </template>
          <p v-if="notice" role="status" class="break-words text-xs">{{ notice }}</p>
        </div>
        <DialogFooter class="gap-2">
          <Button variant="ghost" :disabled="busy" @click="close(false)">
            {{ t('aiAssistant.memory.cancel') }}
          </Button>
          <Button
            v-if="writable.length && !savedSource"
            variant="outline"
            :disabled="busy || !text.trim() || !target"
            @click="prepare"
          >
            {{ draft ? t('aiAssistant.memory.reprepare') : t('aiAssistant.memory.prepare') }}
          </Button>
          <Button
            v-if="writable.length && !savedSource"
            :disabled="busy || !draft || draftStale"
            data-testid="memory-save-confirm"
            @click="confirmSave"
          >
            {{ busy ? t('common.loading') : t('aiAssistant.memory.confirmSave') }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </template>
</template>
