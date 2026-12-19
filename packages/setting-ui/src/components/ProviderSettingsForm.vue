<script lang="ts">
export {
  deriveProviderSettingsFields,
  nextProviderConfigWithFieldValue,
  reconcileRowsDraft,
  seedRowsDraft,
  toCommandArgumentRows,
  type ProviderSettingsFieldModel,
  type RowsDraft,
  type SettingsFormDefinition,
} from './provider-settings-form.logic';
</script>

<script setup lang="ts">
// Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
// apps/web/src/components/settings/ProviderSettingsForm.tsx.
import { computed, reactive, ref, watch } from 'vue';
import { Plus, X } from '@lucide/vue';
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
} from '@memoflow/ui-vue-shadcn';
import { useSettingUiHost } from '../setting-ui-host';
import {
  configuredCommandArgs,
  deriveProviderSettingsFields,
  makeCommandArgumentDraftRow,
  nextProviderConfigWithFieldValue,
  toCommandArgumentRows,
  type ProviderSettingsFieldModel,
  type SettingsFormDefinition,
} from './provider-settings-form.logic';
const settingHost = useSettingUiHost();

const props = withDefaults(
  defineProps<{
    definition: SettingsFormDefinition;
    value: unknown;
    idPrefix: string;
    variant?: 'card' | 'dialog' | 'settings';
    onChange: (nextConfig: Record<string, unknown> | undefined) => void;
    managed?: { readonly keys: ReadonlySet<string>; readonly reason: string } | undefined;
    environmentId?: string | undefined;
    fieldTestIds?: Readonly<Record<string, string>> | undefined;
    showCommandArguments?: boolean;
    fieldKeys?: readonly string[] | undefined;
  }>(),
  {
    variant: 'settings',
    managed: undefined,
    environmentId: undefined,
    fieldTestIds: undefined,
    showCommandArguments: true,
    fieldKeys: undefined,
  },
);

const { SettingsPropertyRow } = settingHost.components;
const rejected = reactive<Record<string, string>>({});
const fields = computed(() => {
  const derived = deriveProviderSettingsFields(props.definition, props.value ?? {});
  return props.fieldKeys
    ? derived.filter((field) => props.fieldKeys!.includes(field.key))
    : derived;
});
const isLocalAcp = computed(
  () =>
    props.definition.driverKind === 'acpRegistry' &&
    readConfigString(props.value, 'source') === 'local',
);

