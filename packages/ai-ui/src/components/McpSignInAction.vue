<script setup lang="ts">
import { computed, inject, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  isAgentMcpServerOff,
  isHostMcpServer,
  type AgentToolsSettingsSnapshot,
} from '@memoflow/ai-contracts';
import { Button } from '@memoflow/ui-vue-shadcn';
import { AI_AGENT_TOOLS_KEY } from '../ai-ui-host';
import McpSignInDialog, { type McpSignInStep } from './McpSignInDialog.vue';

const props = defineProps<{
  server: string;
}>();

const { t } = useI18n();
const toolsClient = AI_AGENT_TOOLS_KEY ? inject(AI_AGENT_TOOLS_KEY, null) : null;
const dialogOpen = ref(false);
const settings = ref<AgentToolsSettingsSnapshot | null>(null);
const signedIn = ref(false);

const ownServer = computed(
  () =>
    settings.value != null &&
    !isHostMcpServer(settings.value, props.server) &&
    !props.server.includes('.'),
);
const turnedOff = computed(
  () => settings.value != null && isAgentMcpServerOff(settings.value, props.server),
);

async function refresh() {
  if (!toolsClient) return;
  try {
    const [settingsRes, gatewayRes] = await Promise.all([
      toolsClient.getSettings(),
      toolsClient.gatewayServers(),
    ]);
    settings.value = settingsRes;
    const found = gatewayRes.servers.find((s) => s.name === props.server);
    if (gatewayRes.enabled && found?.signIn === 'signed-in') {
      signedIn.value = true;
    }
  } catch {
    // Ignore transient refresh failures in chat action.
  }
}

onMounted(() => {
  void refresh();
});

async function start(): Promise<McpSignInStep<string | null>> {
  if (!toolsClient) return { ok: false, message: t('setting.tools.desktopOnly') };
  try {
    const res = await toolsClient.gatewaySignInStart(props.server);
    return { ok: true, value: res.authorizationUrl };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function complete(callbackUrl: string): Promise<McpSignInStep<unknown>> {
  if (!toolsClient) return { ok: false, message: t('setting.tools.desktopOnly') };
  try {
    await toolsClient.gatewaySignInComplete(props.server, callbackUrl);
    signedIn.value = true;
    await refresh();
    return { ok: true, value: null };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

async function turnOffOwnServer() {
  if (!toolsClient || !settings.value) return;
  const next = Array.from(new Set([...settings.value.disabledAgentMcpServers, props.server]));
  settings.value = await toolsClient.updateSettings({ disabledAgentMcpServers: next });
}
</script>

<template>
  <template v-if="toolsClient">
    <span v-if="signedIn" class="shrink-0 text-sm text-emerald-500">
      {{ t('setting.tools.groupSignedIn') }}
    </span>
    <span v-else-if="turnedOff" class="shrink-0 text-sm text-muted-foreground">
      {{ t('setting.tools.notes.turned-off') }}
    </span>
    <div v-else class="flex items-center gap-2">
      <Button
        type="button"
        variant="link"
        size="sm"
        class="h-auto p-0 text-xs"
        @click.stop="dialogOpen = true"
      >
        {{ t('setting.tools.signIn') }}
      </Button>
      <Button
        v-if="ownServer"
        type="button"
        variant="link"
        size="sm"
        class="h-auto p-0 text-xs text-muted-foreground"
        @click.stop="turnOffOwnServer"
      >
        {{ t('setting.tools.turnOff') }}
      </Button>
    </div>

    <McpSignInDialog
      v-model:open="dialogOpen"
      :server="server"
      :start="start"
      :complete="complete"
      @signed-in="signedIn = true"
    />
  </template>
</template>
