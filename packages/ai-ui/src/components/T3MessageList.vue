<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AIMessageContent from './AIMessageContent.vue';

// View-only translation of the vendor conversation timeline. No protocol or
// business state: the caller owns the message list and everything in it.
const props = defineProps<{
  messages: readonly { id: string; role: string; text: string; streaming?: boolean }[];
}>();

const SCROLL_END_THRESHOLD = 1;
const PILL_SHOW_DELAY_MS = 150;

const scrollRef = ref<HTMLElement | null>(null);
const isAtEnd = ref(true);
const following = ref(true);
const showScrollToBottom = ref(false);

let pillTimer: number | undefined;

function measureAtEnd(): boolean {
  const el = scrollRef.value;
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight <= SCROLL_END_THRESHOLD;
}

function clearPillTimer() {
  if (pillTimer !== undefined) {
    window.clearTimeout(pillTimer);
    pillTimer = undefined;
  }
}

function scrollToEnd(animated = false) {
  const el = scrollRef.value;
  if (!el) return;
  clearPillTimer();
  following.value = true;
  isAtEnd.value = true;
  showScrollToBottom.value = false;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollTo({
    top: el.scrollHeight,
    behavior: animated && !reduceMotion ? 'smooth' : 'auto',
  });
}

function handleScroll() {
  const atEnd = measureAtEnd();
  isAtEnd.value = atEnd;
  clearPillTimer();
  if (atEnd) {
    // Re-arm follow as soon as the reader is back at the live end; hiding is immediate.
    following.value = true;
    showScrollToBottom.value = false;
    return;
  }
  // A scroll gesture is the release: stop chasing the streamed end.
  following.value = false;
  // Debounce *showing* the pill so it does not flash during thread switches / layout settles.
  pillTimer = window.setTimeout(() => {
    pillTimer = undefined;
    if (!isAtEnd.value) showScrollToBottom.value = true;
  }, PILL_SHOW_DELAY_MS);
}

// New messages or growing streamed text follow the end only while the reader is there.
watch(
  () => props.messages,
  async () => {
    if (!following.value) return;
    await nextTick();
    if (following.value) scrollToEnd(false);
  },
  { deep: true },
);

onMounted(async () => {
  await nextTick();
  scrollToEnd(false);
});

onBeforeUnmount(clearPillTimer);
</script>

<template>
  <div class="t3-message-list relative h-full min-h-0">
    <div
      ref="scrollRef"
      class="t3-message-list__scroll h-full min-h-0 overflow-x-hidden overflow-y-auto"
      data-timeline-scroll="true"
      tabindex="-1"
      @scroll.passive="handleScroll"
    >
      <div class="t3-message-list__lane">
        <div
          v-for="message in messages"
          :key="message.id"
          class="t3-message-list__row-frame"
          data-timeline-root="true"
        >
          <div v-if="message.role === 'user'" class="t3-message-list__user-row">
            <h3 class="sr-only select-none">You</h3>
            <div class="t3-message-list__user-bubble" data-user-message-bubble="true">
              <p class="whitespace-pre-wrap break-words">{{ message.text }}</p>
            </div>
          </div>

          <div
            v-else
            class="t3-message-list__assistant-row"
            :data-streaming="message.streaming ? '' : undefined"
          >
            <h3 class="sr-only select-none">Assistant</h3>
            <AIMessageContent :content="message.text" :generating="message.streaming ?? false" />
            <span v-if="message.streaming" class="t3-message-list__caret" aria-hidden="true" />
          </div>
        </div>
      </div>
    </div>

    <Transition name="t3-scroll-pill">
      <div v-if="showScrollToBottom" class="t3-message-list__scroll-pill">
        <button
          type="button"
          data-scroll-to-end="true"
          @pointerdown.prevent
          @click="scrollToEnd(true)"
        >
          <svg
            class="t3-message-list__chevron"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
          <span>Scroll to end</span>
        </button>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.t3-message-list__scroll {
  overscroll-behavior-y: contain;
  overflow-anchor: none;
  scrollbar-gutter: stable both-edges;
  outline: none;
}

.t3-message-list__lane {
  margin-inline: auto;
  width: 100%;
  min-width: 0;
  max-width: var(--chat-content-max-width, 48rem);
  padding-block: 0.75rem 1rem;
}

.t3-message-list__row-frame {
  min-width: 0;
  padding-inline: 0.25rem;
}

/* User messages sit in a right-aligned bubble, like the vendor's `bg-message` row. */
.t3-message-list__user-row {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 0.25rem;
}

.t3-message-list__user-bubble {
  min-width: 0;
  max-width: 80%;
  border-radius: 1rem;
  background: hsl(var(--muted));
  color: hsl(var(--foreground));
  padding: 0.75rem;
  font-size: 0.875rem;
  line-height: 1.625;
  overflow-wrap: anywhere;
  word-break: break-word;
}

/* Assistant replies fill the lane; markdown is handled by AIMessageContent. */
.t3-message-list__assistant-row {
  position: relative;
  min-width: 0;
  padding: 0.125rem 0.25rem;
}

.t3-message-list__caret {
  display: inline-block;
  width: 0.45em;
  height: 1em;
  margin-inline-start: 0.1em;
  vertical-align: text-bottom;
  border-radius: 1px;
  background: hsl(var(--foreground));
  animation: t3-caret-blink 1s steps(1, end) infinite;
}

@keyframes t3-caret-blink {
  0%,
  50% {
    opacity: 1;
  }
  50.01%,
  100% {
    opacity: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .t3-message-list__caret {
    animation: none;
  }
}

/* New blocks fade in once while a reply streams (mirrors vendor data-streaming). */
@media (prefers-reduced-motion: no-preference) {
  .t3-message-list__assistant-row[data-streaming] :deep(.ai-chat-markdown-block) {
    transition: opacity 600ms ease-out;
    @starting-style {
      opacity: 0;
    }
  }
}

/* Back-to-bottom (vendor ScrollToEndButton): glass pill above the scroll area. */
.t3-message-list__scroll-pill {
  pointer-events: none;
  position: absolute;
  inset-inline: 0;
  bottom: 0;
  z-index: 30;
  display: flex;
  justify-content: center;
  padding-block: 0.375rem;
}

.t3-message-list__scroll-pill button {
  pointer-events: auto;
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  border: 1px solid hsl(var(--border) / 0.8);
  border-radius: 9999px;
  background: hsl(var(--background) / 0.92);
  -webkit-backdrop-filter: blur(8px);
  backdrop-filter: blur(8px);
  padding: 0.35rem 0.75rem;
  font-size: 0.8125rem;
  font-weight: 500;
  line-height: 1.25rem;
  color: hsl(var(--foreground));
  box-shadow: 0 4px 16px hsl(var(--foreground) / 0.08);
  cursor: pointer;
}

.t3-message-list__scroll-pill button:hover {
  background: hsl(var(--accent));
}

.t3-message-list__chevron {
  width: 0.875rem;
  height: 0.875rem;
  flex: none;
}

.t3-scroll-pill-enter-active,
.t3-scroll-pill-leave-active {
  transition:
    opacity 150ms ease,
    transform 150ms ease;
}

.t3-scroll-pill-enter-from,
.t3-scroll-pill-leave-to {
  opacity: 0;
  transform: translateY(0.25rem);
}
</style>
