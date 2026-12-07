<script setup lang="ts">
import { computed, inject, onBeforeUnmount, onMounted, ref } from 'vue';
import { AlertTriangle, Download } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import type { DesktopUpdateSnapshotDTO } from '@memoflow/desktop-contracts';
import { DESKTOP_UPDATE_SERVICE_KEY } from '../../di/keys';
import { presentDesktopUpdateShellIndicator } from './desktop-update-shell-indicator.presentation';

const emit = defineEmits<{
  (e: 'open-updates'): void;
}>();

const { t } = useI18n();
const updateService = inject(DESKTOP_UPDATE_SERVICE_KEY, null);
const snapshot = ref<DesktopUpdateSnapshotDTO | null>(null);
let snapshotRevision = 0;
let active = true;
let unsubscribe: (() => void) | null = null;

const presentation = computed(() => presentDesktopUpdateShellIndicator(snapshot.value));

function adoptSnapshot(next: DesktopUpdateSnapshotDTO): void {
  snapshotRevision += 1;
  snapshot.value = next;
}

onMounted(() => {
  if (!updateService) return;

  unsubscribe = updateService.subscribe(adoptSnapshot);

  // A pushed snapshot must win over an older in-flight read.
  const requestRevision = snapshotRevision;
  void updateService.getSnapshot().then((result) => {
    if (!active || !result.ok || snapshotRevision !== requestRevision) return;
    adoptSnapshot(result.data);
  });
});

onBeforeUnmount(() => {
  active = false;
  unsubscribe?.();
  unsubscribe = null;
});
</script>

<template>
  <button
    v-if="updateService"
    type="button"
    class="no-drag relative flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-[hsl(var(--foreground-subtle))] transition-colors hover:bg-[hsl(var(--hover))] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
    :title="
      presentation
        ? t(presentation.labelKey, { version: presentation.version ?? '' })
        : t('shell.update.openSettings')
    "
    :aria-label="t('shell.update.openSettings')"
    data-testid="desktop-update-shell-indicator"
    :data-state="presentation?.kind ?? 'idle'"
    @click="emit('open-updates')"
  >
    <AlertTriangle v-if="presentation?.kind === 'attention'" class="h-4 w-4 text-destructive" />
    <Download v-else class="h-4 w-4" />
    <span
      v-if="presentation"
      class="absolute right-1 top-1 h-1.5 w-1.5 rounded-full"
      :class="presentation.kind === 'ready' ? 'bg-primary' : 'bg-destructive'"
      aria-hidden="true"
    />
    <span v-if="presentation" class="sr-only">{{
      t(presentation.labelKey, { version: presentation.version ?? '' })
    }}</span>
  </button>
</template>
