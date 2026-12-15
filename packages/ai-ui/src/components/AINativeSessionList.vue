<script setup lang="ts">
import { inject, onBeforeUnmount, ref, watch } from 'vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import { useI18n } from 'vue-i18n';
import type { NativeSessionListing, NativeSessionSelection } from '@memoflow/ai-contracts';
import {
  aiUiHost,
  AI_CONFIGURATION_REVISION_KEY,
  AI_LOCAL_AGENT_KEY,
  ASSISTANT_SURFACE_KEY,
} from '../ai-ui-host';

const { t, locale } = useI18n();
const client = inject(AI_LOCAL_AGENT_KEY, undefined);
const desktop = inject(ASSISTANT_SURFACE_KEY, undefined) === 'desktop';
const revision = inject(AI_CONFIGURATION_REVISION_KEY, undefined);
const identity = desktop && client ? aiUiHost.useServerStateIdentityScope() : () => '';
const open = ref(false);
const instances = ref<Array<{ name: string; selection: NativeSessionSelection }>>([]);
const result = ref<NativeSessionListing>();
const busy = ref(false);
const failed = ref(false);
const selected = ref('');
let generation = 0;

function clear() {
  generation++;
  open.value = false;
  instances.value = [];
  result.value = undefined;
  selected.value = '';
  failed.value = false;
  busy.value = false;
}

watch([identity, () => revision?.value], clear, { flush: 'sync' });
onBeforeUnmount(clear);

async function read(instance?: (typeof instances.value)[number]) {
  if (!client || !desktop || busy.value) return;
  const request = ++generation;
  const scope = identity();
  const current = () => generation === request && scope === identity();
  open.value = true;
  busy.value = true;
  failed.value = false;
  result.value = undefined;
  selected.value = instance?.selection.connectionId ?? '';
  try {
    if (instance) {
      const rows = await client.listNativeSessions(instance.selection);
      if (current()) result.value = rows;
    } else {
      const connections = await client.listConnections();
      if (current())
        instances.value = connections
          .filter((row) => row.driver === 'dsh' && row.enabled)
          .map(({ name, id, revision, createdAt }) => ({
            name,
            selection: { connectionId: id, revision, createdAt },
          }));
    }
  } catch {
    if (current()) failed.value = true;
  } finally {
    if (current()) busy.value = false;
  }
}
</script>

<template>
  <section v-if="desktop && client?.listNativeSessions" class="mt-1 text-xs">
    <Button
      variant="ghost"
      size="sm"
      type="button"
      class="w-full justify-start px-2 text-xs font-semibold text-muted-foreground"
      data-testid="ai-native-history"
      :aria-expanded="open"
      @click="open ? clear() : read()"
    >
      {{ t('aiAssistant.chatPage.sidebar.nativeSessions') }}
    </Button>
    <div v-if="open" class="space-y-1 px-2 py-1">
      <p class="text-muted-foreground">{{ t('aiAssistant.chatPage.sidebar.nativeScope') }}</p>
      <Button
        variant="ghost"
        size="sm"
        v-for="instance in instances"
        :key="instance.selection.connectionId"
        type="button"
        class="block w-full truncate px-2 text-left text-xs aria-pressed:bg-muted"
        :disabled="busy"
        :aria-pressed="instance.selection.connectionId === selected"
        data-testid="ai-native-instance"
        @click="read(instance)"
      >
        {{ instance.name }}
      </Button>
      <div>
        <p v-if="busy" role="status">{{ t('aiAssistant.chatPage.sidebar.nativeLoading') }}</p>
        <p v-else-if="failed" role="status">
          {{ t('aiAssistant.chatPage.sidebar.nativeFailed') }}
        </p>
        <p v-else-if="!instances.length" role="status">
          {{ t('aiAssistant.chatPage.sidebar.nativeNoInstances') }}
        </p>
        <p v-else-if="result?.status === 'unsupported'" role="status">
          {{ t('aiAssistant.chatPage.sidebar.nativeUnsupported') }}
        </p>
        <template v-else-if="result?.status === 'available'">
          <ol class="max-h-52 overflow-y-auto">
            <li v-for="(row, index) in result.sessions" :key="row.key" class="py-1">
              {{ t('aiAssistant.chatPage.sidebar.nativeRow', { n: index + 1 }) }}
              <time
                v-if="row.updatedAt !== null"
                :datetime="new Date(row.updatedAt).toISOString()"
                >{{ new Date(row.updatedAt).toLocaleString(locale) }}</time
              >
            </li>
          </ol>
          <p v-if="result.hasMore" role="status">
            {{ t('aiAssistant.chatPage.sidebar.nativeLimited') }}
          </p>
          <p v-else-if="!result.sessions.length" role="status">
            {{ t('aiAssistant.chatPage.sidebar.nativeEmpty') }}
          </p>
        </template>
      </div>
    </div>
  </section>
</template>
