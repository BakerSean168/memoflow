<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { toast } from 'vue-sonner';
import { Pencil, Plus, RefreshCw, Trash2 } from '@lucide/vue';
import {
  Badge,
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  useConfirm,
} from '@memoflow/ui-vue-shadcn';
import type {
  MemoryBindingSummary,
  MemoryServiceConfig,
  MemoryServiceDescription,
  MemoryServiceDraft,
  MemoryServiceProbe,
  MemoryServiceSettings,
} from '@memoflow/ai-contracts';
import { settingUiHost } from '../setting-ui-host';
import { useSettingIdentityScope } from '../composables/useSettingIdentityScope';

/**
 * External MCP memory services (#1673, M19).
 *
 * The surface is generated from the host's service descriptions and
 * capabilities, never from a provider id. It walks the explicit state machine:
 * unconfigured → editing → verifying → verified-unbound → bound, and a failure
 * names the concrete problem (which capability is missing, or that the
 * endpoint is unreachable). A read-only service never offers a write entry.
 *
 * Verification is a separate, explicitly confirmed gesture (handshake +
 * tools/list only; never a query or memory body) and still needs an explicit
 * bind afterwards. Nothing here migrates or deletes remote content, and no
 * configuration is shared across Agents.
 */

const props = defineProps<{ agent: { instanceId: string; name: string } | null }>();
const emit = defineEmits<{ changed: [] }>();
const { t } = useI18n();
const client = settingUiHost.memoryClient?.serviceSettings;
const identityScope = useSettingIdentityScope();
const { SettingsPropertyRow, SettingsObjectCard } = settingUiHost.components;

type Phase = 'idle' | 'loading' | 'ready' | 'unavailable';

const phase = ref<Phase>('idle');
const settings = ref<MemoryServiceSettings | null>(null);
/** Per-config probe outcome; not persisted across reloads. */
const probeByConfig = reactive<Record<string, MemoryServiceProbe | undefined>>({});
/** Bindings for the selected Agent, keyed by source id. */
const bindingBySource = reactive<Record<string, MemoryBindingSummary | undefined>>({});
const busy = ref(false);
const editing = ref<{ configId?: string } | null>(null);
const form = reactive({
  serviceId: '',
  displayName: '',
  endpoint: '',
  bank: '',
  credential: '',
});
const verifying = ref(false);
const verifyAbort = ref<AbortController | null>(null);
const dirty = ref(false);
// Any async result belongs to the generation it started in; a Profile switch,
// an unmount or a newer edit makes the old reply stale and drops it.
let generation = 0;
let disposed = false;

const descriptions = computed<readonly MemoryServiceDescription[]>(
  () => settings.value?.descriptions ?? [],
);
const services = computed<readonly MemoryServiceConfig[]>(() => settings.value?.services ?? []);
const serviceDescription = computed(
  () => descriptions.value.find((entry) => entry.serviceId === form.serviceId) ?? null,
);
const canVerify = computed(
  () =>
    !!client &&
    !!serviceDescription.value &&
    form.endpoint.trim().length > 0 &&
    form.bank.trim().length > 0 &&
    !verifying.value &&
    !busy.value,
);
const formProbe = computed(
  () => probeByConfig[editing.value?.configId ?? ''] ?? probeByConfig[''] ?? undefined,
);
const verifiedForForm = computed(() => {
  const probe = formProbe.value;
  if (!probe || probe.status !== 'ok') return null;
  if (probe.destinationLabel !== endpointLabelOf(form.endpoint)) return null;
  return probe;
});
const editedService = computed(() =>
  editing.value?.configId
    ? services.value.find((item) => item.configId === editing.value?.configId)
    : undefined,
);

function endpointLabelOf(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    return `${url.protocol}//${url.host}`;
  } catch {
    return '';
  }
}

function bindingFor(service: MemoryServiceConfig): MemoryBindingSummary | undefined {
  return bindingBySource[service.sourceId];
}

function failureReasonText(probe: Extract<MemoryServiceProbe, { status: 'failed' }>): string {
  const base = t(`aiAssistant.memoryService.probe.reason.${probe.reason}`);
  if (probe.missingCapabilities?.length) {
    const caps = probe.missingCapabilities
      .map((cap) => t(`aiAssistant.memoryService.capability.${cap}`))
      .join('、');
    return `${base}（${caps}）`;
  }
  return base;
}

