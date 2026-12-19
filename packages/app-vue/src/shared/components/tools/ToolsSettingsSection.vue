<script setup lang="ts">
import { computed, inject, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, Pencil, Plus, RefreshCw, ShieldCheck, Trash2 } from '@lucide/vue';
import {
  isAgentMcpServerOff,
  suggestMcpServerName,
  type AgentMcpServer,
  type AgentToolsSettingsSnapshot,
  type McpGatewayServer,
  type McpGatewayServers,
  type McpServerConfig,
} from '@memoflow/ai-contracts';
import {
  Badge,
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
} from '@memoflow/ui-vue-shadcn';
import { toast } from 'vue-sonner';
import { AI_AGENT_TOOLS_KEY } from '../../../di/keys';
import {
  SettingsSection,
  SettingsPropertyRow,
  SettingsStatusBlock,
} from '../../../components/shared/settings';
import McpServerDialog, { type McpServerDialogMode } from './McpServerDialog.vue';
import McpSignInDialog, { type McpSignInStep } from './McpSignInDialog.vue';
import {
  configOf,
  formatAgentSourcesCompact,
  formatAgentSourcesDetail,
  groupMcpServers,
  isAgentMcpServerAdded,
  mcpServerNote,
  sortAgentMcpServers,
  type McpServerGroup,
  type McpServerNoteKind,
} from './tools-settings.logic';

const { t } = useI18n();
const toolsClient = inject(AI_AGENT_TOOLS_KEY, null);

const loading = ref(true);
const loadError = ref<string | null>(null);
const settings = ref<AgentToolsSettingsSnapshot | null>(null);
const gateway = ref<McpGatewayServers | null>(null);
const discovered = ref<ReadonlyArray<AgentMcpServer>>([]);
const discovering = ref(false);
const discoverError = ref<string | null>(null);
const agentFilter = ref('all');
const signingOutServer = ref<string | null>(null);

const dialogOpen = ref(false);
const dialogMode = ref<McpServerDialogMode | null>(null);

const signInDialogOpen = ref(false);
const signInServer = ref('');

const configuredNames = computed(() => new Set(Object.keys(settings.value?.mcpServers ?? {})));
const configs = computed(() => settings.value?.mcpServers ?? {});

const groupedServers = computed(() => {
  if (!gateway.value) return { groups: [], showGroupHeaders: false };
  return groupMcpServers(gateway.value.servers);
});

const agentFilterOptions = computed(() => {
  const names = new Set<string>();
  for (const srv of discovered.value) {
    for (const src of srv.sources) {
      names.add(src.agent);
    }
  }
  return Array.from(names).sort((a, b) => a.localeCompare(b));
});

const filteredDiscovered = computed(() => {
  const list =
    agentFilter.value === 'all'
      ? discovered.value
      : discovered.value.filter((srv) => srv.sources.some((s) => s.agent === agentFilter.value));
  return sortAgentMcpServers(list, configs.value);
});

async function refreshCore() {
  if (!toolsClient) {
    loading.value = false;
    loadError.value = t('setting.tools.desktopOnly');
    return;
  }
  loadError.value = null;
  try {
    const [settingsRes, gatewayRes] = await Promise.all([
      toolsClient.getSettings(),
      toolsClient.gatewayServers(),
    ]);
    settings.value = settingsRes;
    gateway.value = gatewayRes;
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : String(err);
  }
  loading.value = false;
}

async function refreshDiscovered() {
  if (!toolsClient) return;
  discovering.value = true;
  discoverError.value = null;
  try {
    const res = await toolsClient.listAgentMcpServers();
    discovered.value = res.servers;
  } catch (err) {
    discoverError.value = err instanceof Error ? err.message : String(err);
  }
  discovering.value = false;
}

onMounted(async () => {
  await refreshCore();
  void refreshDiscovered();
});

function openAddDialog() {
  dialogMode.value = { kind: 'add' };
  dialogOpen.value = true;
}

function openEditDialog(name: string, config: McpServerConfig) {
  dialogMode.value = { kind: 'edit', name, config };
  dialogOpen.value = true;
}

