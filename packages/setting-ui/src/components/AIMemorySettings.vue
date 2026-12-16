<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronDown } from '@lucide/vue';
import { Button, Textarea } from '@memoflow/ui-vue-shadcn';
import {
  MEMORY_MAX_TEXT_CHARS,
  type AgentInstance,
  type MemoryBindingSummary,
  type MemoryRequest,
  type MemoryResult,
  type MemorySelection,
} from '@memoflow/ai-contracts';
import { settingUiHost } from '../setting-ui-host';

const props = defineProps<{ agent: AgentInstance | null }>();
const emit = defineEmits<{ changed: [] }>();
const { t } = useI18n();
const client = settingUiHost.memoryClient;
const controller = new AbortController();
const { signal } = controller;
onBeforeUnmount(() => controller.abort());

const expanded = ref(false);
const busy = ref(false);
const notice = ref('');
const catalog = shallowRef<Extract<MemoryResult<'discover'>, {status:'ok'}>['value']>();
const bindings = computed(() => catalog.value?.bindings.filter(b => b.agentInstanceId === props.agent?.instanceId) ?? []);
const sourceId = ref('');
const source = computed(() => catalog.value?.sources.find(s => s.sourceId === sourceId.value));
const selection = shallowRef<MemorySelection>();
const text = ref('');
const write = ref(false);
const defaultWrite = ref(false);
const editing = shallowRef<MemoryBindingSummary>();

function clearForm(id = '') {
  sourceId.value = id;
  text.value = '';
  selection.value = undefined;
  editing.value = undefined;
  write.value = false;
  defaultWrite.value = false;
}
function edit(binding: MemoryBindingSummary) {
  clearForm(binding.sourceId);
  editing.value = binding;
  write.value = binding.access === 'read_write';
  defaultWrite.value = binding.defaultWrite;
}
async function run(action: (agentInstanceId: string) => Promise<void>) {
  if (!props.agent || busy.value || signal.aborted) return;
  busy.value = true;
  notice.value = '';
  try {
    await action(props.agent.instanceId);
  } catch {
    notice.value = 'unavailable';
  } finally {
    busy.value = false;
  }
}
async function load(agentInstanceId: string) {
  catalog.value = undefined;
  const result = await client!.discover({ agentInstanceId }, signal);
  if (signal.aborted) return;
  if (result.status === 'ok') catalog.value = result.value;
  else notice.value = result.status;
}
function toggle() {
  expanded.value = !expanded.value;
  clearForm();
  if (expanded.value) void run(load);
}
function select() {
  selection.value = undefined;
  void run(async agentInstanceId => {
    const result = await client!.select({ agentInstanceId, sourceId: sourceId.value }, signal);
    if (signal.aborted) return;
    if (result.status === 'ok') selection.value = result.value;
    else notice.value = result.status;
  });
}
function change(binding?: MemoryBindingSummary) {
  void run(async agentInstanceId => {
    let result: MemoryResult<'revoke'> | MemoryResult<'bind'>;
    if (binding) {
      const { bindingId, bindingVersion } = binding;
      result = await client!.revoke({ agentInstanceId, bindingId, bindingVersion }, signal);
    } else {
      if (!source.value) return;
      let input: MemoryRequest<'bind'>['input'];
      if (editing.value) {
        const { bindingId, bindingVersion } = editing.value;
        input = { kind: 'existing', bindingId, bindingVersion };
      } else if (source.value.kind === 'text') {
        if (!text.value.trim()) return;
        input = { kind: 'text', text: text.value };
      } else {
        if (!selection.value || selection.value.expiresAt <= Date.now()) {
          selection.value = undefined;
          notice.value = 'expired';
          return;
        }
        input = { kind: 'selection', selectionId: selection.value.selectionId };
      }
      const writable = write.value && source.value.capabilities.remember;
      result = await client!.bind({
        agentInstanceId, sourceId: sourceId.value, input,
        access: writable ? 'read_write' : 'read',
        defaultWrite: !!writable && defaultWrite.value,
      }, signal);
    }
    if (signal.aborted) return;
    if (result.status !== 'ok') {
      notice.value = result.status;
      return;
    }
    clearForm();
    notice.value = binding ? 'disconnected' : 'authorized';
    emit('changed');
    await load(agentInstanceId);
  });
}
</script>

