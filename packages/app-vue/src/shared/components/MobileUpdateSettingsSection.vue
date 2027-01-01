<script setup lang="ts">
/**
 * MobileUpdateSettingsSection (#2004) — 手机端设置里的「检查更新」入口。
 *
 * 与桌面端「关于与更新」设置分区对齐：展示当前版本号与更新通道，提供手动
 * 「检查更新」按钮，明确呈现检查中 / 已是最新 / 发现新版 / 下载中 / 校验失败 /
 * 待安装 / 需要授权 / 安装调起失败 / 无网络等每一态，不出现空白或常驻错误条。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  LoaderCircle,
  RefreshCw,
  RotateCw,
  Smartphone,
} from '@lucide/vue';
import { Badge, Button, Progress } from '@memoflow/ui-vue-shadcn';
import { formatLocaleMediumDateTime } from '@memoflow/time';
import { MOBILE_UPDATE_PORT_KEY, type MobileUpdateSnapshotView } from '../../di/mobile-update';
import { useStrictInject } from '../utils/useStrictInject';
import { presentMobileUpdateSettings } from './mobile-update-settings.presentation';

const { t, locale } = useI18n();
const updatePort = useStrictInject(MOBILE_UPDATE_PORT_KEY, 'MobileUpdatePort');

const snapshot = ref<MobileUpdateSnapshotView | null>(null);
const actionPending = ref(false);
let unsubscribe: (() => void) | null = null;

const presentation = computed(() => presentMobileUpdateSettings(snapshot.value));

const currentVersion = computed(() => {
  const value = snapshot.value?.currentVersion;
  return value && value.length > 0 ? value : '—';
});

const channelLabel = computed(() => {
  const channel = snapshot.value?.channel;
  if (!channel) return '—';
  return t(`setting.updates.channel.${channel}`);
});

const statusIcon = computed(() => {
  switch (presentation.value.kind) {
    case 'up-to-date':
    case 'install-ready':
      return CheckCircle2;
    case 'downloading':
    case 'available':
      return Download;
    case 'checking':
    case 'downloaded':
    case 'installing':
      return LoaderCircle;
    case 'permission-required':
      return Smartphone;
    case 'failed':
      return AlertTriangle;
    default:
      return RefreshCw;
  }
});

const statusIconClass = computed(() =>
  presentation.value.kind === 'failed'
    ? 'text-destructive'
    : presentation.value.kind === 'up-to-date' || presentation.value.kind === 'install-ready'
      ? 'text-primary'
      : 'text-muted-foreground',
);

const isAnimatedIcon = computed(() =>
  ['checking', 'installing', 'downloaded'].includes(presentation.value.kind),
);

const progressDetail = computed(() => {
  const current = presentation.value;
  if (current.kind !== 'downloading') return null;
  return t('setting.updates.downloadProgress', {
    transferred: formatBytes(current.bytesDownloaded),
    total: formatBytes(current.totalBytes),
    speed: `${current.progressPercent ?? 0}%`,
  });
});

const failureCodeLabel = computed(() => {
  const current = presentation.value;
  if (current.kind !== 'failed' || !current.failureCodeKey) return null;
  return t(current.failureCodeKey);
});

const checkedAtLabel = computed(() => {
  const state = snapshot.value;
  if (!state || state.type !== 'up-to-date') return null;
  try {
    return formatLocaleMediumDateTime(new Date(state.checkedAt), locale.value);
  } catch {
    return state.checkedAt;
  }
});

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'] as const;
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${new Intl.NumberFormat(locale.value, { maximumFractionDigits: 1 }).format(value)} ${units[exponent]}`;
}

async function checkForUpdates(): Promise<void> {
  if (actionPending.value) return;
  actionPending.value = true;
  try {
    snapshot.value = await updatePort.check();
  } finally {
    actionPending.value = false;
  }
}

async function handlePrimaryAction(): Promise<void> {
  if (actionPending.value) return;
  const action = presentation.value.action;
  if (action === 'none') return;
  actionPending.value = true;
  try {
    switch (action) {
      case 'check':
      case 'retry':
        // 'retry' is resolved to a concrete action by the presentation, so a
        // bare retry here means the check failed and should be re-run.
        snapshot.value = await updatePort.check();
        break;
      case 'download':
        snapshot.value = await updatePort.download();
        break;
      case 'install':
        // Retrying a failed install must go through install (verify + installer),
        // not re-download the already-verified artifact.
        snapshot.value = await updatePort.install();
        break;
      case 'cancel':
        snapshot.value = await updatePort.cancelDownload();
        break;
      default:
        break;
    }
  } finally {
    actionPending.value = false;
  }
}

async function handleInstallNow(): Promise<void> {
  if (actionPending.value) return;
  actionPending.value = true;
  try {
    snapshot.value = await updatePort.install();
  } finally {
    actionPending.value = false;
  }
}

async function handleOpenPermissionSettings(): Promise<void> {
  await updatePort.openInstallPermissionSettings();
}

onMounted(() => {
  snapshot.value = updatePort.getSnapshot();
  unsubscribe = updatePort.subscribe((next) => {
    snapshot.value = next;
  });
  // Entering the settings page is not a user check action: do not auto-check
  // here. The initial snapshot is whatever the shell already has.
});

onBeforeUnmount(() => {
  unsubscribe?.();
  unsubscribe = null;
});
</script>

<template>
  <section class="space-y-6" data-testid="mobile-update-settings-section">
    <header class="space-y-1">
      <h2 class="text-xl font-semibold tracking-tight">{{ t('setting.updates.title') }}</h2>
    </header>

    <section class="space-y-6 border-b border-border pb-8">
      <dl class="grid grid-cols-2 gap-3 text-sm">
        <div class="space-y-1 py-2">
          <dt class="text-xs text-muted-foreground">{{ t('setting.updates.currentVersion') }}</dt>
          <dd class="mt-1 font-medium" data-testid="mobile-update-current-version">
            {{ currentVersion }}
          </dd>
        </div>
        <div class="space-y-1 py-2">
          <dt class="text-xs text-muted-foreground">{{ t('setting.updates.releaseChannel') }}</dt>
          <dd class="mt-1 font-medium" data-testid="mobile-update-channel">{{ channelLabel }}</dd>
        </div>
      </dl>

      <div
        class="border-t border-border pt-6"
        data-testid="mobile-update-status"
        :data-state="presentation.kind"
      >
        <div class="flex items-start gap-3">
          <component
            :is="statusIcon"
            class="mt-0.5 h-5 w-5 shrink-0"
            :class="[statusIconClass, { 'animate-spin': isAnimatedIcon }]"
          />
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="text-sm font-medium">{{ t(presentation.titleKey) }}</h3>
              <Badge
                v-if="presentation.release"
                variant="secondary"
                data-testid="mobile-update-available-version"
              >
                v{{ presentation.release.version }}
              </Badge>
            </div>

            <p class="mt-1 text-sm text-muted-foreground" data-testid="mobile-update-description">
              {{ t(presentation.descriptionKey) }}
            </p>

            <template v-if="presentation.kind === 'downloading'">
              <Progress
                class="mt-4 h-1.5"
                :model-value="presentation.progressPercent ?? 0"
                data-testid="mobile-update-progress"
              />
              <div
                class="mt-2 flex items-center justify-between gap-3 text-xs text-muted-foreground"
              >
                <span>{{ progressDetail }}</span>
                <span>{{ presentation.progressPercent ?? 0 }}%</span>
              </div>
            </template>

            <p
              v-if="presentation.kind === 'failed' && failureCodeLabel"
              class="mt-3 text-xs text-muted-foreground"
              data-testid="mobile-update-failure-code"
            >
              {{ failureCodeLabel }}
            </p>

            <p
              v-if="presentation.kind === 'failed'"
              class="mt-2 text-sm text-destructive"
              data-testid="mobile-update-failure"
            >
              {{
                t('setting.updates.mobile.checkResult.failed', {
                  reason: failureCodeLabel ?? '',
                })
              }}
            </p>

            <p v-if="checkedAtLabel" class="mt-2 text-xs text-muted-foreground">
              {{ t('setting.updates.lastChecked', { time: checkedAtLabel }) }}
            </p>

            <div
              v-if="
                presentation.kind === 'install-ready' || presentation.kind === 'permission-required'
              "
              class="mt-4 flex flex-wrap items-center gap-2"
            >
              <Button
                v-if="presentation.kind === 'install-ready'"
                type="button"
                size="sm"
                :disabled="actionPending"
                data-testid="mobile-update-install-now"
                @click="handleInstallNow"
              >
                <RotateCw v-if="actionPending" class="mr-2 h-4 w-4 animate-spin" />
                <Download v-else class="mr-2 h-4 w-4" />
                {{ t('setting.updates.mobile.installNow') }}
              </Button>
              <Button
                v-else
                type="button"
                size="sm"
                :disabled="actionPending"
                data-testid="mobile-update-open-permission-settings"
                @click="handleOpenPermissionSettings"
              >
                {{ t('setting.updates.mobile.openInstallSettings') }}
              </Button>
            </div>

            <div
              v-else-if="presentation.action !== 'none'"
              class="mt-4 flex flex-wrap items-center gap-2"
            >
              <Button
                type="button"
                size="sm"
                :disabled="actionPending"
                data-testid="mobile-update-primary-action"
                @click="handlePrimaryAction"
              >
                <LoaderCircle v-if="actionPending" class="mr-2 h-4 w-4 animate-spin" />
                <RefreshCw v-else-if="presentation.action === 'check'" class="mr-2 h-4 w-4" />
                <Download v-else-if="presentation.action === 'download'" class="mr-2 h-4 w-4" />
                <RotateCw
                  v-else-if="presentation.action === 'install' || presentation.action === 'retry'"
                  class="mr-2 h-4 w-4"
                />
                {{ presentation.actionKey ? t(presentation.actionKey) : '' }}
              </Button>
              <Button
                v-if="presentation.kind === 'downloading'"
                type="button"
                size="sm"
                variant="outline"
                :disabled="actionPending"
                data-testid="mobile-update-cancel-download"
                @click="handlePrimaryAction"
              >
                {{ t('setting.updates.mobile.cancelDownload') }}
              </Button>
            </div>
          </div>
        </div>
      </div>

      <div
        v-if="presentation.release?.releaseNotes?.trim()"
        class="min-w-0 border-t border-border pt-6"
      >
        <h3 class="text-sm font-medium">{{ t('setting.updates.releaseNotes') }}</h3>
        <p class="mt-2 whitespace-pre-line text-sm leading-relaxed text-muted-foreground">
          {{ presentation.release.releaseNotesSummary }}
        </p>
      </div>
    </section>
  </section>
</template>
