<script setup lang="ts">
/**
 * Settings → Plugins (desktop only).
 *
 * The host-owned plugin management page lives at the top-level `/plugins`
 * scene; installing, enabling, disabling and editing grants all stay there.
 * This section is only the entry point: it never embeds the management list or
 * duplicates grant editing. The shell decides how the scene is opened, so the
 * section just emits `open-management`.
 */
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn';
import { settingUiHost } from '../setting-ui-host';

const { t } = useI18n();
const { SettingsSection } = settingUiHost.components;
const emit = defineEmits<{ openManagement: [] }>();
</script>

<template>
  <SettingsSection
    :title="t('setting.plugins.title')"
    :description="t('setting.plugins.description')"
    test-id="plugin-settings-section"
  >
    <template #actions>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="plugin-settings-open"
        @click="emit('openManagement')"
      >
        {{ t('setting.plugins.open') }}
      </Button>
    </template>
  </SettingsSection>
</template>
