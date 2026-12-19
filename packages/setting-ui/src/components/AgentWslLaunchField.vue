<script setup lang="ts">
import { useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { Input } from '@memoflow/ui-vue-shadcn';
import { useSettingUiHost } from '../setting-ui-host';
const settingHost = useSettingUiHost();

defineProps<{ busy: boolean; distributions?: readonly string[] }>();
const distribution = defineModel<string>();
const { t } = useI18n();
const { SettingsPropertyRow } = settingHost.components;
const uid = 'agent-wsl-' + useId();

function changeMode(event: Event) {
  distribution.value = (event.target as HTMLSelectElement).value === 'wsl' ? '' : undefined;
}
</script>

<template>
  <SettingsPropertyRow :label="t('setting.agentInstances.launchEnvironment')" :html-for="uid">
    <select
      :id="uid"
      :value="distribution === undefined ? 'native' : 'wsl'"
      :disabled="busy"
      data-testid="ai-agent-launch-environment"
      class="h-8 rounded-lg border border-input bg-background px-2 text-sm"
      @change="changeMode"
    >
      <option value="native">{{ t('setting.agentInstances.launchWindows') }}</option>
      <option value="wsl">{{ t('setting.agentInstances.launchWsl') }}</option>
    </select>
  </SettingsPropertyRow>
  <SettingsPropertyRow
    v-if="distribution !== undefined"
    :label="t('setting.agentInstances.wslDistribution')"
    :description="t('setting.agentInstances.wslHint')"
    :html-for="uid + '-distribution'"
  >
    <select
      v-if="distributions && distributions.length > 0"
      :id="uid + '-distribution'"
      v-model="distribution"
      data-testid="ai-agent-wsl-distribution"
      :disabled="busy"
      class="h-8 w-full rounded-lg border border-input bg-background px-2 text-sm"
    >
      <option v-for="item in distributions" :key="item" :value="item">
        {{ item }}
      </option>
    </select>
    <Input
      v-else
      :id="uid + '-distribution'"
      v-model="distribution"
      data-testid="ai-agent-wsl-distribution"
      :disabled="busy"
      :maxlength="80"
      placeholder="Ubuntu"
    />
  </SettingsPropertyRow>
</template>
