<script setup lang="ts">
import { VaultWorkspaceChanges } from '@memoflow/repository-ui';
import { CapsulePreviewShell } from '../../../shared/components';
defineEmits<{ select: [id: string] }>();
</script>
<template>
  <CapsulePreviewShell
    max-height="calc(560px - 32px)"
    data-testid="note-capsule-preview"
    data-capsule-workspace="note"
  >
    <VaultWorkspaceChanges class="flex-1" />
  </CapsulePreviewShell>
</template>
