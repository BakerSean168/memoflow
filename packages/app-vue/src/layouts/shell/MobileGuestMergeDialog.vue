<script setup lang="ts">
/**
 * MobileGuestMergeDialog (#1689 / #1690 E2-b).
 *
 * Reuses the exact `Dialog` + `ProductDialogShell` visual hierarchy of
 * `ProfileImportDialog.vue` — never uses system `confirm` or native Alert.
 *
 * - Close / Escape / Android back / backdrop equals "稍后处理" (`defer()`).
 * - Disabled while actively merging (`running`).
 * - Shows target account short label, mergeable total and accurate per-category
 *   counts only when available.
 * - Explicitly separates `waiting_sync` vs `synced` vs `partial` and lists
 *   unsupported / pending items so partial merges never look fully successful.
 */
import { computed, inject, onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button, Dialog } from '@memoflow/ui-vue-shadcn';
import {
  MOBILE_GUEST_MERGE_PORT_KEY,
  createIdleMobileGuestMergeSnapshot,
  type MobileGuestMergeSnapshot,
} from '../../di/mobile-guest-merge';
import ProductDialogShell from '../../shared/components/ProductDialogShell.vue';

const { t } = useI18n();
const port = inject(MOBILE_GUEST_MERGE_PORT_KEY, null);
const snapshot = ref<MobileGuestMergeSnapshot>(
  port ? port.getSnapshot() : createIdleMobileGuestMergeSnapshot(),
);

const unsubscribe = port?.subscribe((next) => {
  snapshot.value = next;
});
onBeforeUnmount(() => {
  unsubscribe?.();
});

const isBusy = computed(() => snapshot.value.phase === 'running');
const categoryEntries = computed(() => {
  const categories = snapshot.value.summary?.categories;
  if (!categories) return [];
  return Object.entries(categories)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] > 0)
    .map(([key, count]) => ({
      key,
      label: t(`shell.mobile.guestMerge.categories.${key}`, key),
      count,
    }));
});

const descriptionText = computed(() => {
  const target = snapshot.value.targetAccountLabel.trim();
  if (target) {
    return t('shell.mobile.guestMerge.description', { target });
  }
  return t('shell.mobile.guestMerge.descriptionNoTarget');
});

const showMergeActions = computed(() => snapshot.value.phase === 'prompt');
const showRetryActions = computed(
  () => snapshot.value.phase === 'failed' || snapshot.value.phase === 'unreadable',
);
const showCounts = computed(
  () =>
    snapshot.value.phase === 'waiting_sync' ||
    snapshot.value.phase === 'synced' ||
    snapshot.value.phase === 'partial',
);

function handleCloseRequest(): void {
  if (!port || isBusy.value) return;
  if (snapshot.value.phase === 'prompt' || snapshot.value.phase === 'unreadable') {
    port.defer();
    return;
  }
  port.dismiss();
}

function handleOpenChange(open: boolean): void {
  if (!open) handleCloseRequest();
}

function handleMerge(): void {
  if (!port || isBusy.value) return;
  void port.merge();
}

function handleRetry(): void {
  if (!port || isBusy.value) return;
  void port.retry();
}

function handleDecline(): void {
  if (!port || isBusy.value) return;
  port.decline();
}

function handleDefer(): void {
  if (!port || isBusy.value) return;
  port.defer();
}
</script>

