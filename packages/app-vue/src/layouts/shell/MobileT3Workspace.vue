<script setup lang="ts">
/**
 * MobileT3Workspace (#1690 C-a-3c-4).
 *
 * Full-page host surface for the independent Android T3 Code WebView
 * container (`MobileT3WebViewPort`).
 *
 * Responsibilities:
 * - measures the placeholder element with `getBoundingClientRect()`, batching
 *   `ResizeObserver` + `window.resize` + `visualViewport` updates via rAF;
 * - sends deduplicated CSS px / dp bounds to `port.updateBounds()` only when
 *   width/height are positive (never multiplies by `devicePixelRatio`);
 * - distinguishes "opened but hidden" (`show`) from "only recoverable persisted
 *   binding" (`connect`) using `port.hasOpenInstance()` (with local fallback);
 * - hides the native WebView whenever inactive, backgrounded, explicitly
 *   disconnected, or covered by a modal/dismissable layer (`z-index` cannot
 *   cover the native layer) and restores the live instance afterward;
 * - renders concise status cards for disconnected, recoverable network error,
 *   pending-revoke, and non-recoverable failures (never stacks custom chat UI
 *   on top of the live T3 Code UI);
 * - reports native IME keyboard visibility upward and exposes `goBack()` for
 *   the single Android backButton listener in `MobileShell.vue`.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Link2, RefreshCw, Unlink } from '@lucide/vue';
import { Button } from '@memoflow/ui-vue-shadcn';
import type { PairingScope } from '../../di/keys';
import type {
  MobileT3WebViewBounds,
  MobileT3WebViewLifecycleSnapshot,
  MobileT3WebViewPort,
} from './mobile-t3-webview-port';
import {
  areMobileT3WebViewBoundsEqual,
  computeMobileT3WebViewBounds,
  mobileT3ErrorMessageKey,
  mobileT3ScopeKey,
  resolveMobileT3WorkspaceView,
  selectMobileT3LifecycleAction,
} from './mobile-t3-workspace';

const props = withDefaults(
  defineProps<{
    port: MobileT3WebViewPort;
    scope: PairingScope | null;
    snapshot: MobileT3WebViewLifecycleSnapshot;
    active?: boolean;
    overlayOpen?: boolean;
    disconnected?: boolean;
    busy?: boolean;
  }>(),
  {
    active: true,
    overlayOpen: false,
    disconnected: false,
    busy: false,
  },
);

const emit = defineEmits<{
  'update:keyboard-open': [open: boolean];
  reconnect: [];
  retry: [];
  unpair: [];
  'retry-revoke': [];
  rescan: [];
}>();

const { t } = useI18n();

const slotRef = ref<HTMLElement | null>(null);
const localOpenInstance = ref(props.snapshot.visible === true);
const measuredBounds = ref<MobileT3WebViewBounds | null>(null);
const isForeground = ref(
  typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
);
const dismissableLayerOpen = ref(false);

let lastSentBounds: MobileT3WebViewBounds | null = null;
let layoutFrame: number | null = null;
let resizeObserver: ResizeObserver | null = null;
let mutationObserver: MutationObserver | null = null;
let disposed = false;
let syncRevision = 0;
let connectInFlight = false;
let showInFlight = false;
let showDispatchedForCurrentHidden = false;

const hasOpenInstance = computed(() =>
  typeof props.port.hasOpenInstance === 'function'
    ? props.port.hasOpenInstance()
    : localOpenInstance.value,
);

const effectiveOverlayOpen = computed(() => props.overlayOpen || dismissableLayerOpen.value);

const workspaceView = computed(() =>
  resolveMobileT3WorkspaceView({
    isAuthenticated: props.scope !== null,
    hasPort: true,
    snapshot: props.snapshot,
    disconnected: props.disconnected,
    hasOpenInstance: hasOpenInstance.value,
  }),
);

const isWorkspaceVisibleMode = computed(() => workspaceView.value.mode === 'workspace');

const errorMessage = computed(() => {
  const key = mobileT3ErrorMessageKey(props.snapshot.error?.reason);
  return key ? t(key) : (props.snapshot.error?.message ?? '');
});

const statusTitle = computed(() => {
  switch (workspaceView.value.mode) {
    case 'disconnected':
      return t('shell.mobile.ai.workspace.disconnectedTitle');
    case 'network-error':
      return t('shell.mobile.ai.workspace.networkErrorTitle');
    case 'pending-revoke':
      return workspaceView.value.pendingRevokeVariant === 'profile-clear-failed'
        ? t('shell.mobile.ai.workspace.profileClearFailedTitle')
        : t('shell.mobile.ai.workspace.pendingRevokeTitle');
    case 'expired':
      return t('shell.mobile.ai.workspace.expiredTitle');
    case 'revoked':
      return t('shell.mobile.ai.workspace.revokedTitle');
    default:
      return t('shell.mobile.ai.connectingTitle');
  }
});

const statusDescription = computed(() => {
  if (workspaceView.value.mode === 'disconnected') {
    return t('shell.mobile.ai.workspace.disconnectedDescription');
  }
  if (workspaceView.value.mode === 'pending-revoke') {
    return workspaceView.value.pendingRevokeVariant === 'profile-clear-failed'
      ? t('shell.mobile.ai.workspace.profileClearFailedDescription')
      : t('shell.mobile.ai.workspace.pendingRevokeDescription');
  }
  return errorMessage.value;
});

function readDismissableLayerState(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(document.querySelector('[data-dismissable-layer]:not([data-state="closed"])'));
}

const isContainerReady = computed(
  () =>
    !disposed &&
    props.active &&
    isForeground.value &&
    !effectiveOverlayOpen.value &&
    !props.disconnected &&
    isWorkspaceVisibleMode.value &&
    measuredBounds.value !== null,
);

function syncContainerReady(): void {
  props.port.markContainerReady?.(isContainerReady.value);
}

function measureBounds(): MobileT3WebViewBounds | null {
  const el = slotRef.value;
  if (!el) return null;
  const next = computeMobileT3WebViewBounds(el.getBoundingClientRect());
  measuredBounds.value = next;
  syncContainerReady();
  return next;
}

async function applyLifecycleAction(): Promise<void> {
  if (disposed) return;
  const revision = ++syncRevision;
  const expectedScopeKey = mobileT3ScopeKey(props.scope);
  const bounds = measuredBounds.value ?? measureBounds();

  const action = selectMobileT3LifecycleAction({
    snapshot: props.snapshot,
    hasOpenInstance: hasOpenInstance.value,
    active: props.active,
    foreground: isForeground.value,
    overlayOpen: effectiveOverlayOpen.value,
    disconnected: props.disconnected,
    bounds,
    lastSentBounds,
  });

  if (action.kind === 'none') return;

  if (action.kind === 'hide') {
    showDispatchedForCurrentHidden = false;
    await props.port.hide().catch(() => undefined);
    return;
  }

  if (!props.scope) return;

  if (action.kind === 'connect') {
    if (connectInFlight) return;
    connectInFlight = true;
    showDispatchedForCurrentHidden = false;
    try {
      const result = await props.port
        .connect(props.scope, { bounds: action.bounds, visible: true })
        .catch(() => null);
      if (
        disposed ||
        revision !== syncRevision ||
        mobileT3ScopeKey(props.scope) !== expectedScopeKey
      ) {
        return;
      }
      if (result && result.state === 'connected' && !result.error) {
        localOpenInstance.value = true;
        lastSentBounds = action.bounds;
      }
    } finally {
      connectInFlight = false;
    }
    return;
  }

  if (action.kind === 'show') {
    if (showInFlight || showDispatchedForCurrentHidden) return;
    showInFlight = true;
    try {
      if (!areMobileT3WebViewBoundsEqual(action.bounds, lastSentBounds)) {
        await props.port.updateBounds(action.bounds).catch(() => undefined);
        if (disposed || revision !== syncRevision) return;
        lastSentBounds = action.bounds;
      }
      showDispatchedForCurrentHidden = true;
      await props.port.show().catch(() => {
        showDispatchedForCurrentHidden = false;
      });
    } finally {
      showInFlight = false;
    }
    return;
  }

  if (action.kind === 'update-bounds') {
    await props.port.updateBounds(action.bounds).catch(() => undefined);
    if (disposed || revision !== syncRevision) return;
    lastSentBounds = action.bounds;
  }
}

function scheduleLayoutSync(): void {
  if (typeof window === 'undefined' || disposed) return;
  if (layoutFrame !== null) return;
  const raf =
    window.requestAnimationFrame ??
    ((cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 16));
  layoutFrame = raf(() => {
    layoutFrame = null;
    if (disposed) return;
    measureBounds();
    void applyLifecycleAction();
  });
}

function handleVisibilityChange(): void {
  if (typeof document === 'undefined') return;
  isForeground.value = document.visibilityState !== 'hidden';
  if (!isForeground.value) {
    void props.port.hide().catch(() => undefined);
    return;
  }
  if (props.snapshot.state === 'pending-revoke' && props.scope) {
    void props.port.flushPendingRevoke(props.scope).catch(() => undefined);
    return;
  }
  scheduleLayoutSync();
}

function handleOnline(): void {
  if (!props.scope || !props.active || props.disconnected) return;
  if (props.snapshot.state === 'pending-revoke') {
    void props.port.flushPendingRevoke(props.scope).catch(() => undefined);
    return;
  }
  if (props.snapshot.state === 'connected' && props.snapshot.error?.retryable) {
    emit('retry');
  }
}

function syncResizeObserver(element: HTMLElement | null): void {
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (!element || typeof ResizeObserver === 'undefined') return;
  resizeObserver = new ResizeObserver(() => scheduleLayoutSync());
  resizeObserver.observe(element);
}

watch(slotRef, (element) => {
  syncResizeObserver(element);
  scheduleLayoutSync();
});

watch(
  () => props.snapshot,
  (next) => {
    if (next.visible) {
      localOpenInstance.value = true;
      showDispatchedForCurrentHidden = false;
    } else if (next.state !== 'connected' && next.state !== 'pairing') {
      localOpenInstance.value = false;
      lastSentBounds = null;
      showDispatchedForCurrentHidden = false;
    }
    emit('update:keyboard-open', props.active && next.keyboard.visible);
    scheduleLayoutSync();
  },
  { deep: true },
);

watch(
  () => [props.active, effectiveOverlayOpen.value, props.disconnected] as const,
  ([active, overlay, disconnected], [prevActive]) => {
    if (disconnected) {
      localOpenInstance.value = false;
      lastSentBounds = null;
      showDispatchedForCurrentHidden = false;
    }
    if (!active && prevActive) {
      showDispatchedForCurrentHidden = false;
      emit('update:keyboard-open', false);
      void props.port.hide().catch(() => undefined);
      return;
    }
    if (overlay) {
      showDispatchedForCurrentHidden = false;
      void props.port.hide().catch(() => undefined);
      return;
    }
    scheduleLayoutSync();
  },
);

watch(
  () => mobileT3ScopeKey(props.scope),
  (nextKey, prevKey) => {
    if (nextKey === prevKey) return;
    localOpenInstance.value = false;
    lastSentBounds = null;
    scheduleLayoutSync();
  },
);

watch(
  isContainerReady,
  () => {
    syncContainerReady();
  },
  { flush: 'post' },
);

onMounted(() => {
  if (typeof window === 'undefined') return;
  props.port.setContainerBoundsProvider?.(() => measuredBounds.value ?? measureBounds());
  dismissableLayerOpen.value = readDismissableLayerState();
  syncResizeObserver(slotRef.value);
  window.addEventListener('resize', scheduleLayoutSync);
  window.visualViewport?.addEventListener('resize', scheduleLayoutSync);
  window.visualViewport?.addEventListener('scroll', scheduleLayoutSync);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('online', handleOnline);
  if (typeof MutationObserver !== 'undefined' && document.body) {
    mutationObserver = new MutationObserver(() => {
      const open = readDismissableLayerState();
      if (open !== dismissableLayerOpen.value) {
        dismissableLayerOpen.value = open;
      }
    });
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-state', 'data-dismissable-layer'],
    });
  }
  emit('update:keyboard-open', props.active && props.snapshot.keyboard.visible);
  void nextTick(() => {
    measureBounds();
    syncContainerReady();
    void applyLifecycleAction();
  });
});

onBeforeUnmount(() => {
  disposed = true;
  props.port.markContainerReady?.(false);
  props.port.setContainerBoundsProvider?.(null);
  ++syncRevision;
  if (layoutFrame !== null && typeof window !== 'undefined') {
    if (window.cancelAnimationFrame) window.cancelAnimationFrame(layoutFrame);
    else window.clearTimeout(layoutFrame);
  }
  layoutFrame = null;
  resizeObserver?.disconnect();
  resizeObserver = null;
  mutationObserver?.disconnect();
  mutationObserver = null;
  if (typeof window !== 'undefined') {
    window.removeEventListener('resize', scheduleLayoutSync);
    window.visualViewport?.removeEventListener('resize', scheduleLayoutSync);
    window.visualViewport?.removeEventListener('scroll', scheduleLayoutSync);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('online', handleOnline);
  }
  emit('update:keyboard-open', false);
  // Leaving the AI view hides the live native container without disconnecting
  // or revoking the desktop session.
  void props.port.hide().catch(() => undefined);
});

async function goBack(): Promise<boolean> {
  if (!props.active || !isWorkspaceVisibleMode.value || effectiveOverlayOpen.value) {
    return false;
  }
  if (!props.snapshot.visible && !props.snapshot.canGoBack) {
    return false;
  }
  const result = await props.port.goBack().catch(() => ({ handled: false, canGoBack: false }));
  return result.handled === true;
}

defineExpose({ goBack });
</script>

<template>
  <div
    class="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-background"
    data-testid="mobile-t3-workspace"
    :data-t3-workspace-mode="workspaceView.mode"
    :data-t3-workspace-visible="snapshot.visible ? 'true' : 'false'"
  >
    <div
      v-show="isWorkspaceVisibleMode"
      ref="slotRef"
      class="min-h-0 flex-1 w-full"
      data-testid="mobile-t3-workspace-slot"
      aria-label="T3 Code"
    />

    <div
      v-if="!isWorkspaceVisibleMode"
      class="min-h-0 flex-1 overflow-y-auto px-4 py-6"
      data-testid="mobile-t3-workspace-status"
    >
      <section class="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
        <div class="flex flex-col gap-1.5">
          <h1 class="text-base font-semibold" data-testid="mobile-t3-workspace-title">
            {{ statusTitle }}
          </h1>
          <p
            v-if="statusDescription"
            class="text-sm text-muted-foreground"
            role="status"
            data-testid="mobile-t3-workspace-description"
          >
            {{ statusDescription }}
          </p>
        </div>

        <section
          v-if="snapshot.session"
          class="flex flex-col gap-1 rounded-lg border border-border/70 bg-background p-3"
          data-testid="mobile-t3-workspace-summary"
        >
          <p class="text-sm font-medium">
            {{ snapshot.session.label ?? t('shell.mobile.ai.pairingUnnamedLabel') }}
          </p>
          <p class="min-w-0 break-all text-xs text-muted-foreground">
            {{ snapshot.session.baseUrl }}
          </p>
        </section>

        <div class="flex flex-col gap-2">
          <Button
            v-if="workspaceView.mode === 'network-error'"
            type="button"
            class="h-11 w-full"
            data-testid="mobile-t3-workspace-retry"
            :disabled="busy"
            @click="emit('retry')"
          >
            <RefreshCw class="size-4" aria-hidden="true" />
            {{ t('shell.mobile.ai.pairingRetryAction') }}
          </Button>
          <Button
            v-if="workspaceView.mode === 'disconnected'"
            type="button"
            class="h-11 w-full"
            data-testid="mobile-t3-workspace-reconnect"
            :disabled="busy"
            @click="emit('reconnect')"
          >
            <Link2 class="size-4" aria-hidden="true" />
            {{ t('shell.mobile.ai.pairingReconnectAction') }}
          </Button>
          <Button
            v-if="workspaceView.canRetryRevoke"
            type="button"
            class="h-11 w-full"
            data-testid="mobile-t3-workspace-retry-revoke"
            :disabled="busy"
            @click="emit('retry-revoke')"
          >
            <RefreshCw class="size-4" aria-hidden="true" />
            {{ t('shell.mobile.ai.workspace.retryRevokeAction') }}
          </Button>
          <Button
            v-if="workspaceView.requiresRescan"
            type="button"
            variant="outline"
            class="h-11 w-full"
            data-testid="mobile-t3-workspace-rescan"
            :disabled="busy"
            @click="emit('rescan')"
          >
            <Link2 class="size-4" aria-hidden="true" />
            {{ t('shell.mobile.ai.pairingRepairAction') }}
          </Button>
          <Button
            v-if="workspaceView.canUnpair"
            type="button"
            variant="outline"
            class="h-11 w-full"
            data-testid="mobile-t3-workspace-unpair"
            :disabled="busy"
            @click="emit('unpair')"
          >
            <Unlink class="size-4" aria-hidden="true" />
            {{ t('shell.mobile.ai.unpairAction') }}
          </Button>
        </div>
      </section>
    </div>
  </div>
</template>
