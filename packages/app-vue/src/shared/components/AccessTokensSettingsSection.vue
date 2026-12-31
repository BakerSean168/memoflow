<script setup lang="ts">
/**
 * 「访问令牌」 — Apps & Permissions group (#1993).
 *
 * Reuses the Account domain's existing OAuth applications page and token page
 * verbatim (`AccountApplicationsSettingsSection`, `AccountTokensSettingsSection`)
 * so creation, expiry and revocation keep their single implementation. The
 * old `/settings?tab=account-tokens` and `?tab=account-applications` deep links
 * land here instead of a duplicate page; the activity log never shows secrets.
 */
import { useI18n } from 'vue-i18n';
import {
  AccountApplicationsSettingsSection,
  AccountTokensSettingsSection,
} from '@memoflow/account-ui';
import { SettingsSection } from '../../components/shared/settings';

const { t } = useI18n();
</script>

<template>
  <div class="space-y-8" data-testid="access-tokens-section">
    <SettingsSection
      :title="t('setting.accessTokens.oauthTitle')"
      :description="t('setting.accessTokens.oauthDescription')"
      test-id="access-tokens-oauth"
    >
      <AccountApplicationsSettingsSection />
    </SettingsSection>
    <SettingsSection
      :title="t('setting.accessTokens.title')"
      :description="t('setting.accessTokens.description')"
      test-id="access-tokens-tokens"
    >
      <AccountTokensSettingsSection />
    </SettingsSection>
  </div>
</template>
