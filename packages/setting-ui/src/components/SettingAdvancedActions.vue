<template>
  <SettingsSection :title="t('setting.advanced.title')" test-id="data-transfer-actions">
    <SettingsPropertyRow
      :label="t('setting.advanced.preferencesTitle')"
      :description="t('setting.advanced.preferenceDataDescription')"
      layout="inline"
    >
      <div class="flex flex-wrap justify-end gap-2">
        <Button variant="outline" @click="emit('exportJSON')">
          <Download class="mr-2 h-4 w-4" />
          {{ t('setting.advanced.exportSettings') }}
        </Button>
        <Button variant="outline" @click="emit('import')">
          <Upload class="mr-2 h-4 w-4" />
          {{ t('setting.advanced.importSettings') }}
        </Button>
      </div>
    </SettingsPropertyRow>

    <SettingsPropertyRow
      v-if="dataPortabilityAvailable"
      :label="t('setting.advanced.backupTitle')"
      :description="t('setting.advanced.portableDataDescription')"
      layout="inline"
      test-id="portable-data-scope"
    >
      <div class="flex flex-wrap justify-end gap-2">
        <Button variant="outline" :disabled="exportingData" @click="emit('exportAllData')">
          <Download class="mr-2 h-4 w-4" />
          {{
            exportingData
              ? t('setting.advanced.exportingPortableData')
              : t('setting.advanced.exportPortableData')
          }}
        </Button>
        <Button variant="outline" :disabled="importingData" @click="emit('importAllData')">
          <Upload class="mr-2 h-4 w-4" />
          {{
            importingData
              ? t('setting.advanced.importingPortableData')
              : t('setting.advanced.importPortableData')
          }}
        </Button>
      </div>
    </SettingsPropertyRow>

    <SettingsPropertyRow
      v-if="serverDataDisclosureAvailable"
      :label="t('setting.advanced.disclosureTitle')"
      :description="t('setting.advanced.serverDataDisclosureDescription')"
      layout="inline"
      test-id="server-data-scope"
    >
      <Button
        variant="outline"
        :disabled="exportingServerDataDisclosure"
        @click="emit('exportServerDataDisclosure')"
      >
        <Download class="mr-2 h-4 w-4" />
        {{
          exportingServerDataDisclosure
            ? t('setting.advanced.exportingServerDataDisclosure')
            : t('setting.advanced.exportServerDataDisclosure')
        }}
      </Button>
    </SettingsPropertyRow>
  </SettingsSection>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import { Download, Upload } from '@lucide/vue';
import { useSettingUiHost } from '../setting-ui-host';
const settingHost = useSettingUiHost();

const { SettingsPropertyRow, SettingsSection } = settingHost.components;

const { t } = useI18n();

defineProps<{
  exportingData?: boolean;
  importingData?: boolean;
  dataPortabilityAvailable?: boolean;
  serverDataDisclosureAvailable?: boolean;
  exportingServerDataDisclosure?: boolean;
}>();

const emit = defineEmits<{
  exportJSON: [];
  import: [];
  exportAllData: [];
  exportServerDataDisclosure: [];
  importAllData: [];
}>();
</script>
