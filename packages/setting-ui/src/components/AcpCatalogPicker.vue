<script setup lang="ts">
import { computed, inject, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Bot, ExternalLink, Search } from '@lucide/vue';
import type { LiveAcpRegistryAgent } from '@memoflow/ai-contracts';
import { Button, Input } from '@memoflow/ui-vue-shadcn';
import { useSettingUiHost } from '../setting-ui-host';
const settingHost = useSettingUiHost();

const { t } = useI18n();
const props = withDefaults(
  defineProps<{
    disabled: boolean;
    existingSlugs?: readonly string[];
  }>(),
  { existingSlugs: () => [] },
);
const emit = defineEmits<{
  addLive: [agent: LiveAcpRegistryAgent];
  manual: [];
  localCommand: [];
}>();
const local = inject(settingHost.AI_LOCAL_AGENT_KEY, undefined);

function isAdded(agentId: string): boolean {
  const normalized = agentId.trim().toLowerCase();
  return props.existingSlugs.some(
    (slug) => slug.toLowerCase() === normalized || slug.toLowerCase().startsWith(`${normalized}-`),
  );
}

const agents = ref<LiveAcpRegistryAgent[]>([]);
const query = ref('');
const loading = ref(false);
const failed = ref(false);

const filteredAgents = computed(() => {
  const term = query.value.trim().toLowerCase();
  if (!term) return agents.value;
  return agents.value.filter(
    (agent) =>
      agent.id.toLowerCase().includes(term) ||
      agent.name.toLowerCase().includes(term) ||
      agent.description.toLowerCase().includes(term),
  );
});

async function loadRegistry() {
  if (!local?.searchAcpRegistry) return;
  loading.value = true;
  failed.value = false;
  try {
    const result = await local.searchAcpRegistry();
    agents.value = result.agents;
  } catch {
    failed.value = true;
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadRegistry();
});
</script>

<template>
  <section
    v-if="local?.searchAcpRegistry"
    class="space-y-3 text-sm"
    data-testid="acp-registry-step"
  >
    <div class="flex items-center gap-3 pt-1">
      <div class="h-px flex-1 bg-border/70" />
      <span class="text-xs text-muted-foreground">
        {{ t('setting.agentInstances.orChooseAcpRegistry') }}
      </span>
      <div class="h-px flex-1 bg-border/70" />
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <div class="relative min-w-44 flex-1">
        <Search
          class="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          v-model="query"
          data-testid="acp-catalog-search"
          type="search"
          maxlength="96"
          class="h-8 rounded-lg bg-background pl-8 text-xs"
          :disabled="disabled"
          :aria-label="t('setting.agentInstances.searchAgentsPlaceholder')"
          :placeholder="t('setting.agentInstances.searchAgentsPlaceholder')"
        />
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        class="h-8 text-xs text-muted-foreground hover:text-foreground"
        :disabled="disabled"
        data-testid="acp-enter-manually"
        @click="emit('manual')"
      >
        {{ t('setting.agentInstances.enterManually') }}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        class="h-8 text-xs"
        :disabled="disabled"
        data-testid="acp-local-command"
        @click="emit('localCommand')"
      >
        {{ t('setting.agentInstances.localAcpCommand') }}
      </Button>
    </div>

    <p v-if="loading && !agents.length" class="py-4 text-center text-xs text-muted-foreground">
      {{ t('setting.agentInstances.acpCatalog.loading') }}
    </p>
    <div
      v-else-if="failed && !agents.length"
      class="flex items-center justify-between rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
    >
      <span>{{ t('setting.agentInstances.acpCatalog.unavailable') }}</span>
      <Button type="button" variant="ghost" size="sm" class="h-7 text-xs" @click="loadRegistry">
        {{ t('aiAssistant.memory.retry') }}
      </Button>
    </div>
    <p
      v-else-if="!filteredAgents.length"
      role="status"
      class="py-3 text-center text-xs text-muted-foreground"
    >
      {{ t('setting.agentInstances.acpCatalog.empty') }}
    </p>

    <div
      v-else
      class="max-h-60 divide-y divide-border/50 overflow-y-auto rounded-xl border border-border/60 bg-background/60"
      data-testid="acp-registry-list"
    >
      <div
        v-for="agent in filteredAgents"
        :key="agent.id"
        class="flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-muted/30"
        :data-testid="`acp-registry-item-${agent.id}`"
      >
        <div
          class="grid size-7 shrink-0 place-items-center overflow-hidden rounded-md bg-muted/50 text-muted-foreground"
        >
          <img
            v-if="agent.icon"
            :src="agent.icon"
            :alt="agent.name"
            class="size-4 object-contain"
          />
          <Bot v-else class="size-4" aria-hidden="true" />
        </div>
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5">
            <span class="truncate text-sm font-medium text-foreground">{{ agent.name }}</span>
            <span v-if="agent.version" class="font-mono text-[10px] text-muted-foreground">
              v{{ agent.version }}
            </span>
          </div>
          <p v-if="agent.description" class="truncate text-xs text-muted-foreground">
            {{ agent.description }}
          </p>
        </div>
        <div class="flex shrink-0 items-center gap-1.5">
          <a
            v-if="agent.repository"
            :href="agent.repository"
            target="_blank"
            rel="noopener noreferrer"
            class="grid size-7 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
            :aria-label="agent.name"
          >
            <ExternalLink class="size-3.5" aria-hidden="true" />
          </a>
          <Button
            type="button"
            variant="outline"
            size="sm"
            class="h-7 px-2.5 text-xs"
            :disabled="disabled || isAdded(agent.id)"
            :data-testid="`acp-registry-add-${agent.id}`"
            @click="emit('addLive', agent)"
          >
            {{
              isAdded(agent.id)
                ? t('setting.agentInstances.addedAgent')
                : t('setting.agentInstances.addAgent')
            }}
          </Button>
        </div>
      </div>
    </div>
  </section>
</template>
