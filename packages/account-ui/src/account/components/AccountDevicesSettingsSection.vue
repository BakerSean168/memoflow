<script setup lang="ts">
/**
 * Account devices settings section (`account-devices`).
 *
 * Shows the account security body on its devices page and returns to the account
 * overview through the Settings Section navigation seam (#1677 Account domain migration).
 */
import { inject, ref } from 'vue';
import { SETTINGS_SECTION_NAVIGATION_KEY } from '@memoflow/ui-host-contracts';
import AccountSettingsSection from './AccountSettingsSection.vue';

const navigation = inject(SETTINGS_SECTION_NAVIGATION_KEY, null);
const page = ref<'devices'>('devices');

function onPage(next: 'overview' | 'devices' | 'applications' | 'tokens'): void {
  if (next === 'overview') navigation?.navigate('account');
}
</script>

<template>
  <AccountSettingsSection :page="page" @update:page="onPage" />
</template>