/** Re-run the probe only after the user confirmed the destination just shown. */
async function verify() {
  if (!client || !serviceDescription.value || !canVerify.value) return;
  const target = {
    serviceId: form.serviceId,
    endpoint: form.endpoint.trim(),
    bank: form.bank.trim(),
    ...(editing.value?.configId ? { configId: editing.value.configId } : {}),
  };
  const confirmed = await useConfirm({
    title: t('aiAssistant.memoryService.verifyConfirmTitle'),
    description: t('aiAssistant.memoryService.verifyConfirmBody', {
      endpoint: endpointLabelOf(target.endpoint),
      bank: target.bank,
    }),
    confirmText: t('aiAssistant.memoryService.verify'),
    cancelText: t('aiAssistant.memoryService.cancel'),
  });
  if (!confirmed || disposed || !client) return;

  verifying.value = true;
  const controller = new AbortController();
  verifyAbort.value = controller;
  const epoch = generation;
  try {
    const result = await client.probe(
      {
        serviceId: target.serviceId,
        endpoint: target.endpoint,
        bank: target.bank,
        ...(editing.value?.configId ? { configId: editing.value.configId } : {}),
        ...(form.credential.trim() ? { credential: form.credential } : {}),
      },
      controller.signal,
    );
    if (disposed || epoch !== generation) return;
    if (result.status !== 'ok') {
      toast.error(t('aiAssistant.memoryService.unavailable'));
      return;
    }
    const probe = result.value;
    if (probe.status === 'ok') {
      probeByConfig[editing.value?.configId ?? ''] = probe;
      toast.success(t('aiAssistant.memoryService.verified'));
      await reload();
    } else if (probe.reason === 'cancelled') {
      // User cancelled the handshake; no state change.
    } else {
      probeByConfig[editing.value?.configId ?? ''] = probe;
      toast.error(failureReasonText(probe));
    }
  } catch {
    if (!disposed && epoch === generation) toast.error(t('aiAssistant.memoryService.verifyFailed'));
  } finally {
    if (verifyAbort.value === controller) verifyAbort.value = null;
    if (!disposed && epoch === generation) verifying.value = false;
  }
}

function cancelVerify() {
  verifyAbort.value?.abort();
}

async function loadBindings(agentInstanceId: string): Promise<void> {
  if (!settingUiHost.memoryClient || !agentInstanceId) return;
  const epoch = generation;
  const result = await settingUiHost.memoryClient.discover(
    { agentInstanceId },
    AbortSignal.timeout(15_000),
  );
  if (disposed || epoch !== generation || result.status !== 'ok') return;
  for (const key of Object.keys(bindingBySource)) delete bindingBySource[key];
  for (const binding of result.value.bindings) {
    if (binding.sourceId.startsWith('external.')) bindingBySource[binding.sourceId] = binding;
  }
}

async function reload() {
  if (!client) return;
  const epoch = generation;
  if (phase.value === 'idle') phase.value = 'loading';
  try {
    const result = await client.list({});
    if (disposed || epoch !== generation) return;
    if (result.status !== 'ok') {
      phase.value = 'unavailable';
      return;
    }
    settings.value = result.value;
    phase.value = 'ready';
    if (props.agent) await loadBindings(props.agent.instanceId);
  } catch {
    if (!disposed && epoch === generation) phase.value = 'unavailable';
  }
}

function startAdd(configId?: string) {
  editing.value = { ...(configId ? { configId } : {}) };
  const existing = configId ? services.value.find((item) => item.configId === configId) : null;
  form.serviceId = existing?.serviceId ?? descriptions.value[0]?.serviceId ?? '';
  form.displayName = existing?.displayName ?? serviceDescription.value?.displayName ?? '';
  form.endpoint = existing?.endpoint ?? '';
  form.bank = existing?.bank ?? '';
  form.credential = '';
  dirty.value = false;
}

function cancelEdit() {
  editing.value = null;
  form.credential = '';
  dirty.value = false;
}

function onFieldChange() {
  dirty.value = true;
}

