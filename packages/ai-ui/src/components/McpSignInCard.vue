<script setup lang="ts">
import { computed, inject, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, Plug } from '@lucide/vue';
import type { McpGatewayServer } from '@memoflow/ai-contracts';
import { Button } from '@memoflow/ui-vue-shadcn';
import { AI_AGENT_TOOLS_KEY } from '../ai-ui-host';
import McpSignInDialog, { type McpSignInStep } from './McpSignInDialog.vue';

const props = defineProps<{
  server: string;
}>();

const { t } = useI18n();
const toolsClient = AI_AGENT_TOOLS_KEY ? inject(AI_AGENT_TOOLS_KEY, null) : null;
const dialogOpen = ref(false);
const gatewayServer = ref<McpGatewayServer | null>(null);
const gatewayEnabled = ref(true);
const signedInLocal = ref(false);

const signedIn = computed(
  () =>
    signedInLocal.value ||
    (gatewayEnabled.value && gatewayServer.value?.signIn === 'signed-in'),
);

async function refresh() {
  if (!toolsClient) return;
  try {
    const res = await toolsClient.gatewayServers();
    gatewayEnabled.value = res.enabled;
    gatewayServer.value = res.servers.find((s) => s.name === props.server) ?? null;
  } catch {
    // Ignore transient refresh failures in chat card.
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
    signedInLocal.value = true;
    await refresh();
    return { ok: true, value: null };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}
</script>

<template>
  <div
    v-if="signedIn || !toolsClient"
    data-v2-item-type="system_notice"
    class="flex items-center gap-2 text-sm text-muted-foreground"
  >
    <Plug class="size-3.5 shrink-0" />
    <span class="truncate">
      {{
        signedIn
          ? t('setting.tools.signedInToast', { server })
          : t('setting.tools.signInTitle', { server })
      }}
    </span>
    <Check v-if="signedIn" class="size-3.5 shrink-0 text-emerald-500" />
  </div>

  <div
    v-else
    data-v2-item-type="system_notice"
    class="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card p-4"
  >
    <div class="flex min-w-0 items-center gap-3">
      <span
        class="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background"
      >
        <Plug class="size-4" />
      </span>
      <div class="flex min-w-0 flex-1 flex-col gap-0.5">
        <p class="truncate text-sm font-medium text-foreground">
          {{ t('setting.tools.signInTitle', { server }) }}
        </p>
        <p v-if="gatewayServer?.summary" class="truncate text-xs text-muted-foreground">
          {{ gatewayServer.summary }}
        </p>
      </div>
      <Button type="button" size="sm" class="shrink-0" @click="dialogOpen = true">
        {{ t('setting.tools.signIn') }}
      </Button>
    </div>
    <p class="text-sm text-muted-foreground">
      {{ t('setting.tools.signInDescription') }}
    </p>
  </div>

  <McpSignInDialog
    v-if="toolsClient"
    v-model:open="dialogOpen"
    :server="server"
    :start="start"
    :complete="complete"
    @signed-in="signedInLocal = true"
  />
</template>
