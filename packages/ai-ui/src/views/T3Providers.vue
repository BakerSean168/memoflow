<script setup lang="ts">
import { inject } from 'vue';
import { T3_CLIENT_KEY } from '../ai-ui-host';
import T3ProviderSettings from '../components/T3ProviderSettings.vue';
const client = inject(T3_CLIENT_KEY);
</script>
<template>
  <T3ProviderSettings v-if="client" :key="client.profileId" />
  <p v-else role="status">解锁账户后可管理模型提供商。</p>
</template>
