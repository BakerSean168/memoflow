<template>
  <GoalDetailView>
    <template #plugin-cards>
      <GoalDetailPluginCards />
    </template>
  </GoalDetailView>
</template>

<script setup lang="ts">
import { GoalDetailView } from '@memoflow/goal-ui';
import GoalDetailPluginCards from '../plugins/GoalDetailPluginCards.vue';
</script>