<template>
  <div data-testid="ai-memory-settings" class="space-y-3 break-words text-sm">
    <p class="text-xs text-muted-foreground">{{ t('aiAssistant.memory.native') }}</p>
    <p v-if="!client || !agent" role="status" class="text-muted-foreground">
      {{ t(client ? 'aiAssistant.memory.noAgent' : 'aiAssistant.memory.unsupported') }}
    </p>
    <template v-else>
      <Button type="button" variant="outline" size="sm" class="max-w-full" :aria-expanded="expanded" :disabled="busy" @click="toggle">
        <span class="truncate">{{ t('aiAssistant.memory.manage', { agent: agent.name }) }}</span>
        <ChevronDown class="size-4" :class="{ 'rotate-180': expanded }" aria-hidden="true" />
      </Button>
      <div v-if="expanded" class="space-y-3">
        <p class="text-xs text-muted-foreground">{{ t('aiAssistant.memory.scope', { agents: agent.instanceId }) }}</p>
        <p v-if="busy || notice" role="status">{{ busy ? t('common.loading') : t('aiAssistant.memory.' + notice) }}</p>
        <template v-if="catalog">
          <p v-if="!bindings.length" class="text-muted-foreground">{{ t('aiAssistant.memory.empty') }}</p>
          <ul class="divide-y">
            <li v-for="binding in bindings" :key="binding.bindingId" class="flex flex-wrap items-center gap-2 py-2">
              <div class="min-w-0 flex-1 basis-44">
                <p class="font-medium">{{ binding.displayName }}</p>
                <p class="text-xs text-muted-foreground">
                  {{ binding.sourceId }} · {{ t('aiAssistant.memory.' + binding.access) }} · {{ t('aiAssistant.memory.' + binding.state) }}
                  <span v-if="binding.defaultWrite"> · {{ t('aiAssistant.memory.defaultWrite') }}</span>
                </p>
              </div>
              <Button v-if="binding.state === 'active'" size="sm" variant="outline" :disabled="busy" @click="edit(binding)">{{ t('aiAssistant.memory.edit') }}</Button>
              <Button variant="ghost" size="sm" :disabled="busy" @click="change(binding)">{{ t('aiAssistant.memory.disconnect') }}</Button>
            </li>
          </ul>
          <p v-if="!catalog.sources.length">{{ t('aiAssistant.memory.unavailable') }}</p>
          <fieldset v-else class="min-w-0 space-y-3 rounded-lg border p-3" :disabled="busy">
            <legend class="px-1 font-medium">{{ editing?.displayName ?? t('aiAssistant.memory.add') }}</legend>
            <select v-if="!editing" :value="sourceId" class="h-9 w-full rounded-md border bg-background px-2" :aria-label="t('aiAssistant.memory.source')" @change="clearForm(($event.target as HTMLSelectElement).value)">
              <option value="">{{ t('aiAssistant.memory.source') }}</option>
              <option v-for="s in catalog.sources" :key="s.sourceId" :value="s.sourceId">{{ t('aiAssistant.memory.' + s.kind) }} · {{ s.displayName }}</option>
            </select>
            <template v-if="source">
              <p class="text-xs text-muted-foreground">{{ source.sourceId }} · {{ t(source.capabilities.remember ? 'aiAssistant.memory.read_write' : 'aiAssistant.memory.read') }}</p>
              <template v-if="!editing">
                <Textarea v-if="source.kind === 'text'" v-model="text" :maxlength="MEMORY_MAX_TEXT_CHARS" :aria-label="t('aiAssistant.memory.body')" :placeholder="t('aiAssistant.memory.body')" />
                <div v-else class="flex flex-wrap items-center gap-2">
                  <Button variant="outline" size="sm" @click="select">{{ t(source.kind === 'file' ? 'aiAssistant.memory.pickFile' : 'aiAssistant.memory.pickService') }}</Button>
                  <span role="status">{{ selection?.displayName }}</span>
                </div>
              </template>
              <label v-if="source.capabilities.remember" class="flex items-center gap-2">
                <input v-model="write" type="checkbox" />{{ t('aiAssistant.memory.allowWrite') }}
              </label>
              <label v-if="source.capabilities.remember && write" class="flex items-center gap-2">
                <input v-model="defaultWrite" type="checkbox" />{{ t('aiAssistant.memory.defaultWrite') }}
              </label>
              <div class="flex flex-wrap gap-2">
                <Button size="sm" :disabled="!editing && (source.kind === 'text' ? !text.trim() : !selection)" @click="change()">{{ t('aiAssistant.memory.authorize') }}</Button>
                <Button variant="ghost" size="sm" @click="clearForm()">{{ t('aiAssistant.memory.cancel') }}</Button>
              </div>
            </template>
          </fieldset>
        </template>
      </div>
    </template>
  </div>
</template>