function openImportDialog(server: AgentMcpServer) {
  const name = suggestMcpServerName(server.name, configuredNames.value);
  dialogMode.value = { kind: 'import', name, server };
  dialogOpen.value = true;
}

async function onDialogSaved(name: string, config: McpServerConfig, isEdit: boolean) {
  await refreshCore();
  if (!isEdit && config.transport.type === 'http') {
    const srv = gateway.value?.servers.find((s) => s.name === name);
    if (srv?.signIn === 'signed-out' && srv.unavailable === undefined) {
      openSignIn(name);
    }
  }
}

async function toggleGatewayEnabled(enabled: boolean) {
  if (!toolsClient) return;
  try {
    await toolsClient.updateSettings({ mcpGatewayEnabled: enabled });
    await refreshCore();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  }
}

async function toggleServerEnabled(name: string, enabled: boolean) {
  if (!toolsClient) return;
  const existing = configOf(configs.value, name);
  if (!existing) return;
  try {
    await toolsClient.updateSettings({
      mcpServers: { [name]: { ...existing, enabled } },
    });
    await refreshCore();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  }
}

async function removeServer(name: string) {
  if (!toolsClient) return;
  try {
    await toolsClient.gatewaySignOut(name, name);
    await toolsClient.updateSettings({
      mcpServers: { [name]: null },
    });
    toast.success(t('setting.tools.removedServerToast', { server: name }));
    await refreshCore();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  }
}

function openSignIn(serverName: string) {
  signInServer.value = serverName;
  signInDialogOpen.value = true;
}

