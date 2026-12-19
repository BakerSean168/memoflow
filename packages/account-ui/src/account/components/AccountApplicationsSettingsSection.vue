<script setup lang="ts">
/**
 * Account connected applications settings section (`account-applications`).
 *
 * The standalone OAuth connections page owned by the account domain (#1677).
 */
import AccountSettingsSection from './AccountSettingsSection.vue';
</script>

<template>
  <AccountSettingsSection :page="'applications'" :standalone="true" />
</template>
