<script setup lang="ts">
/**
 * Account overview settings section (`account`).
 *
 * Owns the subpage wiring the Settings hub used to special-case: the account
 * body reports its page changes, and this section turns them into Settings
 * Section navigation requests (#1677 Account domain migration).
 */
import { inject, ref } from 'vue';
import { SETTINGS_SECTION_NAVIGATION_KEY } from '@memoflow/ui-host-contracts';
import AccountSettingsSection from './AccountSettingsSection.vue';

const navigation = inject(SETTINGS_SECTION_NAVIGATION_KEY, null);
const page = ref<'overview'>('overview');

function onPage(next: 'overview' | 'devices' | 'applications' | 'tokens'): void {
  if (next === 'devices') navigation?.navigate('account-devices');
  else if (next === 'applications') navigation?.navigate('account-applications');
  else if (next === 'tokens') navigation?.navigate('account-tokens');
}
</script>

<template>
  <AccountSettingsSection :page="page" @update:page="onPage" />
</template>