async function save() {
  if (!client || busy.value || !serviceDescription.value) return;
  const draft: MemoryServiceDraft = {
    serviceId: form.serviceId,
    displayName: form.displayName.trim() || serviceDescription.value.displayName,
    endpoint: form.endpoint.trim(),
    bank: form.bank.trim(),
    ...(form.credential.trim() ? { credential: form.credential } : {}),
  };
  busy.value = true;
  const epoch = generation;
  try {
    const result = await client.save(
      { ...(editing.value?.configId ? { configId: editing.value.configId } : {}), draft },
      AbortSignal.timeout(15_000),
    );
    if (disposed || epoch !== generation) return;
    if (result.status !== 'ok') {
      toast.error(t('aiAssistant.memoryService.saveFailed'));
      return;
    }
    // A changed target invalidates the previous verification/probe result.
    delete probeByConfig[result.value.configId];
    toast.success(t('aiAssistant.memoryService.saved'));
    editing.value = { configId: result.value.configId };
    form.credential = '';
    dirty.value = false;
    emit('changed');
    await reload();
  } catch {
    if (!disposed && epoch === generation) toast.error(t('aiAssistant.memoryService.saveFailed'));
  } finally {
    if (!disposed && epoch === generation) busy.value = false;
  }
}

async function remove(config: MemoryServiceConfig) {
  if (!client || busy.value) return;
  const confirmed = await useConfirm({
    title: t('aiAssistant.memoryService.removeTitle', { name: config.displayName }),
    description: t('aiAssistant.memoryService.removeBody', { name: config.displayName }),
    confirmText: t('aiAssistant.memoryService.remove'),
    cancelText: t('aiAssistant.memoryService.cancel'),
    variant: 'destructive',
  });
  if (!confirmed || disposed || !client) return;
  busy.value = true;
  const epoch = generation;
  try {
    const result = await client.remove({ configId: config.configId }, AbortSignal.timeout(15_000));
    if (disposed || epoch !== generation) return;
    if (result.status !== 'ok') {
      toast.error(t('aiAssistant.memoryService.removeFailed'));
      return;
    }
    delete probeByConfig[config.configId];
    if (editing.value?.configId === config.configId) cancelEdit();
    toast.success(t('aiAssistant.memoryService.removed'));
    emit('changed');
    await reload();
  } catch {
    if (!disposed && epoch === generation) toast.error(t('aiAssistant.memoryService.removeFailed'));
  } finally {
    if (!disposed && epoch === generation) busy.value = false;
  }
}

async function bind(service: MemoryServiceConfig, options: { defaultWrite?: boolean } = {}) {
  if (!client || !props.agent || busy.value) return;
  const probe = probeByConfig[service.configId];
  if (service.verification !== 'verified' && probe?.status !== 'ok') return;
  const access = service.toolMap.remember ? 'read_write' : 'read';
  busy.value = true;
  const epoch = generation;
  try {
    const result = await client.bind(
      {
        agentInstanceId: props.agent.instanceId,
        configId: service.configId,
        access,
        defaultWrite: Boolean(options.defaultWrite) && access === 'read_write',
      },
      AbortSignal.timeout(15_000),
    );
    if (disposed || epoch !== generation) return;
    if (result.status !== 'ok') {
      toast.error(t('aiAssistant.memoryService.bindFailed'));
      return;
    }
    delete probeByConfig[service.configId];
    toast.success(t('aiAssistant.memoryService.bound', { agent: props.agent.name }));
    emit('changed');
    await reload();
  } catch {
    if (!disposed && epoch === generation) toast.error(t('aiAssistant.memoryService.bindFailed'));
  } finally {
    if (!disposed && epoch === generation) busy.value = false;
  }
}

async function bindVerified() {
  const target = editedService.value;
  if (target) await bind(target);
}

