<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Plus, X } from '@lucide/vue';
import type { AgentMcpServer, McpServerConfig } from '@memoflow/ai-contracts';
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Textarea,
} from '@memoflow/ui-vue-shadcn';
import { toast } from 'vue-sonner';
import {
  configOf,
  draftOf,
  draftProblem,
  newVariableDraft,
  type McpServerDraft,
  type McpVariableDraft,
} from './mcp-server-form.logic';
import type { AgentToolsClient } from '@memoflow/ai-client';

export type McpServerDialogMode =
  | { readonly kind: 'add' }
  | { readonly kind: 'edit'; readonly name: string; readonly config: McpServerConfig }
  | { readonly kind: 'import'; readonly name: string; readonly server: AgentMcpServer };

const props = defineProps<{
  open: boolean;
  mode: McpServerDialogMode | null;
  names: ReadonlySet<string>;
  toolsClient: AgentToolsClient;
}>();

const emit = defineEmits<{
  'update:open': [value: boolean];
  saved: [name: string, config: McpServerConfig, isEdit: boolean];
}>();

const { t } = useI18n();
const draft = ref<McpServerDraft>(draftOf(''));
const attempted = ref(false);
const saving = ref(false);
const failure = ref<string | null>(null);

watch(
  () => [props.open, props.mode] as const,
  ([isOpen, mode]) => {
    if (!isOpen || !mode) return;
    attempted.value = false;
    saving.value = false;
    failure.value = null;
    if (mode.kind === 'add') {
      draft.value = draftOf('');
    } else if (mode.kind === 'edit') {
      draft.value = draftOf(mode.name, mode.config.transport);
    } else {
      draft.value = draftOf(mode.name, mode.server.transport);
    }
  },
  { immediate: true },
);

const taken = computed(() => {
  const mode = props.mode;
  return new Set([...props.names].filter((name) => mode?.kind !== 'edit' || name !== mode.name));
});

const problem = computed(() =>
  attempted.value ? draftProblem(draft.value, taken.value) : undefined,
);

const isHttp = computed(() => draft.value.kind === 'http');

function updateDraft(patch: Partial<McpServerDraft>) {
  draft.value = { ...draft.value, ...patch };
}

function updateVariable(id: number, patch: Partial<McpVariableDraft>) {
  updateDraft({
    variables: draft.value.variables.map((v) => (v.id === id ? { ...v, ...patch } : v)),
  });
}

function addVariable() {
  updateDraft({ variables: [...draft.value.variables, newVariableDraft()] });
}

function removeVariable(id: number) {
  updateDraft({ variables: draft.value.variables.filter((v) => v.id !== id) });
}

function problemMessage(field: string): string | null {
  const p = problem.value;
  if (!p || p.field !== field) return null;
  if (p.field === 'name') {
    return p.reason === 'taken'
      ? t('setting.tools.validation.nameTaken')
      : t('setting.tools.validation.nameInvalid');
  }
  if (p.field === 'command') return t('setting.tools.validation.commandMissing');
  if (p.field === 'url') {
    return p.reason === 'missing'
      ? t('setting.tools.validation.urlMissing')
      : t('setting.tools.validation.urlInvalid');
  }
  if (p.field === 'clientId') return t('setting.tools.validation.clientIdMissing');
  if (p.field === 'issuer' || p.field === 'tokenEndpoint') {
    return t('setting.tools.validation.urlInvalid');
  }
  return null;
}

async function submit() {
  attempted.value = true;
  const mode = props.mode;
  if (!mode || draftProblem(draft.value, taken.value) !== undefined) return;
  const name = draft.value.name.trim();
  const config = configOf(
    draft.value,
    mode.kind === 'edit'
      ? mode.config
      : mode.kind === 'import'
        ? { enabled: mode.server.sources.some((s) => s.disabled !== true) }
        : undefined,
  );
  saving.value = true;
  failure.value = null;

  const previous = mode.kind === 'edit' ? mode.config.transport : undefined;
  const moved =
    previous?.type === 'http' &&
    (config.transport.type !== 'http' || config.transport.url !== previous.url);
  try {
    if (moved) {
      await props.toolsClient.gatewaySignOut(name);
    }
    await props.toolsClient.updateSettings({
      mcpServers: { [name]: config },
    });
  } catch (err) {
    saving.value = false;
    failure.value = err instanceof Error ? err.message : String(err);
    return;
  }
  saving.value = false;

  emit('update:open', false);
  emit('saved', name, config, mode.kind === 'edit');
  toast.success(
    mode.kind === 'edit'
      ? t('setting.tools.savedServerToast', { server: name })
      : t('setting.tools.addedServerToast', { server: name }),
  );
}
</script>

