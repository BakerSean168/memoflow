<script setup lang="ts">
/**
 * MobileUpdateBanner (#2004) — 顶部安全区下方的应用内浮动更新提示卡片。
 *
 * - 只在发现新版本（未忽略、未关闭）或下载/安装进行中、失败时出现；无新版、
 *   检查失败、已是最新时不打扰用户（由 presentation 决定）。
 * - 不阻断使用：可「忽略此版本」（同版本不再启动提示，手动检查仍可见）、
 *   可「稍后」（本次会话收起）。
 * - 下载进度、取消、重试都在卡片内完成；权限未授予时给出原因与「去设置授权」。
 */
import { computed, inject, onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { AlertTriangle, CheckCircle2, Download, LoaderCircle, X } from '@lucide/vue';
import { Button, Progress } from '@memoflow/ui-vue-shadcn';
import { getI18nGlobal } from '../../plugins/i18n';
import { MOBILE_UPDATE_PORT_KEY, type MobileUpdateSnapshotView } from '../../di/mobile-update';
import { presentMobileUpdateBanner } from './mobile-update.presentation';

const FALLBACK_LABELS: Record<string, string> = {
  'shell.mobile.update.title': '发现新版本 {version}',
  'shell.mobile.update.summary': '当前版本 {current}，可在应用内下载并覆盖安装，数据会保留。',
  'shell.mobile.update.download': '下载并安装',
  'shell.mobile.update.ignore': '忽略此版本',
  'shell.mobile.update.later': '稍后',
  'shell.mobile.update.downloading': '正在下载 {version}（{percent}%）',
  'shell.mobile.update.installReady': '安装包已下载，点击开始安装',
  'shell.mobile.update.installFailed': '无法调起系统安装：{reason}',
  'shell.mobile.update.retry': '重试',
  'shell.mobile.update.cancel': '取消下载',
  'shell.mobile.update.close': '关闭',
};

function tryUseI18n(): { t: (key: string, params?: Record<string, unknown>) => string } | null {
  try {
    return useI18n();
  } catch {
    return null;
  }
}

const i18n = tryUseI18n();
const port = inject(MOBILE_UPDATE_PORT_KEY, null);

const t = (key: string, params?: Record<string, unknown>): string => {
  if (i18n) return params ? i18n.t(key, params) : i18n.t(key);
  try {
    const global = getI18nGlobal();
    if (global.te(key)) return params ? global.t(key, params) : global.t(key);
  } catch {
    // Isolated unit mount without global i18n.
  }
  const template = FALLBACK_LABELS[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/gu, (_match, name: string) =>
    params[name] !== undefined ? String(params[name]) : '',
  );
};

const snapshot = ref<MobileUpdateSnapshotView | null>(port?.getSnapshot() ?? null);
const dismissed = ref(false);
let pending = false;

const unsubscribe = port?.subscribe((next) => {
  snapshot.value = next;
  if (next.type === 'available') dismissed.value = false;
});

onBeforeUnmount(() => {
  unsubscribe?.();
});

const banner = computed(() =>
  presentMobileUpdateBanner(snapshot.value, {
    dismissed: dismissed.value,
    summary: (current) =>
      t('shell.mobile.update.summary', {
        current: 'currentVersion' in current ? (current.currentVersion ?? '') : '',
      }),
  }),
);

const release = computed(() => banner.value?.release ?? null);
const heading = computed(() => {
  const current = banner.value;
  const version = release.value?.version ?? '';
  if (!current) return '';
  if (current.titleKey === 'shell.mobile.update.downloading') {
    return t(current.titleKey, { version, percent: current.progressPercent ?? 0 });
  }
  return t(current.titleKey, { version });
});
const failureDescription = computed(() => {
  const current = banner.value;
  if (!current) return null;
  // Failed states carry a classification code; derive the localized reason
  // there and in the download-failed dialog, never from raw native text.
  if (current.kind === 'failed') {
    return t(`shell.mobile.update.failure.${current.failureCode ?? 'unknown'}`);
  }
  if (current.kind === 'available') {
    return t('shell.mobile.update.summary', {
      current:
        'currentVersion' in (snapshot.value ?? {})
          ? ((snapshot.value as { currentVersion?: string | null }).currentVersion ?? '')
          : '',
    });
  }
  return null;
});

async function handleInstall(): Promise<void> {
  if (!port || pending) return;
  pending = true;
  try {
    await port.download();
  } finally {
    pending = false;
  }
}

async function handleInstallNow(): Promise<void> {
  if (!port || pending) return;
  pending = true;
  try {
    await port.install();
  } finally {
    pending = false;
  }
}

function handleIgnore(): void {
  const version = release.value?.version;
  if (!port || !version) return;
  port.ignoreVersion(version);
  port.dismissPrompt();
}

function handleLater(): void {
  dismissed.value = true;
  port?.dismissPrompt();
}

async function handleCancel(): Promise<void> {
  if (!port) return;
  await port.cancelDownload();
}

async function handleRetry(): Promise<void> {
  if (!port) return;
  const current = banner.value;
  if (!current || current.kind !== 'failed') return;
  if (current.titleKey === 'shell.mobile.update.installFailedTitle') {
    await port.install();
  } else {
    await port.download();
  }
}
</script>

<template>
  <Transition name="mobile-update-banner">
    <div
      v-if="banner"
      class="pointer-events-none absolute inset-x-3 top-2 z-40 flex justify-center"
      data-testid="mobile-update-banner"
      :data-banner-kind="banner.kind"
      :data-release-version="release?.version ?? ''"
      role="status"
      aria-live="polite"
    >
      <div
        class="pointer-events-auto flex w-full max-w-md flex-col gap-2 rounded-xl border border-border bg-card/95 p-4 text-card-foreground shadow-lg backdrop-blur"
      >
        <div class="flex items-start gap-3">
          <div
            class="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-accent text-primary"
            aria-hidden="true"
          >
            <LoaderCircle v-if="banner.kind === 'downloading'" class="size-4 animate-spin" />
            <CheckCircle2 v-else-if="banner.kind === 'install-ready'" class="size-4" />
            <AlertTriangle v-else-if="banner.kind === 'failed'" class="size-4 text-destructive" />
            <Download v-else class="size-4" />
          </div>

          <div class="min-w-0 flex-1">
            <p class="text-sm font-medium leading-snug" data-testid="mobile-update-banner-title">
              {{ heading }}
            </p>
            <p
              v-if="banner.description"
              class="mt-1 line-clamp-3 whitespace-pre-line text-xs leading-relaxed text-muted-foreground"
              data-testid="mobile-update-banner-body"
            >
              {{ banner.description }}
            </p>
            <p
              v-if="banner.kind === 'failed' && failureDescription"
              class="mt-1 text-xs leading-relaxed text-destructive"
              data-testid="mobile-update-banner-failure"
            >
              {{ failureDescription }}
            </p>

            <Progress
              v-if="banner.kind === 'downloading'"
              class="mt-3 h-1.5"
              :model-value="banner.progressPercent ?? 0"
              data-testid="mobile-update-banner-progress"
            />
          </div>

          <Button
            v-if="banner.kind === 'available'"
            type="button"
            variant="ghost"
            size="icon-sm"
            class="shrink-0 text-muted-foreground hover:text-foreground"
            :aria-label="t('shell.mobile.update.later')"
            data-testid="mobile-update-banner-later"
            @click.stop="handleLater"
          >
            <X class="size-4" aria-hidden="true" />
          </Button>
        </div>

        <div class="flex flex-wrap items-center justify-end gap-2 pl-10">
          <template v-if="banner.kind === 'available'">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="mobile-update-banner-ignore"
              @click.stop="handleIgnore"
            >
              {{ t('shell.mobile.update.ignore') }}
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="mobile-update-banner-install"
              @click.stop="handleInstall"
            >
              {{ t('shell.mobile.update.download') }}
            </Button>
          </template>
          <template v-else-if="banner.kind === 'downloading'">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="mobile-update-banner-cancel"
              @click.stop="handleCancel"
            >
              {{ t('shell.mobile.update.cancel') }}
            </Button>
          </template>
          <template v-else-if="banner.kind === 'install-ready'">
            <Button
              type="button"
              size="sm"
              data-testid="mobile-update-banner-install-now"
              @click.stop="handleInstallNow"
            >
              {{ t('shell.mobile.update.installReady') }}
            </Button>
          </template>
          <template v-else-if="banner.kind === 'failed'">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="mobile-update-banner-retry"
              @click.stop="handleRetry"
            >
              {{ t('shell.mobile.update.retry') }}
            </Button>
          </template>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.mobile-update-banner-enter-active,
.mobile-update-banner-leave-active {
  transition:
    opacity 160ms ease,
    transform 160ms ease;
}

.mobile-update-banner-enter-from,
.mobile-update-banner-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}

@media (prefers-reduced-motion: reduce) {
  .mobile-update-banner-enter-active,
  .mobile-update-banner-leave-active {
    transition: none;
  }
}
</style>
