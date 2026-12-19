<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import {
  ProviderMaintenanceChannels,
  type ProviderMaintenanceStatus,
} from '@memoflow/desktop-contracts';
import { useSettingUiHost } from '../setting-ui-host';
const settingHost = useSettingUiHost();
const props = defineProps<{
  setupOnly?: boolean;
  configuredPath?: string;
  disabled: boolean;
  driver: 'opencode' | 'codex';
}>();
const emit = defineEmits<{ choose: [path: string]; supported: [value: boolean] }>();
const bridge = inject(settingHost.DESKTOP_BRIDGE_KEY, undefined);
type Release = {
  version: string;
  state: 'missing' | 'installed' | 'damaged' | 'blocked';
  source: string;
  recommended: boolean;
  configured?: true;
};
const version = ref('');
const releases = ref<Release[]>([]);
const listedForPath = ref<string>();
const loading = ref(false);
const configuredRelease = computed(() =>
  !props.configuredPath || props.configuredPath !== listedForPath.value
    ? undefined
    : releases.value.find((row) => row.configured && row.state === 'installed'),
);
const recommendedUpdate = computed(() => {
  if (!configuredRelease.value || configuredRelease.value.recommended) return undefined;
  return releases.value.find(
    (row) => row.recommended && (row.state === 'installed' || row.state === 'missing'),
  );
});
const unavailable = ref(false);
const selected = computed(() => releases.value.find((row) => row.version === version.value));
const actions = computed(() => {
  if (running.value) return ['cancel'];
  if (selected.value?.state === 'installed')
    return props.setupOnly ? ['select'] : ['select', 'repair', 'remove'];
  if (selected.value?.state === 'damaged') return ['repair'];
  if (selected.value?.state === 'missing')
    return recommendedUpdate.value?.version === selected.value.version ? ['update'] : ['install'];
  return [];
});
async function refresh() {
  if (loading.value || running.value) return;
  loading.value = true;
  unavailable.value = false;
  try {
    const path = props.configuredPath;
    const rows = (await request('list', path)).releases ?? [];
    if (path !== props.configuredPath) return;
    listedForPath.value = path;
    releases.value = rows;
    if (!rows.some((row) => row.version === version.value))
      version.value = (rows.find((row) => row.recommended) ?? rows[0])?.version ?? '';
  } catch {
    releases.value = [];
    unavailable.value = true;
  } finally {
    loading.value = false;
  }
}
function expanded(event: Event) {
  if ((event.currentTarget as HTMLDetailsElement).open) {
    stage.value = '';
    void refresh();
  }
}
const running = ref(false);
const supported = ref(false);
let disposed = false;
onBeforeUnmount(() => {
  disposed = true;
});
onMounted(async () => {
  try {
    const result = await request('status');
    if (!disposed) {
      supported.value = result.supported === true;
      emit('supported', supported.value);
    }
  } catch {
    // Missing or inconclusive host status does not advertise maintenance.
  }
});
defineExpose({ running, supported });
const stage = ref('');
const { t, locale } = useI18n();
function label(key: string) {
  return key ? t('setting.agentInstances.managedProviderCli.' + key) : '';
}
// An idle maintenance panel has nothing to announce: rendering an empty
// role="status" span is screen-reader noise and makes the detail pane carry
// a second, blank status element next to the native connection status.
const maintenanceStatus = computed(() =>
  [label(loading.value ? 'loading' : stage.value), unavailable.value ? label('unavailable') : '']
    .filter(Boolean)
    .join(' '),
);
async function request(action: string, configuredPath?: string) {
  const reply = (await bridge?.invoke(
    props.driver === 'opencode'
      ? ProviderMaintenanceChannels.MANAGED_OPENCODE
      : ProviderMaintenanceChannels.MANAGED_CODEX,
    {
      action,
      version: version.value,
      locale: locale.value.startsWith('zh') ? 'zh' : 'en',
      ...(action === 'list' && configuredPath && /^(?:[A-Za-z]:[\\/]|\/)/u.test(configuredPath)
        ? { configuredPath }
        : {}),
    },
  )) as {
    ok: boolean;
    data?: Partial<ProviderMaintenanceStatus> & {
      stage: string;
      path?: string;
      releases?: Release[];
    };
  };
  if (!reply?.ok || !reply.data) throw Error('maintenance');
  return reply.data;
}
async function run(action: string) {
  if (action === 'cancel') {
    await request(action).catch(() => undefined);
    return;
  }
  if (running.value || loading.value || props.disabled || !actions.value.includes(action)) return;
  const pathAtStart = props.configuredPath;
  running.value = true;
  stage.value = 'confirm';
  const timer = setInterval(() => {
    void request('status')
      .then((result) => {
        if (running.value && result.stage !== 'idle') stage.value = result.stage;
      })
      .catch(() => undefined);
  }, 500);
  try {
    const result = await request(action);
    stage.value = result.stage;
    if (result.path && !disposed && !props.disabled && props.configuredPath === pathAtStart)
      emit('choose', result.path);
  } catch {
    stage.value = 'failed';
  } finally {
    clearInterval(timer);
    running.value = false;
    await refresh();
  }
}
</script>
<template>
  <details v-if="supported" class="px-3 text-xs" @toggle="expanded">
    <summary>
      MemoFlow ·
      {{ driver === 'opencode' ? 'OpenCode (Windows x64' : 'Codex CLI (Windows / Linux x64' }} ·
      {{ label('local') }})
    </summary>
    <p class="mt-2 text-muted-foreground">
      {{ label(driver === 'opencode' ? 'openCodeSource' : 'source') }}
    </p>
    <p v-if="recommendedUpdate && configuredRelease" class="mt-2" role="status">
      {{
        t('setting.agentInstances.managedProviderCli.selectedUpdate', {
          current: configuredRelease.version,
          recommended: recommendedUpdate.version,
        })
      }}
    </p>
    <div class="mt-2 flex flex-wrap items-center gap-2">
      <Button
        v-for="v in releases"
        :key="v.version"
        type="button"
        size="sm"
        :variant="version === v.version ? 'default' : 'outline'"
        :aria-pressed="version === v.version"
        :disabled="running || disabled"
        @click="version = v.version"
        >{{ v.version }} · {{ label(v.state)
        }}{{ v.recommended ? ' · ' + label('recommended') : '' }}</Button
      >
      <Button
        v-for="action in actions"
        :key="action"
        type="button"
        size="sm"
        variant="outline"
        :disabled="loading || (disabled && !running)"
        @click="run(action)"
        >{{ label(action) }}</Button
      >
      <Button
        v-if="!running"
        type="button"
        size="sm"
        variant="outline"
        :disabled="loading"
        @click="
          stage = '';
          refresh();
        "
        >{{ label('refresh') }}</Button
      >
      <span v-if="maintenanceStatus" role="status">{{ maintenanceStatus }}</span>
    </div>
    <p v-if="selected" class="mt-2 break-all text-muted-foreground">{{ selected.source }}</p>
  </details>
</template>
