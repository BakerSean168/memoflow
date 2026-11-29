import { onBeforeUnmount, onMounted, ref } from 'vue';

/**
 * T3 Code folds a user message to `max-h-44` (11rem) and only offers the fold
 * when the unclipped body is at least twice that height, so revealing it always
 * at least doubles what was on screen.
 */
export const USER_MESSAGE_FOLDED_HEIGHT_REM = 11;
export const USER_MESSAGE_FADE_HEIGHT_REM = 1.75;

export function isTallEnoughToFold(contentHeightPx: number, rootFontSizePx = 16): boolean {
  if (!Number.isFinite(contentHeightPx) || contentHeightPx <= 0) return false;
  const remPx = Number.isFinite(rootFontSizePx) && rootFontSizePx > 0 ? rootFontSizePx : 16;
  return contentHeightPx >= USER_MESSAGE_FOLDED_HEIGHT_REM * 2 * remPx;
}

function rootFontSizePx(): number {
  if (typeof document === 'undefined') return 16;
  const size = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  return Number.isFinite(size) && size > 0 ? size : 16;
}

/** Measure the unclipped body and track later resizes (width changes reflow). */
export function useTallEnoughToFold(enabled: () => boolean) {
  const contentRef = ref<HTMLElement | null>(null);
  const tallEnough = ref(false);
  let observer: ResizeObserver | null = null;

  function measure(height: number) {
    tallEnough.value = enabled() && isTallEnoughToFold(height, rootFontSizePx());
  }

  onMounted(() => {
    const element = contentRef.value;
    if (!element || !enabled()) return;
    measure(element.offsetHeight);
    if (typeof ResizeObserver === 'undefined') return;
    observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      measure(entry?.borderBoxSize[0]?.blockSize ?? element.offsetHeight);
    });
    observer.observe(element);
  });

  onBeforeUnmount(() => {
    observer?.disconnect();
    observer = null;
  });

  return { contentRef, tallEnough };
}
