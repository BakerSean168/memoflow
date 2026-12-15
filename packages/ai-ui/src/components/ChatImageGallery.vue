<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@memoflow/ui-vue-shadcn/components/ui/button';

import ZoomableImage from './ZoomableImage.vue';

interface GalleryImage {
  src: string;
  alt: string;
}

const props = defineProps<{ images: GalleryImage[]; startIndex: number }>();
const emit = defineEmits<{ close: [] }>();

const viewer = ref<InstanceType<typeof ZoomableImage>>();
const { t } = useI18n();
const index = ref(Math.min(Math.max(props.startIndex, 0), Math.max(props.images.length - 1, 0)));

const current = computed(() => props.images[index.value]);
const hasMultiple = computed(() => props.images.length > 1);

function showPrevious() {
  index.value = (index.value - 1 + props.images.length) % props.images.length;
}

function showNext() {
  index.value = (index.value + 1) % props.images.length;
}

// T3 ExpandedImageDialog: a press crossing image/control boundaries is not a
// backdrop click. MemoFlow's full-size toolbar and stage cover the backdrop.
const backdropPress = ref(false);
function isBackdrop(event: MouseEvent) {
  return (
    event.target instanceof Element &&
    !event.target.closest('button, [role="region"], .ai-chat-gallery-counter')
  );
}
function onBackdropClick(event: MouseEvent) {
  const close = backdropPress.value && isBackdrop(event);
  backdropPress.value = false;
  if (close) emit('close');
}

function onKeydown(event: KeyboardEvent) {
  if (event.defaultPrevented || event.isComposing || event.metaKey || event.altKey || event.ctrlKey)
    return;
  if (viewer.value?.pan(event.key)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (event.key === 'Escape') emit('close');
  else if (event.key === 'ArrowLeft' && hasMultiple.value) showPrevious();
  else if (event.key === 'ArrowRight' && hasMultiple.value) showNext();
  else return;
  event.preventDefault();
  event.stopPropagation();
}

onMounted(() => window.addEventListener('keydown', onKeydown));
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <Teleport to="body">
    <div
      class="ai-chat-gallery"
      data-testid="ai-chat-image-gallery"
      role="dialog"
      aria-modal="true"
      :aria-label="t('aiAssistant.chatPage.message.imagePreview')"
      @pointerdown="backdropPress = $event.button === 0 && isBackdrop($event)"
      @pointerup="backdropPress = backdropPress && isBackdrop($event)"
      @pointercancel="backdropPress = false"
      @click="onBackdropClick"
    >
      <div class="ai-chat-gallery-toolbar">
        <span v-if="hasMultiple" class="ai-chat-gallery-counter">
          {{ index + 1 }} / {{ images.length }}
        </span>
        <Button
          type="button"
          variant="secondary"
          size="icon"
          class="ai-chat-gallery-button"
          :aria-label="t('aiAssistant.chatPage.message.closeImage')"
          :title="t('aiAssistant.chatPage.message.closeImage')"
          @click="emit('close')"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </Button>
      </div>
      <div class="ai-chat-gallery-stage">
        <Button
          v-if="hasMultiple"
          type="button"
          variant="secondary"
          size="icon"
          class="ai-chat-gallery-button ai-chat-gallery-previous"
          :aria-label="t('aiAssistant.chatPage.message.previousImage')"
          :title="t('aiAssistant.chatPage.message.previousImage')"
          @click.stop="showPrevious"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m15 18-6-6 6-6" />
          </svg>
        </Button>
        <ZoomableImage
          v-if="current"
          ref="viewer"
          :key="index"
          :src="current.src"
          :alt="current.alt"
        />
        <Button
          v-if="hasMultiple"
          type="button"
          variant="secondary"
          size="icon"
          class="ai-chat-gallery-button ai-chat-gallery-next"
          :aria-label="t('aiAssistant.chatPage.message.nextImage')"
          :title="t('aiAssistant.chatPage.message.nextImage')"
          @click.stop="showNext"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d="m9 18 6-6-6-6" />
          </svg>
        </Button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.ai-chat-gallery {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  flex-direction: column;
  background: hsl(var(--background) / 0.92);
  backdrop-filter: blur(4px);
}

.ai-chat-gallery-toolbar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.5rem;
  padding: 0.75rem;
}

.ai-chat-gallery-counter {
  color: hsl(var(--muted-foreground));
  font-size: 0.75rem;
}

.ai-chat-gallery-stage {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: center;
  gap: 0.5rem;
  min-height: 0;
  padding: 0 0.75rem 1.25rem;
}

.ai-chat-gallery-button {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 2.25rem;
  height: 2.25rem;
  border-radius: 9999px;
  background: hsl(var(--card));
  color: hsl(var(--foreground));
  box-shadow: 0 1px 3px hsl(var(--foreground) / 0.15);
  transition: background-color 120ms ease;
}

.ai-chat-gallery-button:hover {
  background: hsl(var(--accent));
}

.ai-chat-gallery-button svg {
  width: 1rem;
  height: 1rem;
}
</style>