<template>
  <Dialog v-if="port" :open="snapshot.visible" @update:open="handleOpenChange">
    <ProductDialogShell
      :open="snapshot.visible"
      :close-disabled="isBusy"
      test-id="mobile-guest-merge-dialog"
      size="md"
      body-class="space-y-4"
      @request-close="handleCloseRequest"
    >
      <template #title>{{ t('shell.mobile.guestMerge.title') }}</template>
      <template #description>{{ descriptionText }}</template>

      <p
        v-if="snapshot.phase === 'unreadable'"
        role="alert"
        class="text-sm text-destructive"
        data-testid="mobile-guest-merge-error"
      >
        {{ t('shell.mobile.guestMerge.status.unreadable') }}
      </p>
      <p
        v-else-if="snapshot.phase === 'account_switched'"
        role="alert"
        class="text-sm text-destructive"
        data-testid="mobile-guest-merge-error"
      >
        {{ t('shell.mobile.guestMerge.status.accountSwitched') }}
      </p>
      <p
        v-else-if="snapshot.phase === 'failed'"
        role="alert"
        class="text-sm text-destructive"
        data-testid="mobile-guest-merge-error"
      >
        {{ t('shell.mobile.guestMerge.status.failed') }}
      </p>

      <div
        v-if="snapshot.targetAccountLabel"
        class="flex items-center justify-between rounded-lg border px-3 py-2 text-sm"
        data-testid="mobile-guest-merge-target"
      >
        <span class="text-muted-foreground">{{ t('shell.mobile.guestMerge.targetAccount') }}</span>
        <span class="font-medium">{{ snapshot.targetAccountLabel }}</span>
      </div>

      <template v-if="snapshot.phase === 'prompt' && snapshot.summary">
        <p class="text-sm font-medium" data-testid="mobile-guest-merge-total">
          {{ t('shell.mobile.guestMerge.mergeableCount', { count: snapshot.summary.totalCount }) }}
        </p>
        <ul
          v-if="categoryEntries.length > 0"
          class="space-y-1 text-sm"
          data-testid="mobile-guest-merge-categories"
        >
          <li
            v-for="item in categoryEntries"
            :key="item.key"
            class="flex items-center justify-between"
          >
            <span class="text-muted-foreground">{{ item.label }}</span>
            <span class="font-medium">{{ item.count }}</span>
          </li>
        </ul>
        <p class="text-xs text-muted-foreground">
          {{ t('shell.mobile.guestMerge.sourceKeptNote') }}
        </p>
      </template>

      <div
        v-if="snapshot.phase === 'running'"
        class="space-y-1 text-sm"
        role="status"
        data-testid="mobile-guest-merge-running"
      >
        <p class="font-medium">{{ t('shell.mobile.guestMerge.status.running') }}</p>
        <p v-if="snapshot.progress" class="text-xs text-muted-foreground">
          {{
            t('shell.mobile.guestMerge.status.progress', {
              current: snapshot.progress.current,
              total: snapshot.progress.total,
            })
          }}
        </p>
      </div>

      <div v-if="showCounts" class="space-y-1 text-sm" role="status">
        <p
          v-if="snapshot.phase === 'waiting_sync'"
          class="font-medium"
          data-testid="mobile-guest-merge-status"
        >
          {{ t('shell.mobile.guestMerge.status.waitingSync') }}
        </p>
        <p
          v-else-if="snapshot.phase === 'synced'"
          class="font-medium"
          data-testid="mobile-guest-merge-status"
        >
          {{ t('shell.mobile.guestMerge.status.synced') }}
        </p>
        <p v-else class="font-medium" data-testid="mobile-guest-merge-status">
          {{
            t('shell.mobile.guestMerge.status.partial', {
              copied: snapshot.copiedCount,
              pending: snapshot.pendingCount,
            })
          }}
        </p>
        <p class="text-xs text-muted-foreground">
          {{
            t('shell.mobile.guestMerge.status.counts', {
              copied: snapshot.copiedCount,
              skipped: snapshot.skippedCount,
            })
          }}
        </p>
        <p
          v-if="
            snapshot.phase === 'waiting_sync' &&
            typeof snapshot.pendingUploadCount === 'number' &&
            snapshot.pendingUploadCount > 0
          "
          class="text-xs text-muted-foreground"
        >
          {{
            t('shell.mobile.guestMerge.status.pendingUpload', {
              count: snapshot.pendingUploadCount,
            })
          }}
        </p>
      </div>

      <p
        v-if="snapshot.phase === 'empty'"
        class="text-sm text-muted-foreground"
        data-testid="mobile-guest-merge-empty"
      >
        {{ t('shell.mobile.guestMerge.status.empty') }}
      </p>

      <div
        v-if="snapshot.pendingItems.length > 0"
        class="space-y-2 rounded-lg border p-3 text-sm"
        data-testid="mobile-guest-merge-pending"
      >
        <p class="font-medium">{{ t('shell.mobile.guestMerge.pendingTitle') }}</p>
        <ul class="space-y-1">
          <li
            v-for="(item, index) in snapshot.pendingItems"
            :key="`${item.table}-${item.reason}-${index}`"
            class="flex items-center justify-between gap-2 text-xs"
          >
            <span>
              {{ t(`shell.mobile.guestMerge.categories.${item.category}`, item.category) }} ·
              {{ t(`shell.mobile.guestMerge.reasons.${item.reason}`) }}
            </span>
            <span class="shrink-0 font-medium">
              {{ t('shell.mobile.guestMerge.pendingCount', { count: item.count }) }}
            </span>
          </li>
        </ul>
      </div>

      <template #footer>
        <template v-if="showMergeActions">
          <Button
            variant="ghost"
            :disabled="isBusy"
            data-testid="mobile-guest-merge-defer"
            @click="handleDefer"
          >
            {{ t('shell.mobile.guestMerge.actions.defer') }}
          </Button>
          <Button
            variant="outline"
            :disabled="isBusy"
            data-testid="mobile-guest-merge-decline"
            @click="handleDecline"
          >
            {{ t('shell.mobile.guestMerge.actions.decline') }}
          </Button>
          <Button :disabled="isBusy" data-testid="mobile-guest-merge-confirm" @click="handleMerge">
            {{ t('shell.mobile.guestMerge.actions.merge') }}
          </Button>
        </template>
        <template v-else-if="showRetryActions">
          <Button
            variant="ghost"
            :disabled="isBusy"
            data-testid="mobile-guest-merge-defer"
            @click="handleDefer"
          >
            {{ t('shell.mobile.guestMerge.actions.defer') }}
          </Button>
          <Button :disabled="isBusy" data-testid="mobile-guest-merge-retry" @click="handleRetry">
            {{ t('shell.mobile.guestMerge.actions.retry') }}
          </Button>
        </template>
        <template v-else>
          <Button
            :disabled="isBusy"
            data-testid="mobile-guest-merge-close"
            @click="handleCloseRequest"
          >
            {{ t('shell.mobile.guestMerge.actions.close') }}
          </Button>
        </template>
      </template>
    </ProductDialogShell>
  </Dialog>
</template>
