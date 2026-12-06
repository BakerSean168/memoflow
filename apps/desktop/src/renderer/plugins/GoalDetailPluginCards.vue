<template>
  <PluginSummaryCards v-if="loading" :cards="[]" loading />
  <template v-else>
    <PluginSummaryCards
      v-for="group in groups"
      :key="group.pluginId"
      :cards="group.cards"
      :key-prefix="`${group.pluginId}:`"
    />
  </template>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import type { PluginCardGroup, PluginCardsReadAllResponse } from '@memoflow/plugin-contracts';
import { PluginCardsReadAllResponseSchema } from '@memoflow/plugin-contracts';
import { PluginChannels } from '@memoflow/desktop-contracts';
import { requireElectronBridge } from '../platform/electron-bridge';
import PluginSummaryCards from './PluginSummaryCards.vue';

/**
 * Goal detail cards, aggregated across every enabled plugin. The Goal page owns
 * no plugin UI session, so there is no generation to send; Main opens one handle
 * per plugin. Failures and empty results hide the area — no error text and no
 * plugin-authored markup reaches the host page.
 */
const bridge = requireElectronBridge('GoalDetailPluginCards');
const groups = ref<readonly PluginCardGroup[]>([]);
const loading = ref(false);
let sequence = 0;

onMounted(async () => {
  const current = ++sequence;
  loading.value = true;
  try {
    const raw = (await bridge.invoke(PluginChannels.CARDS_READ_ALL, {
      surface: 'goal-detail',
    })) as PluginCardsReadAllResponse | undefined;
    if (current !== sequence) return;
    const parsed = PluginCardsReadAllResponseSchema.safeParse(raw);
    groups.value = parsed.success && parsed.data.ok ? parsed.data.groups : [];
  } catch {
    if (current === sequence) groups.value = [];
  } finally {
    if (current === sequence) loading.value = false;
  }
});

onBeforeUnmount(() => {
  sequence++;
});
</script>
