<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  ArrowLeft,
  ArrowRight,
  Copy,
  ExternalLink,
  LoaderCircle,
  Quote,
  RefreshCw,
  X,
} from '@lucide/vue';
import {
  Button,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@memoflow/ui-vue-shadcn';
import { WEB_PANEL_HOST_KEY, type WebPanelQuoteTarget } from './useWebPanelHost';

const injectedHost = inject(WEB_PANEL_HOST_KEY, null);
if (!injectedHost) throw new Error('WebPanelSurface requires the shell web panel host');
const host = injectedHost;
const { t } = useI18n();

const root = ref<HTMLElement>();
const slot = ref<HTMLElement>();
const quoteTargetKind = ref<'task' | 'note'>('task');
const selectedNotePath = ref('');

const state = host.state;
const quoteDraft = host.quoteDraft;
const saveResult = host.saveResult;
const savingQuote = host.savingQuote;
const taskTarget = host.taskTarget;
const noteTargets = host.noteTargets;
const loadingTargets = host.loadingTargets;

const sourceLabel = computed(() => {
  const source = host.source.value;
  if (!source) return '';
  if (source.kind === 'task') return t('shell.webPanel.sourceTask', { title: source.title || '' });
  return t('shell.webPanel.sourceNote', { title: source.title || '' });
});

const errorKey = computed(() => {
  const code = state.error ?? 'embed-denied';
  return `shell.webPanel.errors.${code}`;
});

const selectedNote = computed(() =>
  noteTargets.value.find((note) => note.relativePath === selectedNotePath.value),
);
const canConfirmQuote = computed(() => {
  if (savingQuote.value) return false;
  if (quoteTargetKind.value === 'task') return !!taskTarget.value;
  return !!selectedNotePath.value;
});

watch(
  [quoteDraft, taskTarget, noteTargets],
  () => {
    if (!quoteDraft.value) return;
    if (taskTarget.value) quoteTargetKind.value = 'task';
    else if (noteTargets.value.length) quoteTargetKind.value = 'note';
    if (
      !selectedNotePath.value ||
      !noteTargets.value.some((note) => note.relativePath === selectedNotePath.value)
    ) {
      selectedNotePath.value = noteTargets.value[0]?.relativePath ?? '';
    }
  },
  { immediate: true },
);

async function confirmQuote() {
  const target: WebPanelQuoteTarget | null =
    quoteTargetKind.value === 'task' && taskTarget.value
      ? { kind: 'task', id: taskTarget.value.id }
      : selectedNotePath.value
        ? {
            kind: 'note',
            relativePath: selectedNotePath.value,
            title: selectedNote.value?.title,
          }
        : null;
  if (!target) return;
  await host.saveQuote(target);
}

function copyCurrentUrl() {
  const url = state.url;
  if (!url || typeof navigator === 'undefined' || !navigator.clipboard) return;
  void navigator.clipboard.writeText(url);
}

function onKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  event.stopPropagation();
  if (quoteDraft.value) host.cancelQuote();
  else void host.close();
}

function coverage(el: HTMLElement, rect: DOMRect) {
  if (el.closest('[inert], [role="dialog"][data-state="closed"]')) return 'modal';
  const layers = document.querySelectorAll(
    'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-side][data-state]',
  );
  let overlaps = false;
  for (const layer of layers) {
    if (layer.contains(el) || el.contains(layer)) continue;
    const box = layer.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) continue;
    if (
      layer.matches(
        'dialog[open], [role="alertdialog"], [role="dialog"]:not([data-side]):not([aria-modal="false"]):not([data-capsule-preview-content])',
      )
    )
      return 'modal';
    if (
      box.left < rect.right &&
      box.right > rect.left &&
      box.top < rect.bottom &&
      box.bottom > rect.top
    )
      overlaps = true;
  }
  return overlaps ? 'overlap' : null;
}

let frame = 0;
let wake: MessageChannel | undefined;
let settling = false;
function flush() {
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  publish();
}
function schedule() {
  if (!host?.open.value) return;
  if (!frame) frame = requestAnimationFrame(flush);
  settling = true;
  wake ??= new MessageChannel();
  wake.port1.onmessage = () => {
    flush();
    if (settling && host?.open.value) schedule();
  };
  wake.port2.postMessage(null);
}
function publish() {
  const el = slot.value;
  if (!el || !host?.open.value || !host.profile.value || quoteDraft.value) {
    settling = false;
    host?.setSurfaceBounds(null);
    return;
  }
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || coverage(el, rect)) {
    settling = false;
    host.setSurfaceBounds(null);
    return;
  }
  settling = false;
  host.setSurfaceBounds({
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height,
  });
}

let resize: ResizeObserver | undefined;
let overlays: MutationObserver | undefined;
function onVisibility() {
  schedule();
}

