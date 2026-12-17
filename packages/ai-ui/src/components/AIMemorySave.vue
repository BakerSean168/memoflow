<script setup lang="ts">
import { computed, inject, onScopeDispose, ref, shallowRef, watch } from 'vue';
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
let pending: AbortController | undefined;
const busy = ref(false);
const notice = ref('');
const finished = ref(false);

const writable = computed(() => memory?.writable.value ?? []);
const target = computed(() =>
  writable.value.find((binding) => binding.bindingId === targetId.value),
);
const draftStale = computed(() => {
  const prepared = draft.value;
  return (
    !!prepared &&
    (prepared.text !== text.value ||
      prepared.bindingId !== targetId.value ||
      prepared.bindingVersion !== target.value?.bindingVersion)
  );
});
const overLimit = computed(() => props.content.length > MEMORY_MAX_TEXT_CHARS);

function show() {
  text.value = props.content.slice(0, MEMORY_MAX_TEXT_CHARS);
  targetId.value = memory?.defaultWritable.value?.bindingId ?? '';
  draft.value = undefined;
  notice.value = '';
  finished.value = false;
  open.value = true;
}
async function prepare() {
  const binding = target.value;
  if (!memory || !binding || busy.value || !text.value.trim()) return;
  const controller = new AbortController();
  pending = controller;
  busy.value = true;
  notice.value = '';
  try {
    const result = await memory.prepare(
      { ...targetOf(binding), text: text.value },
      controller.signal,
    );
    if (controller.signal.aborted) {
      if (result.status === 'ok') void memory.cancel(result.value);
      return;
    }
    if (result.status === 'ok') {
      draft.value = result.value;
    } else {
      draft.value = undefined;
      notice.value = t('aiAssistant.memory.prepareFailed', {
        name: binding.displayName,
        reason: t(`aiAssistant.memory.${result.status}`),
      });
    }
  } finally {
    if (pending === controller) {
      pending = undefined;
      busy.value = false;
    }
  }
}
async function confirmSave() {
  const prepared = draft.value;
  if (!memory || !prepared || draftStale.value || busy.value || finished.value) return;
  busy.value = true;
  notice.value = '';
  try {
    const result = await memory.confirm(prepared);
    if (draft.value !== prepared) return;
    // The host consumes the draft once. Ambiguous writes must not offer a retry.
    draft.value = undefined;
    finished.value = result.status === 'saved' || result.status === 'unknown';
    const name = prepared.displayName;
    if (result.status === 'saved') {
      notice.value = t('aiAssistant.memory.savedReceipt', { name, sourceId: result.sourceId });
    } else if (result.status === 'unknown') {
      notice.value = t('aiAssistant.memory.saveUnknown', { name });
    } else {
      notice.value = t('aiAssistant.memory.saveFailed', {
        name,
        reason: t(`aiAssistant.memory.${result.status}`),
      });
    }
  } finally {
    busy.value = false;
  }
}

function reset() {
  pending?.abort();
  pending = undefined;
  if (memory && draft.value && !busy.value) void memory.cancel(draft.value);
  draft.value = undefined;
  text.value = '';
  notice.value = '';
  busy.value = false;
  open.value = false;
}
function close(next: boolean) {
  if (next) open.value = true;
  else if (!busy.value || pending) reset();
}
if (memory) watch(memory.epoch, reset, { flush: 'sync' });
onScopeDispose(reset);
</script>

<template>
  <template v-if="memory?.agent.value && writable.length">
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
                :disabled="finished || busy"
                :rows="6"
                :maxlength="MEMORY_MAX_TEXT_CHARS"
              />
              <p v-if="overLimit" class="text-xs text-muted-foreground">
                {{ t('aiAssistant.memory.bodyTruncated', { max: MEMORY_MAX_TEXT_CHARS }) }}
              </p>
            </div>
            <fieldset class="space-y-2">
              <legend class="text-sm font-medium">{{ t('aiAssistant.memory.writeTarget') }}</legend>
              <RadioGroup :disabled="finished || busy" v-model="targetId" class="gap-2">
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
            v-if="writable.length && !finished"
            variant="outline"
            :disabled="busy || !text.trim() || !target"
            @click="prepare"
          >
            {{ draft ? t('aiAssistant.memory.reprepare') : t('aiAssistant.memory.prepare') }}
          </Button>
          <Button
            v-if="writable.length && !finished"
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