function readConfigString(config: unknown, key: string): string {
  if (config === null || typeof config !== 'object') return '';
  const value = (config as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
}

function readConfigBoolean(config: unknown, key: string, fallback = false): boolean {
  if (config === null || typeof config !== 'object') return fallback;
  const value = (config as Record<string, unknown>)[key];
  return typeof value === 'boolean' ? value : fallback;
}

function fieldTestId(field: ProviderSettingsFieldModel): string | undefined {
  return props.fieldTestIds?.[field.key];
}

function selectValue(field: ProviderSettingsFieldModel): string {
  const current = readConfigString(props.value, field.key);
  return current || field.options?.[0]?.value || '';
}

function selectLabel(field: ProviderSettingsFieldModel): string {
  const current = selectValue(field);
  return field.options?.find((option) => option.value === current)?.label ?? current;
}

function onSelectChange(field: ProviderSettingsFieldModel, next: unknown) {
  if (typeof next !== 'string') return;
  const fallback = field.options?.[0]?.value ?? '';
  props.onChange(
    nextProviderConfigWithFieldValue(props.value, field, next === fallback ? '' : next),
  );
}

function onTextInput(field: ProviderSettingsFieldModel, next: string | number) {
  const value = String(next);
  const clears = field.clearWhenEmpty === 'omit' && value.trim().length === 0;
  if (!clears && field.accepts?.(value) === false) {
    rejected[field.key] = value;
    return;
  }
  delete rejected[field.key];
  props.onChange(nextProviderConfigWithFieldValue(props.value, field, value));
}

function inputValue(field: ProviderSettingsFieldModel): string {
  return rejected[field.key] ?? readConfigString(props.value, field.key);
}

function clearSecret(field: ProviderSettingsFieldModel) {
  props.onChange(nextProviderConfigWithFieldValue(props.value, field, ''));
}

function secretConfigured(field: ProviderSettingsFieldModel): boolean {
  return readConfigString(props.value, field.key).length > 0;
}

const commandRows = ref<Array<{ id: string; value: string }>>(
  toCommandArgumentRows(configuredCommandArgs(props.value)),
);
watch(
  () => configuredCommandArgs(props.value).join('\u0000'),
  () => {
    commandRows.value = toCommandArgumentRows(
      configuredCommandArgs(props.value),
      commandRows.value,
    );
  },
);

function updateArguments(rows: Array<{ id: string; value: string }>) {
  commandRows.value = rows;
  const next = rows.map((row) => row.value);
  const config =
    props.value !== null && typeof props.value === 'object'
      ? { ...(props.value as Record<string, unknown>) }
      : {};
  props.onChange({ ...config, commandArgs: next });
}

function addArgument() {
  updateArguments([...commandRows.value, makeCommandArgumentDraftRow('')]);
}

function setArgument(id: string, value: string) {
  updateArguments(commandRows.value.map((row) => (row.id === id ? { ...row, value } : row)));
}

function removeArgument(id: string) {
  updateArguments(commandRows.value.filter((row) => row.id !== id));
}
</script>

<template>
  <template v-if="fields.length > 0 || (isLocalAcp && showCommandArguments)">
    <template v-for="field in fields" :key="field.key">
      <SettingsPropertyRow
        v-if="variant === 'settings'"
        :label="field.control === 'switch' ? field.label : field.label"
        :description="field.description"
        :html-for="field.control === 'switch' ? undefined : `${idPrefix}-${field.key}`"
        :layout="field.control === 'switch' ? 'toggle' : 'inline'"
      >
        <Switch
          v-if="field.control === 'switch'"
          :id="`${idPrefix}-${field.key}`"
          :model-value="readConfigBoolean(value, field.key, field.defaultBooleanValue)"
          :aria-label="field.label"
          :data-testid="fieldTestId(field)"
          @update:model-value="
            onChange(nextProviderConfigWithFieldValue(value, field, Boolean($event)))
          "
        />
        <Select
          v-else-if="field.control === 'select'"
          :model-value="selectValue(field)"
          @update:model-value="onSelectChange(field, $event)"
        >
          <SelectTrigger
            :id="`${idPrefix}-${field.key}`"
            class="h-8 w-full rounded-lg bg-background text-xs"
            :aria-label="field.label"
            :data-testid="fieldTestId(field)"
          >
            <SelectValue>{{ selectLabel(field) }}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem
              v-for="option in field.options ?? []"
              :key="option.value"
              :value="option.value"
            >
              {{ option.label }}
            </SelectItem>
          </SelectContent>
        </Select>
        <Textarea
          v-else-if="field.control === 'textarea'"
          :id="`${idPrefix}-${field.key}`"
          :model-value="readConfigString(value, field.key)"
          :placeholder="field.placeholder"
          class="min-h-20 w-full text-xs"
          :data-testid="fieldTestId(field)"
          @update:model-value="onTextInput(field, $event)"
        />
        <div v-else-if="field.secret" class="flex w-full min-w-0 items-center gap-2">
          <Input
            :id="`${idPrefix}-${field.key}`"
            type="password"
            autocomplete="off"
            :model-value="readConfigString(value, field.key)"
            :placeholder="field.placeholder"
            class="h-8 min-w-0 flex-1 rounded-lg bg-background text-xs"
            :data-testid="fieldTestId(field)"
            @update:model-value="onTextInput(field, $event)"
          />
          <Button
            v-if="secretConfigured(field)"
            type="button"
            size="icon-sm"
            variant="ghost"
            class="text-destructive hover:bg-destructive/10 hover:text-destructive"
            :aria-label="`Clear ${field.label}`"
            @click="clearSecret(field)"
          >
            <X class="size-3.5" />
          </Button>
        </div>
        <div v-else class="flex w-full min-w-0 flex-col gap-1">
          <Input
            :id="`${idPrefix}-${field.key}`"
            :type="field.control === 'password' ? 'password' : 'text'"
            :autocomplete="field.control === 'password' ? 'off' : undefined"
            :model-value="inputValue(field)"
            :placeholder="field.placeholder"
            :spellcheck="false"
            :aria-invalid="rejected[field.key] !== undefined || undefined"
            class="h-8 w-full rounded-lg bg-background text-xs"
            :data-testid="fieldTestId(field)"
            @update:model-value="onTextInput(field, $event)"
          />
          <p v-if="rejected[field.key] !== undefined" role="alert" class="text-xs text-destructive">
            Enter a valid value. It was not saved.
          </p>
        </div>
      </SettingsPropertyRow>

      <div v-else class="grid gap-1.5">
        <span class="text-xs font-medium text-foreground">{{ field.label }}</span>
        <Switch
          v-if="field.control === 'switch'"
          :model-value="readConfigBoolean(value, field.key, field.defaultBooleanValue)"
          :aria-label="field.label"
          @update:model-value="
            onChange(nextProviderConfigWithFieldValue(value, field, Boolean($event)))
          "
        />
        <Select
          v-else-if="field.control === 'select'"
          :model-value="selectValue(field)"
          @update:model-value="onSelectChange(field, $event)"
        >
          <SelectTrigger
            :id="`${idPrefix}-${field.key}`"
            class="h-8 w-full rounded-lg bg-background text-xs"
          >
            <SelectValue>{{ selectLabel(field) }}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem
              v-for="option in field.options ?? []"
              :key="option.value"
              :value="option.value"
            >
              {{ option.label }}
            </SelectItem>
          </SelectContent>
        </Select>
        <Textarea
          v-else-if="field.control === 'textarea'"
          :id="`${idPrefix}-${field.key}`"
          :model-value="readConfigString(value, field.key)"
          :placeholder="field.placeholder"
          class="min-h-20 text-xs"
          @update:model-value="onTextInput(field, $event)"
        />
        <Input
          v-else
          :id="`${idPrefix}-${field.key}`"
          :type="field.secret || field.control === 'password' ? 'password' : 'text'"
          :model-value="readConfigString(value, field.key)"
          :placeholder="field.placeholder"
          class="h-8 rounded-lg bg-background text-xs"
          @update:model-value="onTextInput(field, $event)"
        />
        <span v-if="field.description" class="text-xs text-muted-foreground">{{
          field.description
        }}</span>
      </div>
    </template>

    <template v-if="isLocalAcp && showCommandArguments">
      <SettingsPropertyRow
        label="Arguments"
        description="One literal argument per row, in launch order."
      >
        <Button
          type="button"
          size="sm"
          variant="outline"
          class="h-8"
          data-testid="ai-instance-acp-add-arg"
          @click="addArgument"
        >
          <Plus class="size-3.5" />
          Add argument
        </Button>
      </SettingsPropertyRow>
      <div v-if="commandRows.length > 0" class="min-w-0 space-y-2 pb-2">
        <div
          v-for="(argument, index) in commandRows"
          :key="argument.id"
          class="flex min-w-0 items-center gap-1.5"
        >
          <Input
            :model-value="argument.value"
            :aria-label="`Argument ${index + 1}`"
            :spellcheck="false"
            class="h-8 min-w-0 flex-1 rounded-lg bg-background font-mono text-xs"
            :data-testid="`ai-instance-acp-arg-${index}`"
            @update:model-value="setArgument(argument.id, String($event))"
          />
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            class="text-destructive hover:bg-destructive/10 hover:text-destructive"
            :aria-label="`Remove argument ${index + 1}`"
            @click="removeArgument(argument.id)"
          >
            <X class="size-3.5" />
          </Button>
        </div>
      </div>
    </template>
  </template>
</template>