<template>
  <Dialog :open="open" @update:open="emit('update:open', $event)">
    <DialogContent class="max-w-xl max-h-[85vh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>
          {{
            mode?.kind === 'edit'
              ? t('setting.tools.editServerTitle', { server: mode.name })
              : mode?.kind === 'import'
                ? t('setting.tools.importServerTitle', { server: mode.name })
                : t('setting.tools.addServerTitle')
          }}
        </DialogTitle>
        <DialogDescription>
          {{
            mode?.kind === 'import'
              ? t('setting.tools.importServerDescription')
              : t('setting.tools.addServerDescription')
          }}
        </DialogDescription>
      </DialogHeader>

      <form class="space-y-4 py-1" @submit.prevent="submit">
        <div class="space-y-1.5">
          <Label for="mcp-server-name">{{ t('setting.tools.serverNameLabel') }}</Label>
          <Input
            id="mcp-server-name"
            :model-value="draft.name"
            :disabled="mode?.kind === 'edit'"
            autocomplete="off"
            spellcheck="false"
            @update:model-value="updateDraft({ name: String($event) })"
          />
          <p v-if="problemMessage('name')" class="text-xs text-destructive">
            {{ problemMessage('name') }}
          </p>
        </div>

        <div v-if="mode?.kind === 'add'" class="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            :variant="draft.kind === 'stdio' ? 'default' : 'outline'"
            @click="updateDraft({ kind: 'stdio' })"
          >
            {{ t('setting.tools.transportCommand') }}
          </Button>
          <Button
            type="button"
            size="sm"
            :variant="draft.kind === 'http' ? 'default' : 'outline'"
            @click="updateDraft({ kind: 'http' })"
          >
            {{ t('setting.tools.transportUrl') }}
          </Button>
        </div>

        <template v-if="isHttp">
          <div class="space-y-1.5">
            <Label for="mcp-server-url">{{ t('setting.tools.urlLabel') }}</Label>
            <Input
              id="mcp-server-url"
              :model-value="draft.url"
              placeholder="https://"
              autocomplete="off"
              spellcheck="false"
              @update:model-value="updateDraft({ url: String($event) })"
            />
            <p v-if="problemMessage('url')" class="text-xs text-destructive">
              {{ problemMessage('url') }}
            </p>
          </div>
        </template>

        <template v-else>
          <div class="space-y-1.5">
            <Label for="mcp-server-cmd">{{ t('setting.tools.commandLabel') }}</Label>
            <Input
              id="mcp-server-cmd"
              :model-value="draft.command"
              placeholder="npx"
              autocomplete="off"
              spellcheck="false"
              @update:model-value="updateDraft({ command: String($event) })"
            />
            <p v-if="problemMessage('command')" class="text-xs text-destructive">
              {{ problemMessage('command') }}
            </p>
          </div>
          <div class="space-y-1.5">
            <Label for="mcp-server-args">{{ t('setting.tools.argsLabel') }}</Label>
            <Textarea
              id="mcp-server-args"
              :model-value="draft.args"
              :rows="3"
              spellcheck="false"
              @update:model-value="updateDraft({ args: String($event) })"
            />
          </div>
        </template>

        <div class="space-y-2">
          <div class="flex items-center justify-between gap-2">
            <Label>
              {{ isHttp ? t('setting.tools.headersLabel') : t('setting.tools.envVarsLabel') }}
            </Label>
            <Button type="button" size="sm" variant="outline" @click="addVariable">
              <Plus class="mr-1 size-3.5" />
              {{ isHttp ? t('setting.tools.addHeader') : t('setting.tools.addEnvVar') }}
            </Button>
          </div>

          <div
            v-for="variable in draft.variables"
            :key="variable.id"
            class="grid grid-cols-[1fr_1fr_auto_auto] items-center gap-2"
          >
            <Input
              :model-value="variable.name"
              :placeholder="isHttp ? 'Header' : 'NAME'"
              autocomplete="off"
              spellcheck="false"
              @update:model-value="updateVariable(variable.id, { name: String($event) })"
            />
            <Input
              :model-value="variable.value"
              :type="variable.sensitive ? 'password' : 'text'"
              :placeholder="variable.savedAs ? t('setting.tools.secretSavedPlaceholder') : 'Value'"
              autocomplete="off"
              spellcheck="false"
              @update:model-value="updateVariable(variable.id, { value: String($event) })"
            />
            <label class="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Checkbox
                :aria-label="t('setting.tools.secretFlag')"
                :model-value="variable.sensitive"
                @update:model-value="updateVariable(variable.id, { sensitive: Boolean($event) })"
              />
              {{ t('setting.tools.secretFlag') }}
            </label>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              :aria-label="[t('common.delete'), variable.name].join(' ').trim()"
              @click="removeVariable(variable.id)"
            >
              <X class="size-4" />
            </Button>
          </div>
          <p class="text-xs text-muted-foreground">
            {{ t('setting.tools.envRefHint') }}
          </p>
        </div>

        <div v-if="isHttp" class="space-y-3 rounded-lg border border-border/60 p-3">
          <div class="flex items-center justify-between gap-2">
            <Label>{{ t('setting.tools.clientRegistration') }}</Label>
            <div class="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                :variant="!draft.oauth.manual ? 'default' : 'outline'"
                @click="updateDraft({ oauth: { ...draft.oauth, manual: false } })"
              >
                {{ t('setting.tools.automatic') }}
              </Button>
              <Button
                type="button"
                size="sm"
                :variant="draft.oauth.manual ? 'default' : 'outline'"
                @click="updateDraft({ oauth: { ...draft.oauth, manual: true } })"
              >
                {{ t('setting.tools.manual') }}
              </Button>
            </div>
          </div>

          <template v-if="draft.oauth.manual">
            <div class="space-y-1.5">
              <Label for="mcp-oauth-client-id">Client ID</Label>
              <Input
                id="mcp-oauth-client-id"
                :model-value="draft.oauth.clientId"
                autocomplete="off"
                spellcheck="false"
                @update:model-value="
                  updateDraft({ oauth: { ...draft.oauth, clientId: String($event) } })
                "
              />
              <p v-if="problemMessage('clientId')" class="text-xs text-destructive">
                {{ problemMessage('clientId') }}
              </p>
            </div>
            <div class="space-y-1.5">
              <Label for="mcp-oauth-client-secret">Client Secret</Label>
              <Input
                id="mcp-oauth-client-secret"
                type="password"
                :model-value="draft.oauth.clientSecret"
                :placeholder="
                  draft.oauth.secretSaved ? t('setting.tools.secretSavedPlaceholder') : ''
                "
                autocomplete="off"
                @update:model-value="
                  updateDraft({ oauth: { ...draft.oauth, clientSecret: String($event) } })
                "
              />
            </div>
            <div class="space-y-1.5">
              <Label for="mcp-oauth-issuer">Issuer URL</Label>
              <Input
                id="mcp-oauth-issuer"
                :model-value="draft.oauth.issuer"
                placeholder="https://"
                autocomplete="off"
                spellcheck="false"
                @update:model-value="
                  updateDraft({ oauth: { ...draft.oauth, issuer: String($event) } })
                "
              />
              <p v-if="problemMessage('issuer')" class="text-xs text-destructive">
                {{ problemMessage('issuer') }}
              </p>
            </div>
            <div class="space-y-1.5">
              <Label for="mcp-oauth-token">Token Endpoint</Label>
              <Input
                id="mcp-oauth-token"
                :model-value="draft.oauth.tokenEndpoint"
                placeholder="https://"
                autocomplete="off"
                spellcheck="false"
                @update:model-value="
                  updateDraft({ oauth: { ...draft.oauth, tokenEndpoint: String($event) } })
                "
              />
              <p v-if="problemMessage('tokenEndpoint')" class="text-xs text-destructive">
                {{ problemMessage('tokenEndpoint') }}
              </p>
            </div>
          </template>
        </div>

        <p v-if="failure" class="text-xs text-destructive">{{ failure }}</p>
      </form>

      <DialogFooter>
        <Button type="button" variant="outline" @click="emit('update:open', false)">
          {{ t('common.cancel') }}
        </Button>
        <Button type="button" :disabled="saving" @click="submit">
          {{
            saving
              ? t('common.saving')
              : mode?.kind === 'edit'
                ? t('common.save')
                : t('setting.tools.addServerButton')
          }}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
