<template>
  <section class="plugin-host" data-testid="plugin-host-view">
    <p v-if="error" class="plugin-host__error" role="alert">
      {{ error }}
      <Button type="button" variant="outline" size="sm" class="plugin-host__retry" @click="retry"
        >Retry</Button
      >
    </p>
    <p v-else-if="initializing" class="plugin-host__status" role="status">Loading plugin…</p>
    <PluginSummaryCards :cards="cards" :loading="cardsLoading" />
    <iframe
      v-if="descriptor"
      ref="frame"
      class="plugin-host__frame"
      :src="descriptor.url"
      :style="{ height: `${height}px` }"
      sandbox="allow-scripts"
      allow=""
      referrerpolicy="no-referrer"
      :title="pluginId"
    />
  </section>
</template>

<script setup lang="ts">
import { nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue';
import { useRoute } from 'vue-router';
import type {
  PluginUiOpenSessionResponse,
  PluginUiRemoteResponse,
  PluginUiSessionDescriptor,
  PluginThemeTokens,
  PluginCardView,
  PluginCardsReadResponse,
} from '@memoflow/plugin-contracts';
import {
  PluginCardsReadResponseSchema,
  PluginSelectionSnapshotSchema,
  PluginUiSessionClosedEventSchema,
} from '@memoflow/plugin-contracts';
import { PluginChannels } from '@memoflow/desktop-contracts';
import { Button } from '@memoflow/ui-vue-shadcn/components/ui/button';
import { requireElectronBridge } from '../platform/electron-bridge';
import { PluginUiFrameSession } from './plugin-ui-frame';
import { pluginNavigation } from './plugin-navigation';
import { createPluginThemeTokens } from './plugin-theme-tokens';
import PluginSummaryCards from './PluginSummaryCards.vue';

const route = useRoute();
const pluginId = ref(String(route.params.pluginId ?? ''));
const bridge = requireElectronBridge('PluginHostView');

const frame = ref<HTMLIFrameElement | null>(null);
const descriptor = ref<PluginUiSessionDescriptor | null>(null);
const error = ref('');
const initializing = ref(false);
const INITIALIZATION_TIMEOUT_MS = 15_000;
const INITIALIZATION_ERROR =
  'PLUGIN_UI_INITIALIZATION_TIMEOUT: Plugin did not initialize. Reopen the page or check the application logs.';
let initializationTimer: ReturnType<typeof setTimeout> | undefined;
const height = ref(600);
const cards = ref<readonly PluginCardView[]>([]);
const cardsLoading = ref(false);

let session: PluginUiFrameSession | undefined;
let listener: ((event: MessageEvent) => void) | undefined;
let closedListener: ((payload: unknown) => void) | undefined;
let selectionListener: ((payload: unknown) => void) | undefined;
let cardsSequence = 0;
let mountSequence = 0;
/** Increments only when a mount starts, so a late close cannot overwrite it. */
let mountEpoch = 0;
let active = false;
let themeObserver: MutationObserver | undefined;

/**
 * Host cards live above the sandboxed frame. Main validates the generation and
 * degrades failed exports to `unavailable`; anything unreadable hides the area.
 */
async function loadCards(generation: number): Promise<void> {
  const sequence = ++cardsSequence;
  cardsLoading.value = true;
  try {
    const raw = (await bridge.invoke(PluginChannels.CARDS_READ, {
      pluginId: pluginId.value,
      surface: 'plugin-home',
      generation,
    })) as PluginCardsReadResponse | undefined;
    if (sequence !== cardsSequence) return;
    const parsed = PluginCardsReadResponseSchema.safeParse(raw);
    cards.value = parsed.success && parsed.data.ok ? parsed.data.cards : [];
  } catch {
    if (sequence === cardsSequence) cards.value = [];
  } finally {
    if (sequence === cardsSequence) cardsLoading.value = false;
  }
}

function readTheme(): PluginThemeTokens {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  return createPluginThemeTokens({
    mode: root.dataset.theme === 'dark' ? 'dark' : 'light',
    accent: root.dataset.accent ?? 'brand-gold',
    read: (token) => style.getPropertyValue(token),
    fontSizeBase: style.fontSize,
  });
}

function stopInitializing(): void {
  clearTimeout(initializationTimer);
  initializationTimer = undefined;
  initializing.value = false;
}

async function close(): Promise<void> {
  mountSequence++;
  descriptor.value = null;
  stopInitializing();
  cardsSequence++;
  cards.value = [];
  cardsLoading.value = false;
  themeObserver?.disconnect();
  themeObserver = undefined;
  if (listener) window.removeEventListener('message', listener);
  listener = undefined;
  if (closedListener) {
    bridge.off(PluginChannels.UI_SESSION_CLOSED, closedListener);
    closedListener = undefined;
  }
  if (selectionListener) {
    bridge.off(PluginChannels.SELECTION_CHANGED, selectionListener);
    selectionListener = undefined;
  }
  const current = session;
  session?.dispose();
  session = undefined;
  if (current) {
    await Promise.resolve(
      bridge.invoke(PluginChannels.UI_CLOSE_SESSION, {
        session: current.session,
      }),
    ).catch(() => undefined);
  }
}

/**
 * A declared page path names the plugin page, not the plugin: resolve it
 * through the same listing the shell navigation uses. The route parameter
 * stays the fallback for the plain `/plugins/:pluginId` host route.
 */
async function resolvePluginId(): Promise<void> {
  try {
    const declared = await pluginNavigation().resolvePluginIdForPath(route.path);
    if (declared) pluginId.value = declared;
  } catch {
    /* Keep the route parameter when the listing is unavailable. */
  }
}

async function mount(): Promise<void> {
  const sequence = ++mountSequence;
  const epoch = ++mountEpoch;
  error.value = '';
  await resolvePluginId();
  if (sequence !== mountSequence) return;
  const response = (await bridge
    .invoke(PluginChannels.UI_OPEN_SESSION, {
      pluginId: pluginId.value,
    })
    .catch((cause: unknown) => {
      if (sequence === mountSequence)
        error.value = cause instanceof Error ? cause.message : 'PLUGIN_UI_SESSION_UNAVAILABLE';
      return undefined;
    })) as PluginUiOpenSessionResponse | undefined;
  if (!response) return;
  if (sequence !== mountSequence) {
    if (response.ok)
      await bridge.invoke(PluginChannels.UI_CLOSE_SESSION, { session: response.session.session });
    return;
  }
  if (!response.ok) {
    error.value = response.error.message;
    return;
  }
  const opened = response.session;
  initializing.value = true;
  descriptor.value = opened;
  void loadCards(opened.generation);
  await nextTick();
  if (sequence !== mountSequence) {
    await bridge.invoke(PluginChannels.UI_CLOSE_SESSION, { session: opened.session });
    return;
  }
  const frameWindow = frame.value?.contentWindow;
  if (!frameWindow) {
    void bridge
      .invoke(PluginChannels.UI_CLOSE_SESSION, { session: opened.session })
      .catch(() => undefined)
      .then(() => close())
      .then(() => {
        if (active && epoch === mountEpoch) error.value = 'PLUGIN_FRAME_UNAVAILABLE';
      });
    return;
  }
  session = new PluginUiFrameSession({
    frameWindow,
    descriptor: opened,
    theme: readTheme(),
    transport: {
      request: async (request) =>
        (await bridge.invoke(PluginChannels.UI_REQUEST, request)) as PluginUiRemoteResponse,
    },
    onInitialize: () => {
      stopInitializing();
    },
    onResize: (next) => {
      height.value = next;
    },
    onDispose: () => {
      descriptor.value = null;
      void close();
    },
  });
  listener = (event: MessageEvent) => {
    void session
      ?.handleMessage({ source: event.source, data: event.data })
      .then((outcome) => {
        if (outcome.action === 'reply' && !frameWindow.closed)
          frameWindow.postMessage(outcome.response, '*');
      })
      .catch(() => undefined);
  };
  window.addEventListener('message', listener);
  // ThemeSync resolves auto/system into data-theme; it is the source of truth.
  themeObserver = new MutationObserver(() => session?.notifyThemeChanged(readTheme()));
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-accent'],
  });

  initializationTimer = setTimeout(() => {
    // A frame that never initialized must not keep its bridge session or
    // iframe alive behind the error: tear the session down first, then
    // present the retryable error state. The close is async; a mount that
    // started while it was pending owns the view now and keeps its state.
    void close().then(() => {
      if (active && epoch === mountEpoch) error.value = INITIALIZATION_ERROR;
    });
  }, INITIALIZATION_TIMEOUT_MS);

  // Disable/update/uninstall invalidates the nonce in Main; drop the frame here.
  closedListener = (payload: unknown) => {
    const event = PluginUiSessionClosedEventSchema.safeParse(payload);
    if (!event.success || event.data.session !== opened.session) return;
    void close();
    descriptor.value = null;
    error.value = 'PLUGIN_UI_DISABLED';
  };
  bridge.on(PluginChannels.UI_SESSION_CLOSED, closedListener);

  // Main owns the aggregated selection; forward each new revision to the frame
  // so plugin code sees the current set without asking again.
  selectionListener = (payload: unknown) => {
    const parsed = PluginSelectionSnapshotSchema.safeParse(payload);
    if (!parsed.success) return;
    session?.notifySelectionChanged(parsed.data);
  };
  bridge.on(PluginChannels.SELECTION_CHANGED, selectionListener);
}

function retry(): void {
  if (!active) return;
  void mount();
}
function activate(): void {
  if (active) return;
  active = true;
  void mount();
}
function deactivate(): void {
  if (!active) return;
  active = false;
  void close();
}
onMounted(activate);
onActivated(activate);
onDeactivated(deactivate);
onBeforeUnmount(deactivate);
</script>

<style scoped>
.plugin-host {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}
.plugin-host__error,
.plugin-host__status {
  padding: 8px 16px;
}
.plugin-host__error {
  color: hsl(var(--destructive));
}
.plugin-host__status {
  color: hsl(var(--muted-foreground));
}
.plugin-host__frame {
  flex: 1;
  width: 100%;
  border: 1px solid hsl(var(--border));
  border-radius: var(--radius);
  background: hsl(var(--background));
}
</style>
