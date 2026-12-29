<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { RadioGroup, RadioGroupItem } from '@memoflow/ui-vue-shadcn';
import type { DesktopPerformanceSnapshot, MemoryPolicy } from '@memoflow/desktop-contracts';
import { DESKTOP_PERFORMANCE_SERVICE_KEY } from '../../di/keys';
import { useStrictInject } from '../utils/useStrictInject';
import {
  SettingsPropertyRow,
  SettingsSection,
  SettingsStatusBlock,
} from '../../components/shared/settings';

const { t } = useI18n();
const service = useStrictInject(DESKTOP_PERFORMANCE_SERVICE_KEY, 'DesktopPerformanceService');
const snapshot = ref<DesktopPerformanceSnapshot | null>(null);
const pending = ref(false);
const loadError = ref(false);
const writeError = ref(false);
let unsubscribe: (() => void) | undefined;

const policies: readonly MemoryPolicy[] = ['performance', 'balanced', 'memory-saver'];

function formatDuration(ms: number): string {
  if (ms <= 0) return t('setting.memoryPolicy.duration.off');
  if (ms % 60_000 === 0 && ms > 60_000) {
    return t('setting.memoryPolicy.duration.minutes', { n: ms / 60_000 });
  }
  if (ms % 1000 === 0) return t('setting.memoryPolicy.duration.seconds', { n: ms / 1000 });
  return t('setting.memoryPolicy.duration.ms', { ms });
}

const timingRows = computed(() => {
  const timings = snapshot.value?.timings;
  if (!timings) return [];
  return [
    {
      key: 'settings',
      value: formatDuration(timings.reclaimSettingsMs),
      testId: 'performance-timing-settings',
    },
    {
      key: 'chat',
      value: formatDuration(timings.reclaimChatMs),
      testId: 'performance-timing-chat',
    },
    {
      key: 'tray',
      value: formatDuration(timings.traySleepMs),
      testId: 'performance-timing-tray',
    },
  ] as const;
});

async function load(): Promise<void> {
  try {
    const result = await service.get();
    if (result.ok) {
      snapshot.value = result.data;
      loadError.value = false;
    } else {
      snapshot.value = null;
      loadError.value = true;
    }
  } catch {
    snapshot.value = null;
    loadError.value = true;
  }
}

async function update(value: unknown): Promise<void> {
  if (pending.value || !snapshot.value) return;
  if (value !== 'performance' && value !== 'balanced' && value !== 'memory-saver') return;
  if (value === snapshot.value.memoryPolicy) return;
  pending.value = true;
  writeError.value = false;
  try {
    const result = await service.update({ memoryPolicy: value });
    if (result.ok) {
      snapshot.value = result.data.snapshot;
      writeError.value = !result.data.success;
    } else {
      writeError.value = true;
      await load();
    }
  } catch {
    writeError.value = true;
    await load();
  } finally {
    pending.value = false;
  }
}

onMounted(() => {
  unsubscribe = service.subscribe((next) => {
    snapshot.value = next;
    loadError.value = false;
  });
  void load();
});

onBeforeUnmount(() => unsubscribe?.());
</script>

<template>
  <SettingsSection
    :title="t('setting.memoryPolicy.title')"
    :description="t('setting.memoryPolicy.description')"
    test-id="desktop-performance-settings-section"
  >
    <SettingsStatusBlock
      v-if="loadError"
      kind="error"
      :title="t('setting.memoryPolicy.loadFailure')"
      test-id="performance-load-error"
    />
    <SettingsStatusBlock
      v-else-if="writeError"
      kind="error"
      :title="t('setting.memoryPolicy.failureTitle')"
      :description="t('setting.memoryPolicy.failureDescription')"
      test-id="performance-error"
    />
    <div class="divide-y divide-[hsl(var(--border-subtle)/0.62)]">
      <SettingsPropertyRow
        :label="t('setting.memoryPolicy.policyLabel')"
        :description="t('setting.memoryPolicy.deviceLevel')"
        layout="stacked"
        test-id="performance-policy-row"
      >
        <RadioGroup
          :model-value="snapshot?.memoryPolicy"
          :disabled="pending || !snapshot"
          class="gap-3"
          data-testid="performance-policy-group"
          @update:model-value="update"
        >
          <label
            v-for="policy in policies"
            :key="policy"
            class="flex items-start gap-2 text-sm"
            :class="pending || !snapshot ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'"
          >
            <RadioGroupItem
              :id="`memory-policy-${policy}`"
              :value="policy"
              :data-testid="`memory-policy-${policy}`"
              :disabled="pending || !snapshot"
              class="mt-0.5"
            />
            <span class="min-w-0 space-y-0.5">
              <span class="block font-medium text-foreground">
                {{ t(`setting.memoryPolicy.policies.${policy}.label`) }}
              </span>
              <span class="block text-xs leading-5 text-muted-foreground">
                {{ t(`setting.memoryPolicy.policies.${policy}.description`) }}
              </span>
            </span>
          </label>
        </RadioGroup>
      </SettingsPropertyRow>
      <SettingsPropertyRow
        v-for="row in timingRows"
        :key="row.key"
        :label="t(`setting.memoryPolicy.timings.${row.key}`)"
        :test-id="row.testId"
      >
        <span class="text-sm tabular-nums text-foreground sm:justify-self-end">{{
          row.value
        }}</span>
      </SettingsPropertyRow>
    </div>
    <div class="mt-6 space-y-1.5 text-xs leading-5 text-muted-foreground">
      <p data-testid="performance-restore-note">{{ t('setting.memoryPolicy.restoreDelay') }}</p>
      <p data-testid="performance-conditions">{{ t('setting.memoryPolicy.conditions') }}</p>
    </div>
  </SettingsSection>
</template>