async function unbind(service: MemoryServiceConfig) {
  if (!client || !props.agent || busy.value) return;
  const confirmed = await useConfirm({
    title: t('aiAssistant.memoryService.unbindTitle', { name: service.displayName }),
    description: t('aiAssistant.memoryService.unbindBody', {
      name: service.displayName,
      agent: props.agent.name,
    }),
    confirmText: t('aiAssistant.memoryService.unbind'),
    cancelText: t('aiAssistant.memoryService.cancel'),
    variant: 'destructive',
  });
  if (!confirmed || disposed || !client) return;
  busy.value = true;
  const epoch = generation;
  try {
    const result = await client.unbind(
      { agentInstanceId: props.agent.instanceId, configId: service.configId },
      AbortSignal.timeout(15_000),
    );
    if (disposed || epoch !== generation) return;
    if (result.status !== 'ok') {
      toast.error(t('aiAssistant.memoryService.unbindFailed'));
      return;
    }
    toast.success(t('aiAssistant.memoryService.unbound', { name: service.displayName }));
    emit('changed');
    await reload();
  } catch {
    if (!disposed && epoch === generation) toast.error(t('aiAssistant.memoryService.unbindFailed'));
  } finally {
    if (!disposed && epoch === generation) busy.value = false;
  }
}

// Profile / identity change closes any open draft and drops stale replies.
watch(
  identityScope,
  () => {
    generation += 1;
    cancelVerify();
    editing.value = null;
    form.credential = '';
    dirty.value = false;
    for (const key of Object.keys(probeByConfig)) delete probeByConfig[key];
    for (const key of Object.keys(bindingBySource)) delete bindingBySource[key];
    phase.value = 'idle';
    void reload();
  },
  { flush: 'sync' },
);

watch(
  () => props.agent?.instanceId,
  (agentInstanceId) => {
    for (const key of Object.keys(bindingBySource)) delete bindingBySource[key];
    if (agentInstanceId && client && phase.value === 'ready') {
      void loadBindings(agentInstanceId);
    }
  },
);

onMounted(() => {
  if (client) void reload();
});
onBeforeUnmount(() => {
  disposed = true;
  generation += 1;
  verifyAbort.value?.abort();
});
</script>

