<script setup lang="ts">
import { computed, inject, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { searchAcpRegistry, type AcpCatalogSnapshot } from '@memoflow/ai-contracts';
import { Button, Input } from '@memoflow/ui-vue-shadcn';
import { settingUiHost } from '../setting-ui-host';

const { t } = useI18n();
const props = defineProps<{ disabled: boolean }>();
const emit = defineEmits<{ choose: [driver: AcpCatalogSnapshot['entries'][number]['driver']] }>();
const local = inject(settingUiHost.AI_LOCAL_AGENT_KEY, undefined);
const snapshot = ref<AcpCatalogSnapshot>();
const query = ref('');
const loading = ref(false);
const failed = ref(false);
const results = computed(() => searchAcpRegistry(snapshot.value?.entries ?? [], query.value));

async function refresh() {
  if (props.disabled || loading.value || !local?.readAcpCatalog) return;
  snapshot.value = undefined;
  loading.value = true;
  failed.value = false;
  try {
    snapshot.value = await local.readAcpCatalog();
  } catch {
    failed.value = true;
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <section v-if="local?.readAcpCatalog" class="space-y-2 text-sm">
    <Button
      type="button"
      variant="outline"
      :disabled="disabled || loading"
      data-testid="acp-catalog-load"
      @click="refresh"
    >
      {{
        t(
          loading
            ? 'setting.agentInstances.acpCatalog.loading'
            : 'setting.agentInstances.acpCatalog.load',
        )
      }}
    </Button>
    <p v-if="failed" role="alert">{{ t('setting.agentInstances.acpCatalog.unavailable') }}</p>
    <template v-if="snapshot">
      <p class="text-muted-foreground">{{ t('setting.agentInstances.acpCatalog.notice') }}</p>
      <p class="text-xs text-muted-foreground">
        {{ snapshot.target ?? t('setting.agentInstances.acpCatalog.unsupported') }} · ACP
        {{ snapshot.revision.slice(0, 8) }}
      </p>
      <Input
        v-model="query"
        data-testid="acp-catalog-search"
        type="search"
        maxlength="96"
        :aria-label="t('setting.agentInstances.acpCatalog.search')"
        :placeholder="t('setting.agentInstances.acpCatalog.search')"
      />
      <p v-if="!results.length" role="status">{{ t('setting.agentInstances.acpCatalog.empty') }}</p>
      <Button
        variant="ghost"
        v-for="entry in results"
        :key="entry.driver"
        type="button"
        :data-testid="'acp-catalog-' + entry.driver"
        class="h-auto w-full flex-col items-start whitespace-normal px-3 py-2 text-left"
        :disabled="disabled || !entry.manualSetup"
        @click="entry.manualSetup && emit('choose', entry.driver)"
      >
        <span class="font-medium">{{ entry.label }} · {{ entry.version }}</span>
        <span class="text-xs text-muted-foreground">{{
          t('setting.agentInstances.acpCatalog.' + entry.status)
        }}</span>
      </Button>
    </template>
  </section>
</template>