async function startSignIn(): Promise<McpSignInStep<string | null>> {
  if (!toolsClient || !signInServer.value) {
    return { ok: false, message: t('setting.tools.desktopOnly') };
  }
  try {
    const res = await toolsClient.gatewaySignInStart(signInServer.value);
    return { ok: true, value: res.authorizationUrl };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function completeSignIn(callbackUrl: string): Promise<McpSignInStep<unknown>> {
  if (!toolsClient || !signInServer.value) {
    return { ok: false, message: t('setting.tools.desktopOnly') };
  }
  try {
    await toolsClient.gatewaySignInComplete(signInServer.value, callbackUrl);
    await refreshCore();
    return { ok: true, value: null };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function signOutServer(serverName: string) {
  if (!toolsClient) return;
  signingOutServer.value = serverName;
  try {
    await toolsClient.gatewaySignOut(serverName);
    toast.success(t('setting.tools.signedOutToast', { server: serverName }));
    await refreshCore();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  } finally {
    signingOutServer.value = null;
  }
}

function isDiscoveredOff(name: string): boolean {
  if (!settings.value) return false;
  return isAgentMcpServerOff(settings.value, name);
}

async function toggleDiscoveredOff(name: string, off: boolean) {
  if (!toolsClient || !settings.value) return;
  const current = settings.value.disabledAgentMcpServers;
  const next = off
    ? Array.from(new Set([...current, name]))
    : current.filter((item) => item !== name);
  try {
    settings.value = await toolsClient.updateSettings({ disabledAgentMcpServers: next });
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err));
  }
}

function groupHeading(group: McpServerGroup): string {
  switch (group) {
    case 'signed-in':
      return t('setting.tools.groupSignedIn');
    case 'needs-sign-in':
      return t('setting.tools.groupNeedsSignIn');
    case 'other':
      return t('setting.tools.groupOther');
  }
}

function noteLabel(kind: McpServerNoteKind): string {
  return t(`setting.tools.notes.${kind}`);
}

function serverOffersSignIn(server: McpGatewayServer): boolean {
  return server.signIn === 'signed-out' && server.unavailable === undefined;
}
</script>

<template>
  <div class="space-y-6" data-testid="ai-tools-settings">
    <SettingsStatusBlock v-if="loadError" tone="destructive" :title="loadError" />

    <template v-else>
      <SettingsSection
        :title="t('setting.tools.builtinTitle')"
        :description="t('setting.tools.builtinDescription')"
      >
        <SettingsPropertyRow
          :title="t('setting.tools.builtinBridgeTitle')"
          :description="t('setting.tools.builtinBridgeDescription')"
        >
          <Badge variant="secondary" class="gap-1">
            <ShieldCheck class="size-3.5" />
            {{ t('setting.tools.alwaysEnabled') }}
          </Badge>
        </SettingsPropertyRow>

        <SettingsPropertyRow
          :title="t('setting.tools.gatewayTitle')"
          :description="t('setting.tools.gatewayDescription')"
        >
          <Switch
            :aria-label="t('setting.tools.gatewayTitle')"
            :model-value="settings?.mcpGatewayEnabled ?? true"
            :disabled="loading"
            @update:model-value="toggleGatewayEnabled(Boolean($event))"
          />
        </SettingsPropertyRow>
      </SettingsSection>

      <SettingsSection
        :title="t('setting.tools.mcpServersTitle')"
        :description="t('setting.tools.mcpServersDescription')"
      >
        <template #actions>
          <Button
            v-if="toolsClient"
            size="sm"
            variant="outline"
            data-testid="mcp-add-server-btn"
            @click="openAddDialog"
          >
            <Plus class="mr-1.5 size-3.5" />
            {{ t('setting.tools.addServerButton') }}
          </Button>
        </template>

        <div v-if="loading" class="px-4 py-6 text-sm text-muted-foreground">
          {{ t('common.loading') }}
        </div>

        <div
          v-else-if="!gateway || gateway.servers.length === 0"
          class="px-4 py-6 text-sm text-muted-foreground"
        >
          {{ t('setting.tools.noMcpServers') }}
        </div>

        <div v-else class="divide-y divide-border/50">
          <template v-for="{ group, servers } in groupedServers.groups" :key="group">
            <div
              v-if="groupedServers.showGroupHeaders"
              class="bg-muted/30 px-4 py-1.5 text-xs font-medium text-muted-foreground"
            >
              {{ groupHeading(group) }}
            </div>

            <div
              v-for="server in servers"
              :key="server.name"
              class="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              :class="{ 'opacity-60': server.unavailable === 'turned-off' }"
            >
              <div class="min-w-0 flex-1 space-y-0.5">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-medium text-sm text-foreground">{{ server.name }}</span>
                  <Badge
                    v-if="mcpServerNote(server, configOf(configs, server.name))"
                    :variant="
                      mcpServerNote(server, configOf(configs, server.name))!.tone === 'error'
                        ? 'destructive'
                        : 'secondary'
                    "
                    class="text-[11px]"
                  >
                    {{ noteLabel(mcpServerNote(server, configOf(configs, server.name))!.kind) }}
                  </Badge>
                </div>
                <p class="truncate font-mono text-xs text-muted-foreground">
                  {{ server.summary }}
                </p>
              </div>

              <div class="flex items-center gap-2">
                <Button
                  v-if="server.signIn === 'signed-in'"
                  size="sm"
                  variant="outline"
                  :disabled="signingOutServer === server.name"
                  @click="signOutServer(server.name)"
                >
                  {{
                    signingOutServer === server.name
                      ? t('setting.tools.signingOut')
                      : t('setting.tools.signOut')
                  }}
                </Button>
                <Button
                  v-else-if="serverOffersSignIn(server)"
                  size="sm"
                  variant="default"
                  @click="openSignIn(server.name)"
                >
                  {{ t('setting.tools.signIn') }}
                </Button>
                <Button
                  v-else-if="server.signIn === 'unreachable'"
                  size="sm"
                  variant="outline"
                  @click="refreshCore"
                >
                  {{ t('setting.tools.recheck') }}
                </Button>

                <Switch
                  v-if="configOf(configs, server.name)"
                  :aria-label="server.name"
                  :model-value="configOf(configs, server.name)!.enabled"
                  @update:model-value="toggleServerEnabled(server.name, Boolean($event))"
                />

                <Button
                  v-if="configOf(configs, server.name)"
                  size="icon"
                  variant="ghost"
                  :title="t('common.edit')"
                  :aria-label="`${t('common.edit')} ${server.name}`"
                  @click="openEditDialog(server.name, configOf(configs, server.name)!)"
                >
                  <Pencil class="size-3.5" />
                </Button>

                <Button
                  size="icon"
                  variant="ghost"
                  :title="t('common.delete')"
                  :aria-label="`${t('common.delete')} ${server.name}`"
                  @click="removeServer(server.name)"
                >
                  <Trash2 class="size-3.5 text-destructive" />
                </Button>
              </div>
            </div>
          </template>
        </div>
      </SettingsSection>

      <SettingsSection
        :title="t('setting.tools.discoveredTitle')"
        :description="t('setting.tools.discoveredDescription')"
      >
        <template #actions>
          <div class="flex items-center gap-2">
            <Select v-if="agentFilterOptions.length > 1" v-model="agentFilter">
              <SelectTrigger class="h-8 w-36 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{{ t('setting.tools.allAgents') }}</SelectItem>
                <SelectItem v-for="agent in agentFilterOptions" :key="agent" :value="agent">
                  {{ agent }}
                </SelectItem>
              </SelectContent>
            </Select>
            <Button size="sm" variant="ghost" :disabled="discovering" @click="refreshDiscovered">
              <RefreshCw class="size-3.5" :class="{ 'animate-spin': discovering }" />
            </Button>
          </div>
        </template>

        <div
          v-if="discovering && discovered.length === 0"
          class="px-4 py-6 text-sm text-muted-foreground"
        >
          {{ t('setting.tools.discovering') }}
        </div>

        <div v-else-if="discoverError" class="px-4 py-4 text-xs text-destructive">
          {{ discoverError }}
        </div>

        <div
          v-else-if="filteredDiscovered.length === 0"
          class="px-4 py-6 text-sm text-muted-foreground"
        >
          {{ t('setting.tools.noDiscoveredServers') }}
        </div>

        <div v-else class="divide-y divide-border/50">
          <div
            v-for="server in filteredDiscovered"
            :key="server.name"
            class="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
            :class="{ 'opacity-60': isDiscoveredOff(server.name) }"
          >
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-medium text-sm text-foreground">{{ server.name }}</span>
                <span
                  class="text-xs text-muted-foreground"
                  :title="formatAgentSourcesDetail(server.sources)"
                >
                  {{ formatAgentSourcesCompact(server.sources) }}
                </span>
              </div>
              <p v-if="server.transport" class="truncate font-mono text-xs text-muted-foreground">
                {{
                  server.transport.type === 'stdio'
                    ? [server.transport.command, ...server.transport.args].join(' ')
                    : server.transport.url
                }}
              </p>
              <p v-else-if="server.unsupported === 'sse'" class="text-xs text-muted-foreground">
                {{ t('setting.tools.unsupportedSse') }}
              </p>
            </div>

            <div class="flex items-center gap-2">
              <Badge
                v-if="isAgentMcpServerAdded(server, configs)"
                variant="secondary"
                class="gap-1"
              >
                <Check class="size-3" />
                {{ t('setting.tools.added') }}
              </Badge>
              <Button
                v-else-if="server.transport"
                size="sm"
                variant="outline"
                @click="openImportDialog(server)"
              >
                {{ t('setting.tools.add') }}
              </Button>

              <Button
                v-if="isDiscoveredOff(server.name)"
                size="sm"
                variant="outline"
                @click="toggleDiscoveredOff(server.name, false)"
              >
                {{ t('setting.tools.turnOn') }}
              </Button>
              <Button
                v-else-if="!server.name.includes('.')"
                size="sm"
                variant="ghost"
                @click="toggleDiscoveredOff(server.name, true)"
              >
                {{ t('setting.tools.turnOff') }}
              </Button>
            </div>
          </div>
        </div>
      </SettingsSection>
    </template>

    <McpServerDialog
      v-if="toolsClient"
      v-model:open="dialogOpen"
      :mode="dialogMode"
      :names="configuredNames"
      :tools-client="toolsClient"
      @saved="onDialogSaved"
    />

    <McpSignInDialog
      v-if="toolsClient"
      v-model:open="signInDialogOpen"
      :server="signInServer"
      :start="startSignIn"
      :complete="completeSignIn"
    />
  </div>
</template>