<template>
  <div data-testid="ai-memory-services" class="flex flex-col gap-2 text-sm">
    <p class="text-xs text-muted-foreground">{{ t('aiAssistant.memoryService.description') }}</p>

    <p
      v-if="!client || phase === 'unavailable'"
      role="status"
      class="text-muted-foreground"
      data-testid="ai-memory-services-unavailable"
    >
      {{ t('aiAssistant.memoryService.unsupported') }}
    </p>

    <template v-else>
      <!-- Unconfigured: empty state + add affordance -->
      <SettingsObjectCard v-if="phase === 'ready' && !services.length && !editing">
        <div class="flex flex-col gap-2" data-testid="ai-memory-services-empty">
          <p class="text-xs text-muted-foreground">
            {{ t('aiAssistant.memoryService.empty') }}
          </p>
          <div class="flex">
            <Button
              type="button"
              size="sm"
              variant="outline"
              class="gap-2"
              data-testid="ai-memory-service-add"
              @click="startAdd()"
            >
              <Plus class="size-4" aria-hidden="true" />
              {{ t('aiAssistant.memoryService.add') }}
            </Button>
          </div>
        </div>
      </SettingsObjectCard>

      <!-- Configured service list -->
      <ul v-if="services.length" class="flex flex-col gap-2" data-testid="ai-memory-service-list">
        <li
          v-for="service in services"
          :key="service.configId"
          class="flex flex-col gap-2 rounded-lg border p-3"
          :data-testid="`ai-memory-service-${service.configId}`"
        >
          <div class="flex flex-wrap items-center gap-2">
            <div class="min-w-0 flex-1 flex flex-col gap-0.5">
              <p class="font-medium">{{ service.displayName }}</p>
              <p class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>{{ service.endpointLabel }}</span>
                <span>·</span>
                <span>{{ service.bank }}</span>
                <Badge
                  :variant="
                    bindingFor(service)
                      ? 'outline'
                      : service.verification === 'verified'
                        ? 'secondary'
                        : 'secondary'
                  "
                  :data-testid="`ai-memory-service-state-${service.configId}`"
                >
                  {{
                    t(
                      bindingFor(service)
                        ? 'aiAssistant.memoryService.state.bound'
                        : service.verification === 'verified'
                          ? 'aiAssistant.memoryService.state.verified'
                          : 'aiAssistant.memoryService.state.unverified',
                    )
                  }}
                </Badge>
                <Badge v-if="bindingFor(service)" variant="secondary">
                  {{
                    t(
                      bindingFor(service)?.access === 'read_write'
                        ? 'aiAssistant.memoryService.access.read_write'
                        : 'aiAssistant.memoryService.access.read',
                    )
                  }}
                </Badge>
                <Badge v-if="bindingFor(service)?.defaultWrite" variant="secondary">
                  {{ t('aiAssistant.memoryService.defaultWrite') }}
                </Badge>
              </p>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                class="gap-1"
                :disabled="busy || verifying"
                :data-testid="`ai-memory-service-edit-${service.configId}`"
                @click="startAdd(service.configId)"
              >
                <Pencil class="size-3.5" aria-hidden="true" />
                {{ t('aiAssistant.memoryService.edit') }}
              </Button>
              <Button
                v-if="bindingFor(service)"
                size="sm"
                variant="ghost"
                :disabled="busy"
                :data-testid="`ai-memory-service-unbind-${service.configId}`"
                @click="unbind(service)"
              >
                {{ t('aiAssistant.memoryService.unbind') }}
              </Button>
              <Button
                v-else-if="
                  service.verification === 'verified' ||
                  probeByConfig[service.configId]?.status === 'ok'
                "
                size="sm"
                :disabled="busy || !props.agent"
                :data-testid="`ai-memory-service-bind-${service.configId}`"
                @click="bind(service)"
              >
                {{ t('aiAssistant.memoryService.bind') }}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                :disabled="busy"
                :aria-label="t('aiAssistant.memoryService.remove')"
                :data-testid="`ai-memory-service-remove-${service.configId}`"
                @click="remove(service)"
              >
                <Trash2 class="size-4" aria-hidden="true" />
              </Button>
            </div>
          </div>
        </li>
      </ul>

      <div v-if="services.length && !editing" class="flex">
        <Button
          type="button"
          size="sm"
          variant="outline"
          class="gap-2"
          :disabled="busy"
          data-testid="ai-memory-service-add-another"
          @click="startAdd()"
        >
          <Plus class="size-4" aria-hidden="true" />
          {{ t('aiAssistant.memoryService.add') }}
        </Button>
      </div>

      <!-- Add / edit form: label left, control right, helper under control -->
      <form
        v-if="editing"
        class="flex flex-col gap-2 rounded-lg border p-3"
        data-testid="ai-memory-service-form"
        @submit.prevent="save"
      >
        <div class="flex items-center justify-between gap-2">
          <p class="font-medium">
            {{
              editing.configId
                ? t('aiAssistant.memoryService.editTitle')
                : t('aiAssistant.memoryService.addTitle')
            }}
          </p>
          <Badge v-if="dirty" variant="secondary" data-testid="ai-memory-service-dirty">
            {{ t('aiAssistant.memoryService.unsaved') }}
          </Badge>
        </div>

        <SettingsPropertyRow
          v-if="!editing.configId"
          :label="t('aiAssistant.memoryService.service')"
          :description="t('aiAssistant.memoryService.serviceHint')"
          layout="inline"
        >
          <Select
            v-model="form.serviceId"
            :disabled="busy || verifying"
            @update:model-value="onFieldChange"
          >
            <SelectTrigger
              class="h-8 rounded-lg text-xs"
              :aria-label="t('aiAssistant.memoryService.service')"
              data-testid="ai-memory-service-type"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem
                v-for="entry in descriptions"
                :key="entry.serviceId"
                :value="entry.serviceId"
              >
                {{ entry.displayName }}
              </SelectItem>
            </SelectContent>
          </Select>
        </SettingsPropertyRow>

        <SettingsPropertyRow
          :label="t('aiAssistant.memoryService.displayName')"
          :description="t('aiAssistant.memoryService.displayNameHint')"
          :html-for="'ai-memory-service-name'"
          layout="inline"
        >
          <Input
            id="ai-memory-service-name"
            v-model="form.displayName"
            class="h-8 rounded-lg text-xs"
            maxlength="120"
            data-testid="ai-memory-service-name"
            @input="onFieldChange"
          />
        </SettingsPropertyRow>

        <SettingsPropertyRow
          :label="t('aiAssistant.memoryService.endpoint')"
          :description="t('aiAssistant.memoryService.endpointHint')"
          :html-for="'ai-memory-service-endpoint'"
          layout="inline"
        >
          <Input
            id="ai-memory-service-endpoint"
            v-model="form.endpoint"
            class="h-8 rounded-lg text-xs"
            type="url"
            autocomplete="off"
            placeholder="https://memory.example.com/mcp"
            data-testid="ai-memory-service-endpoint"
            @input="onFieldChange"
          />
        </SettingsPropertyRow>

        <SettingsPropertyRow
          :label="t('aiAssistant.memoryService.bank')"
          :description="t('aiAssistant.memoryService.bankHint')"
          :html-for="'ai-memory-service-bank'"
          layout="inline"
        >
          <Input
            id="ai-memory-service-bank"
            v-model="form.bank"
            class="h-8 rounded-lg text-xs"
            autocomplete="off"
            data-testid="ai-memory-service-bank"
            @input="onFieldChange"
          />
        </SettingsPropertyRow>

        <SettingsPropertyRow
          :label="t('aiAssistant.memoryService.credential')"
          :description="
            editedService?.credentialConfigured
              ? t('aiAssistant.memoryService.credentialSavedHint')
              : t('aiAssistant.memoryService.credentialHint')
          "
          :html-for="'ai-memory-service-credential'"
          layout="inline"
        >
          <Input
            id="ai-memory-service-credential"
            v-model="form.credential"
            class="h-8 rounded-lg text-xs"
            type="password"
            autocomplete="off"
            :placeholder="
              editedService?.credentialConfigured
                ? t('aiAssistant.memoryService.credentialSaved')
                : t('aiAssistant.memoryService.credentialPlaceholder')
            "
            data-testid="ai-memory-service-credential"
            @input="onFieldChange"
          />
        </SettingsPropertyRow>

        <!-- Verification result for this form target -->
        <p
          v-if="verifying"
          role="status"
          class="text-xs text-muted-foreground"
          data-testid="ai-memory-service-verifying"
        >
          {{ t('aiAssistant.memoryService.verifying') }}
        </p>
        <p
          v-else-if="verifiedForForm"
          role="status"
          class="text-xs text-foreground"
          data-testid="ai-memory-service-verified"
        >
          {{
            t('aiAssistant.memoryService.verifiedHint', {
              endpoint: verifiedForForm.destinationLabel,
            })
          }}
        </p>
        <p
          v-else-if="formProbe?.status === 'failed'"
          role="alert"
          class="text-xs text-destructive"
          data-testid="ai-memory-service-probe-error"
        >
          {{ failureReasonText(formProbe) }}
        </p>

        <div class="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            size="sm"
            :disabled="busy || !serviceDescription || !form.endpoint.trim() || !form.bank.trim()"
            data-testid="ai-memory-service-save"
          >
            {{ t('aiAssistant.memoryService.save') }}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            :disabled="busy || !canVerify"
            data-testid="ai-memory-service-verify"
            @click="verify"
          >
            <RefreshCw class="size-3.5" :class="{ 'animate-spin': verifying }" aria-hidden="true" />
            {{ t('aiAssistant.memoryService.verify') }}
          </Button>
          <Button
            v-if="verifying"
            type="button"
            size="sm"
            variant="ghost"
            data-testid="ai-memory-service-cancel-verify"
            @click="cancelVerify"
          >
            {{ t('aiAssistant.memoryService.cancel') }}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            :disabled="busy"
            data-testid="ai-memory-service-cancel"
            @click="cancelEdit"
          >
            {{ t('aiAssistant.memoryService.cancel') }}
          </Button>
        </div>

        <!-- Explicit bind after a successful verification -->
        <div
          v-if="verifiedForForm && editedService"
          class="flex flex-wrap items-center gap-2 rounded-md bg-muted/40 p-2"
          data-testid="ai-memory-service-verified-actions"
        >
          <p class="min-w-0 flex-1 text-xs">
            {{ t('aiAssistant.memoryService.verifiedUnbound') }}
          </p>
          <Button
            size="sm"
            :disabled="busy || !props.agent"
            data-testid="ai-memory-service-bind-verified"
            @click="bindVerified"
          >
            {{ t('aiAssistant.memoryService.bind') }}
          </Button>
        </div>
      </form>
    </template>
  </div>
</template>
