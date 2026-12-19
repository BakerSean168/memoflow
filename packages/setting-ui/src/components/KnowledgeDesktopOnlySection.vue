<script setup lang="ts">
/**
 * Knowledge settings on surfaces without a local Vault (Web).
 *
 * The section is the Desktop-only Vault binding and folder include list. Web has
 * no local Vault, so it shows where those settings live instead of rendering
 * controls whose writes can only fail.
 */
import { useI18n } from 'vue-i18n';
import { useSettingUiHost } from '../setting-ui-host';
const settingHost = useSettingUiHost();

const { t } = useI18n();
const { SettingsSection } = settingHost.components;
</script>

<template>
  <SettingsSection
    :title="t('repository.hub.title')"
    :description="t('setting.knowledgeRepository.desktopOnlyDescription')"
    test-id="knowledge-desktop-only"
  >
    <div class="rounded-lg border border-[hsl(var(--border-subtle)/0.72)] bg-muted/30 px-4 py-3">
      <p class="text-sm font-medium text-foreground">
        {{ t('setting.knowledgeRepository.desktopOnlyTitle') }}
      </p>
      <p class="mt-1 text-xs leading-5 text-muted-foreground">
        {{ t('setting.knowledgeRepository.desktopOnlyGuidance') }}
      </p>
    </div>
  </SettingsSection>
</template>
