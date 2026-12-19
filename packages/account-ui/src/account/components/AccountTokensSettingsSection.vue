<script setup lang="ts">
/**
 * Account personal access tokens settings section (`account-tokens`).
 *
 * The standalone PAT connections page owned by the account domain (#1677).
 */
import AccountSettingsSection from './AccountSettingsSection.vue';
</script>

<template>
  <AccountSettingsSection :page="'tokens'" :standalone="true" />
</template>
