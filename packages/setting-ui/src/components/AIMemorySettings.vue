<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronDown } from '@lucide/vue';
import {
  Badge,
  Button,
  Checkbox,
  Label,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Textarea,
  useConfirm,
} from '@memoflow/ui-vue-shadcn';
import {
  MEMORY_MAX_TEXT_CHARS,
  type AgentInstance,
  type MemoryBindingSummary,
  type MemoryRequest,
  type MemoryResult,
  type MemorySelection,
} from '@memoflow/ai-contracts';
import { settingUiHost } from '../setting-ui-host';
import AIMemoryServices from './AIMemoryServices.vue';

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
const catalog = shallowRef<Extract<MemoryResult<'discover'>, { status: 'ok' }>['value']>();
const bindings = computed(
  () => catalog.value?.bindings.filter((b) => b.agentInstanceId === props.agent?.instanceId) ?? [],
);
function supportsWrite(binding: MemoryBindingSummary) {
  return (
    binding.state === 'active' &&
    catalog.value?.sources.some((s) => s.sourceId === binding.sourceId && s.capabilities.remember)
  );
}
const writableBindings = computed(() =>
  bindings.value.filter((b) => b.access === 'read_write' && supportsWrite(b)),
);
const defaultTargetId = computed(
  () => writableBindings.value.find((b) => b.defaultWrite)?.bindingId ?? '',
);
const sourceId = ref('');
const source = computed(() => catalog.value?.sources.find((s) => s.sourceId === sourceId.value));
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
function failureNotice(name: string, status: string) {
  notice.value = t('aiAssistant.memory.actionFailed', {
    name,
    reason: t(`aiAssistant.memory.${status}`),
  });
}
async function run(action: (agentInstanceId: string) => Promise<void>) {
  if (!props.agent || busy.value || signal.aborted) return;
  busy.value = true;
  try {
    await action(props.agent.instanceId);
  } catch {
    failureNotice(props.agent.name, 'unavailable');
  } finally {
    busy.value = false;
  }
}
async function load(agentInstanceId: string) {
  catalog.value = undefined;
  const result = await client!.discover({ agentInstanceId }, signal);
  if (signal.aborted) return;
  if (result.status === 'ok') catalog.value = result.value;
  else failureNotice(props.agent?.name ?? agentInstanceId, result.status);
}
function toggle() {
  expanded.value = !expanded.value;
  clearForm();
  notice.value = '';
  if (expanded.value) void run(load);
}
function retry() {
  notice.value = '';
  void run(load);
}
function selectSource() {
  selection.value = undefined;
  void run(async (agentInstanceId) => {
    const result = await client!.select({ agentInstanceId, sourceId: sourceId.value }, signal);
    if (signal.aborted) return;
    if (result.status === 'ok') selection.value = result.value;
    else failureNotice(source.value?.displayName ?? sourceId.value, result.status);
  });
}
async function bindExisting(
  agentInstanceId: string,
  binding: MemoryBindingSummary,
  access: 'read' | 'read_write',
  isDefault: boolean,
) {
  return client!.bind(
    {
      agentInstanceId,
      sourceId: binding.sourceId,
      input: {
        kind: 'existing',
        bindingId: binding.bindingId,
        bindingVersion: binding.bindingVersion,
      },
      access,
      defaultWrite: isDefault,
    },
    signal,
  );
}
function setDefaultTarget(bindingId: string) {
  const binding = writableBindings.value.find((b) => b.bindingId === bindingId);
  if (!binding || binding.defaultWrite) return;
  notice.value = '';
  void run(async (agentInstanceId) => {
    const result = await bindExisting(agentInstanceId, binding, 'read_write', true);
    if (signal.aborted) return;
    if (result.status !== 'ok') {
      failureNotice(binding.displayName, result.status);
      return;
    }
    notice.value = t('aiAssistant.memory.defaultSet', { name: binding.displayName });
    emit('changed');
    await load(agentInstanceId);
  });
}
async function disconnect(binding: MemoryBindingSummary) {
  const confirmed = await useConfirm({
    title: t('aiAssistant.memory.disconnectTitle', { name: binding.displayName }),
    description: t('aiAssistant.memory.disconnectBody', {
      name: binding.displayName,
      agent: props.agent?.name ?? '',
    }),
    confirmText: t('aiAssistant.memory.disconnect'),
    cancelText: t('aiAssistant.memory.cancel'),
    variant: 'destructive',
  });
  if (!confirmed) return;
  notice.value = '';
  void run(async (agentInstanceId) => {
    const result = await client!.revoke(
      { agentInstanceId, bindingId: binding.bindingId, bindingVersion: binding.bindingVersion },
      signal,
    );
    if (signal.aborted) return;
    if (result.status !== 'ok') {
      failureNotice(binding.displayName, result.status);
      return;
    }
    clearForm();
    notice.value = t('aiAssistant.memory.disconnectedNamed', { name: binding.displayName });
    emit('changed');
    await load(agentInstanceId);
  });
}
function submit() {
  notice.value = '';
  void run(async (agentInstanceId) => {
    if (!source.value) return;
    let input: MemoryRequest<'bind'>['input'];
    if (editing.value) {
      input = {
        kind: 'existing',
        bindingId: editing.value.bindingId,
        bindingVersion: editing.value.bindingVersion,
      };
    } else if (source.value.kind === 'text') {
      if (!text.value.trim()) return;
      input = { kind: 'text', text: text.value };
    } else {
      if (!selection.value || selection.value.expiresAt <= Date.now()) {
        selection.value = undefined;
        failureNotice(source.value.displayName, 'expired');
        return;
      }
      input = { kind: 'selection', selectionId: selection.value.selectionId };
    }
    const writable = write.value && !!source.value.capabilities.remember;
    const result = await client!.bind(
      {
        agentInstanceId,
        sourceId: sourceId.value,
        input,
        access: writable ? 'read_write' : 'read',
        defaultWrite: writable && defaultWrite.value,
      },
      signal,
    );
    if (signal.aborted) return;
    if (result.status !== 'ok') {
      failureNotice(source.value.displayName, result.status);
      return;
    }
    const name = result.value.displayName;
    clearForm();
    notice.value = t('aiAssistant.memory.authorizedNamed', { name });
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
      <Button
        type="button"
        variant="outline"
        size="sm"
        class="max-w-full"
        :aria-expanded="expanded"
        :disabled="busy"
        @click="toggle"
      >
        <span class="truncate">{{ t('aiAssistant.memory.manage', { agent: agent.name }) }}</span>
        <ChevronDown class="size-4" :class="{ 'rotate-180': expanded }" aria-hidden="true" />
      </Button>
      <div v-if="expanded" class="space-y-3">
        <p class="text-xs text-muted-foreground">
          {{ t('aiAssistant.memory.scope', { agents: agent.name }) }}
        </p>
        <div v-if="busy && !catalog" class="space-y-2" aria-busy="true">
          <Skeleton class="h-4 w-2/3" />
          <Skeleton class="h-4 w-1/2" />
          <p role="status" class="text-xs text-muted-foreground">{{ t('common.loading') }}</p>
        </div>
        <div v-if="notice" class="flex flex-wrap items-center gap-2">
          <p role="status" class="min-w-0 flex-1 text-xs">{{ notice }}</p>
          <Button v-if="!catalog && !busy" size="sm" variant="outline" @click="retry">
            {{ t('aiAssistant.memory.retry') }}
          </Button>
        </div>
        <template v-if="catalog">
          <p v-if="!bindings.length" class="text-muted-foreground">
            {{ t('aiAssistant.memory.empty') }}
          </p>
          <ul v-else class="divide-y">
            <li
              v-for="binding in bindings"
              :key="binding.bindingId"
              class="flex flex-wrap items-center gap-2 py-2"
            >
              <div class="min-w-0 flex-1 basis-44 space-y-1">
                <p class="font-medium">{{ binding.displayName }}</p>
                <p class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span>{{ binding.sourceId }}</span>
                  <Badge variant="secondary">{{ t(`aiAssistant.memory.${binding.access}`) }}</Badge>
                  <Badge :variant="binding.state === 'active' ? 'outline' : 'destructive'">
                    {{ t(`aiAssistant.memory.${binding.state}`) }}
                  </Badge>
                  <Badge v-if="binding.defaultWrite" variant="secondary">
                    {{ t('aiAssistant.memory.defaultWrite') }}
                  </Badge>
                </p>
                <p
                  v-if="binding.access === 'read' && supportsWrite(binding)"
                  class="text-xs text-muted-foreground"
                >
                  {{ t('aiAssistant.memory.editAccessLocked') }}
                </p>
              </div>
              <Button
                v-if="writableBindings.includes(binding)"
                size="sm"
                variant="outline"
                :disabled="busy"
                @click="edit(binding)"
              >
                {{ t('aiAssistant.memory.edit') }}
              </Button>
              <Button variant="ghost" size="sm" :disabled="busy" @click="disconnect(binding)">
                {{ t('aiAssistant.memory.disconnect') }}
              </Button>
            </li>
          </ul>

          <fieldset v-if="writableBindings.length" class="space-y-2">
            <legend class="text-sm font-medium">{{ t('aiAssistant.memory.defaultTarget') }}</legend>
            <RadioGroup
              :model-value="defaultTargetId"
              class="gap-2"
              @update:model-value="(value: unknown) => setDefaultTarget(String(value))"
            >
              <Label
                v-for="binding in writableBindings"
                :key="binding.bindingId"
                class="flex items-center gap-2 font-normal"
              >
                <RadioGroupItem :value="binding.bindingId" :disabled="busy" />
                <span class="min-w-0 flex-1 truncate">{{ binding.displayName }}</span>
              </Label>
            </RadioGroup>
          </fieldset>

          <p v-if="!catalog.sources.length" class="text-muted-foreground">
            {{ t('aiAssistant.memory.noSources') }}
          </p>
          <fieldset v-else class="min-w-0 space-y-3 rounded-lg border p-3" :disabled="busy">
            <legend class="px-1 font-medium">
              {{ editing?.displayName ?? t('aiAssistant.memory.add') }}
            </legend>
            <Select
              v-if="!editing"
              :model-value="sourceId"
              @update:model-value="(value: unknown) => clearForm(String(value ?? ''))"
            >
              <SelectTrigger
                class="w-full"
                :aria-label="t('aiAssistant.memory.source')"
                data-testid="memory-source-select"
              >
                <SelectValue :placeholder="t('aiAssistant.memory.source')" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem v-for="s in catalog.sources" :key="s.sourceId" :value="s.sourceId">
                  {{ t(`aiAssistant.memory.${s.kind}`) }} · {{ s.displayName }}
                </SelectItem>
              </SelectContent>
            </Select>
            <template v-if="source">
              <p class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>{{ source.sourceId }}</span>
                <Badge variant="outline">{{ t(`aiAssistant.memory.${source.kind}`) }}</Badge>
                <Badge variant="secondary">
                  {{
                    t(
                      source.capabilities.remember
                        ? 'aiAssistant.memory.read_write'
                        : 'aiAssistant.memory.read',
                    )
                  }}
                </Badge>
              </p>
              <template v-if="!editing">
                <Textarea
                  v-if="source.kind === 'text'"
                  v-model="text"
                  :maxlength="MEMORY_MAX_TEXT_CHARS"
                  :aria-label="t('aiAssistant.memory.body')"
                  :placeholder="t('aiAssistant.memory.bodyPlaceholder')"
                />
                <div v-else class="flex flex-wrap items-center gap-2">
                  <Button variant="outline" size="sm" @click="selectSource">
                    {{
                      t(
                        source.kind === 'file'
                          ? 'aiAssistant.memory.pickFile'
                          : 'aiAssistant.memory.pickService',
                      )
                    }}
                  </Button>
                  <span role="status" class="text-xs">{{ selection?.displayName }}</span>
                </div>
              </template>
              <Label
                v-if="source.capabilities.remember"
                class="flex items-center gap-2 font-normal"
              >
                <Checkbox
                  :model-value="write"
                  @update:model-value="(value: unknown) => (write = value === true)"
                />
                {{ t('aiAssistant.memory.allowWrite') }}
              </Label>
              <Label
                v-if="source.capabilities.remember && write"
                class="flex items-center gap-2 font-normal"
              >
                <Checkbox
                  :model-value="defaultWrite"
                  @update:model-value="(value: unknown) => (defaultWrite = value === true)"
                />
                {{ t('aiAssistant.memory.defaultWrite') }}
              </Label>
              <div class="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  :disabled="!editing && (source.kind === 'text' ? !text.trim() : !selection)"
                  @click="submit"
                >
                  {{ t('aiAssistant.memory.authorize') }}
                </Button>
                <Button variant="ghost" size="sm" @click="clearForm()">
                  {{ t('aiAssistant.memory.cancel') }}
                </Button>
              </div>
            </template>
          </fieldset>
        </template>
      </div>
    </template>

    <!-- External MCP memory services (M19, #1673): settings, verification and
         switching are generated from host descriptions and capabilities. -->
    <div class="flex flex-col gap-2 border-t pt-3">
      <p class="text-xs font-medium text-foreground">
        {{ t('aiAssistant.memoryService.title') }}
      </p>
      <AIMemoryServices :agent="agent" @changed="emit('changed')" />
    </div>
  </div>
</template>
