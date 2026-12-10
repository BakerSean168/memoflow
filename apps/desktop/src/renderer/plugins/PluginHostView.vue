<template>
  <section class="plugin-host" data-testid="plugin-host-view">
    <header class="plugin-host__header">
      <span class="plugin-host__title">{{ pluginId }}</span>
    </header>
    <p v-if="error" class="plugin-host__error">{{ error }}</p>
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
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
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
const height = ref(600);
const cards = ref<readonly PluginCardView[]>([]);
const cardsLoading = ref(false);

let session: PluginUiFrameSession | undefined;
let listener: ((event: MessageEvent) => void) | undefined;
let closedListener: ((payload: unknown) => void) | undefined;
let selectionListener: ((payload: unknown) => void) | undefined;
let cardsSequence = 0;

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

async function close(): Promise<void> {
  cardsSequence++;
  cards.value = [];
  cardsLoading.value = false;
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
      bridge.invoke(PluginChannels.UI_CLOSE_SESSION, { session: current.session }),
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
  error.value = '';
  await resolvePluginId();
  const response = (await bridge
    .invoke(PluginChannels.UI_OPEN_SESSION, {
      pluginId: pluginId.value,
    })
    .catch((cause: unknown) => {
      error.value = cause instanceof Error ? cause.message : 'PLUGIN_UI_SESSION_UNAVAILABLE';
      return undefined;
    })) as PluginUiOpenSessionResponse | undefined;
  if (!response) return;
  if (!response.ok) {
    error.value = response.error.message;
    return;
  }
  const opened = response.session;
  descriptor.value = opened;
  void loadCards(opened.generation);
  await nextTick();
  const frameWindow = frame.value?.contentWindow;
  if (!frameWindow) {
    error.value = 'PLUGIN_FRAME_UNAVAILABLE';
    void bridge.invoke(PluginChannels.UI_CLOSE_SESSION, { session: opened.session });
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

onMounted(() => {
  void mount();
});
onBeforeUnmount(() => {
  void close();
});
</script>

<style scoped>
.plugin-host {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
}
.plugin-host__header {
  display: flex;
  align-items: center;
  padding: 8px 16px;
}
.plugin-host__title {
  font-size: 0.875rem;
  opacity: 0.7;
}
.plugin-host__error {
  padding: 8px 16px;
  color: hsl(var(--destructive));
}
.plugin-host__frame {
  flex: 1;
  width: 100%;
  border: 1px solid hsl(var(--border));
  border-radius: var(--radius);
  background: hsl(var(--background));
}
</style>