onMounted(() => {
  resize = new ResizeObserver(schedule);
  if (slot.value) resize.observe(slot.value);
  overlays = new MutationObserver(schedule);
  overlays.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: [
      'inert',
      'aria-modal',
      'data-state',
      'data-side',
      'aria-hidden',
      'hidden',
      'open',
    ],
  });
  window.addEventListener('resize', schedule);
  document.addEventListener('scroll', schedule, true);
  document.addEventListener('visibilitychange', onVisibility);
  document.addEventListener('transitionend', schedule, true);
  document.addEventListener('animationend', schedule, true);
  schedule();
  void nextTick(() => root.value?.focus({ preventScroll: true }));
});

onBeforeUnmount(() => {
  host?.setSurfaceBounds(null);
  settling = false;
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  wake?.port1.close();
  wake?.port2.close();
  wake = undefined;
  resize?.disconnect();
  overlays?.disconnect();
  window.removeEventListener('resize', schedule);
  document.removeEventListener('scroll', schedule, true);
  document.removeEventListener('visibilitychange', onVisibility);
  document.removeEventListener('transitionend', schedule, true);
  document.removeEventListener('animationend', schedule, true);
});
</script>

<template>
  <section
    ref="root"
    tabindex="-1"
    class="flex h-full min-h-0 w-full min-w-0 flex-col bg-background text-foreground outline-none"
    data-testid="web-panel"
    :data-web-panel-status="state.status"
    :aria-label="t('shell.webPanel.title')"
    @keydown="onKeydown"
  >
    <header
      class="flex shrink-0 items-center gap-1 border-b border-[hsl(var(--border-subtle))] bg-[hsl(var(--surface)/0.72)] px-2 py-1.5"
      data-testid="web-panel-toolbar"
    >
      <Button
        variant="ghost"
        size="icon"
        class="size-7 shrink-0"
        :disabled="!state.canGoBack"
        :aria-label="t('shell.webPanel.back')"
        data-testid="web-panel-back"
        @click="host.navigate('back')"
      >
        <ArrowLeft class="h-3.5 w-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        class="size-7 shrink-0"
        :disabled="!state.canGoForward"
        :aria-label="t('shell.webPanel.forward')"
        data-testid="web-panel-forward"
        @click="host.navigate('forward')"
      >
        <ArrowRight class="h-3.5 w-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        class="size-7 shrink-0"
        :aria-label="t('shell.webPanel.reload')"
        data-testid="web-panel-reload"
        @click="host.navigate('reload')"
      >
        <RefreshCw class="h-3.5 w-3.5" :class="{ 'animate-spin': state.loading }" />
      </Button>

      <div class="min-w-0 flex-1 px-1">
        <div class="flex items-center gap-1">
          <span class="truncate text-xs font-medium" data-testid="web-panel-title">
            {{ state.title || t('shell.webPanel.untitled') }}
          </span>
          <LoaderCircle
            v-if="state.loading"
            role="status"
            :aria-label="t('shell.webPanel.loading')"
            class="h-3 w-3 shrink-0 animate-spin text-muted-foreground"
          />
        </div>
        <p class="truncate text-[11px] text-muted-foreground" data-testid="web-panel-url">
          {{ state.url || host.targetUrl.value || '' }}
        </p>
        <p v-if="sourceLabel" class="truncate text-[10px] text-muted-foreground">
          {{ sourceLabel }}
        </p>
      </div>

      <Button
        variant="ghost"
        size="icon"
        class="size-7 shrink-0"
        :disabled="!state.url"
        :aria-label="t('shell.webPanel.copyUrl')"
        data-testid="web-panel-copy"
        @click="copyCurrentUrl"
      >
        <Copy class="h-3.5 w-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        class="size-7 shrink-0"
        :disabled="state.status !== 'ready' && state.status !== 'loading'"
        :aria-label="t('shell.webPanel.quote.action')"
        data-testid="web-panel-quote"
        @click="host.startQuote()"
      >
        <Quote class="h-3.5 w-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        class="size-7 shrink-0"
        :aria-label="t('shell.webPanel.openExternal')"
        data-testid="web-panel-open-external"
        @click="host.openPanelInSystemBrowser()"
      >
        <ExternalLink class="h-3.5 w-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        class="size-7 shrink-0"
        :aria-label="t('shell.webPanel.close')"
        data-testid="web-panel-close"
        @click="host.close()"
      >
        <X class="h-3.5 w-3.5" />
      </Button>
    </header>

    <div class="relative min-h-0 flex-1 overflow-hidden">
      <div ref="slot" class="absolute inset-0" data-testid="web-panel-surface-slot"></div>

      <div
        v-if="state.status === 'empty'"
        class="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-muted-foreground"
        data-testid="web-panel-empty"
      >
        {{ t('shell.webPanel.states.empty') }}
      </div>

      <div
        v-else-if="state.status === 'closed'"
        class="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-muted-foreground"
        data-testid="web-panel-closed"
      >
        {{ t('shell.webPanel.states.closed') }}
      </div>

      <div
        v-else-if="state.status === 'error'"
        class="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background p-6 text-center"
        role="alert"
        data-testid="web-panel-error"
      >
        <p class="text-sm font-medium">{{ t('shell.webPanel.error.title') }}</p>
        <p class="max-w-sm text-xs leading-5 text-muted-foreground">{{ t(errorKey) }}</p>
        <p v-if="state.url" class="max-w-sm break-all text-[11px] text-muted-foreground">
          {{ state.url }}
        </p>
        <div class="flex flex-wrap items-center justify-center gap-2">
          <Button
            v-if="state.url"
            size="sm"
            variant="outline"
            data-testid="web-panel-retry"
            @click="host.navigate('reload')"
          >
            {{ t('shell.webPanel.error.retry') }}
          </Button>
          <Button
            size="sm"
            data-testid="web-panel-error-external"
            @click="host.openPanelInSystemBrowser()"
          >
            {{ t('shell.webPanel.openExternal') }}
          </Button>
        </div>
      </div>

      <div
        v-if="quoteDraft"
        class="absolute inset-0 z-20 flex min-h-0 flex-col gap-3 overflow-y-auto scrollbar-gutter-stable bg-background p-4"
        role="dialog"
        aria-modal="true"
        :aria-label="t('shell.webPanel.quote.title')"
        data-testid="web-panel-quote-dialog"
      >
        <div class="flex items-center justify-between gap-2">
          <h2 class="text-sm font-medium">{{ t('shell.webPanel.quote.title') }}</h2>
          <Button
            variant="ghost"
            size="icon"
            class="size-7"
            :aria-label="t('shell.webPanel.quote.cancel')"
            @click="host.cancelQuote()"
          >
            <X class="h-3.5 w-3.5" />
          </Button>
        </div>
        <div class="space-y-1">
          <p class="text-xs font-medium text-muted-foreground">
            {{ t('shell.webPanel.quote.source') }}
          </p>
          <p class="break-all text-xs">{{ quoteDraft.url }}</p>
          <p v-if="quoteDraft.title" class="truncate text-xs text-muted-foreground">
            {{ quoteDraft.title }}
          </p>
        </div>
        <div class="space-y-1">
          <p class="text-xs font-medium text-muted-foreground">
            {{ t('shell.webPanel.quote.preview') }}
          </p>
          <blockquote
            class="max-h-48 overflow-y-auto scrollbar-gutter-stable whitespace-pre-wrap break-words rounded-md bg-muted/40 p-3 text-xs leading-5"
            data-testid="web-panel-quote-preview"
          >
            {{ quoteDraft.selection }}
          </blockquote>
        </div>
        <div class="space-y-2">
          <p class="text-xs font-medium text-muted-foreground">
            {{ t('shell.webPanel.quote.target') }}
          </p>
          <RadioGroup v-model="quoteTargetKind" class="gap-1">
            <label
              v-if="taskTarget"
              class="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-muted/40"
            >
              <RadioGroupItem value="task" />
              <span>{{ t('shell.webPanel.quote.targetTask', { title: taskTarget.title }) }}</span>
            </label>
            <div class="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs">
              <label class="flex shrink-0 items-center gap-2">
                <RadioGroupItem value="note" :disabled="!noteTargets.length && !loadingTargets" />
                <span>{{ t('shell.webPanel.quote.targetNote') }}</span>
              </label>
              <Select
                :model-value="selectedNotePath || undefined"
                :disabled="!noteTargets.length || loadingTargets"
                @update:model-value="
                  (value) => {
                    selectedNotePath = String(value);
                    quoteTargetKind = 'note';
                  }
                "
              >
                <SelectTrigger
                  class="min-w-0 flex-1 text-xs"
                  data-testid="web-panel-quote-note-select"
                  @focus="quoteTargetKind = 'note'"
                >
                  <SelectValue
                    :placeholder="
                      loadingTargets
                        ? t('shell.webPanel.quote.loadingTargets')
                        : t('shell.webPanel.quote.noWritableNote')
                    "
                  />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem
                    v-for="note in noteTargets"
                    :key="note.relativePath"
                    :value="note.relativePath"
                  >
                    {{ note.title }} · {{ note.relativePath }}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </RadioGroup>
        </div>
        <p
          v-if="saveResult"
          role="status"
          class="rounded-md px-2 py-1.5 text-xs"
          :class="
            saveResult.kind === 'success'
              ? 'bg-success/10 text-success'
              : 'bg-destructive/10 text-destructive'
          "
          data-testid="web-panel-quote-result"
        >
          {{ saveResult.message }}
        </p>
        <div class="mt-auto flex justify-end gap-2">
          <Button variant="outline" size="sm" @click="host.cancelQuote()">
            {{ t('shell.webPanel.quote.cancel') }}
          </Button>
          <Button
            size="sm"
            :disabled="!canConfirmQuote"
            data-testid="web-panel-quote-confirm"
            @click="confirmQuote"
          >
            {{ t('shell.webPanel.quote.confirm') }}
          </Button>
        </div>
      </div>
    </div>
  </section>
</template>
