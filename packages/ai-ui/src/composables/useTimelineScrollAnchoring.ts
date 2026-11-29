/**
 * Adapted from T3 Code preserveReadingPosition.ts, MessagesTimeline.tsx and
 * timelineScrollAnchoring.ts at 0b42e2e2febf51627d6c150be686c02d26ef2739.
 * Copyright (c) 2026 T3 Tools Inc. MIT; see THIRD_PARTY_NOTICES.md.
 */
import { nextTick, onBeforeUnmount, ref, watch, type Ref } from 'vue';

/** A newly started turn keeps its user message this far below the viewport top. */
export const TIMELINE_ANCHOR_OFFSET = 24;

/** Reveal only what fits below a disclosure without losing its header. */
export function resolveDisclosureRevealScrollDelta(
  rowTop: number,
  rowBottom: number,
  viewportTop: number,
  viewportBottom: number,
) {
  return Math.max(0, Math.min(rowBottom - viewportBottom, rowTop - viewportTop - 24));
}

type Position = { rowId?: string; offset: number; scrollTop: number; atEnd: boolean };
const controllers = new WeakMap<HTMLElement, { disclose: (change: () => void) => void }>();

/** Disclosures use the same owner as stream/resize corrections. */
export function preserveTimelineDisclosure(viewport: HTMLElement | null, change: () => void) {
  const controller = viewport && controllers.get(viewport);
  if (controller) controller.disclose(change);
  else change();
}

export function useTimelineScrollAnchoring(
  viewport: Ref<HTMLElement | null>,
  conversationId: Ref<string>,
  content: Ref<unknown>,
) {
  // Session-local and bounded: never restore another mounted chat surface's position.
  const positions = new Map<string, Position>();
  /** Reactive mirror of `following` for the scroll-to-end affordance. */
  const isFollowing = ref(true);
  /** Items appended while the reader is away from the end. */
  const unseenCount = ref(0);
  let following = true;
  let restoring = false;
  /** Newly started turn whose user message stays pinned near the viewport top. */
  let anchorRowId: string | null = null;
  let contentLength = Array.isArray(content.value) ? content.value.length : 0;
  let awaitingContent: unknown;
  let position: Position | undefined;
  let textAnchor: { range: Range; top: number } | undefined;
  let stop: (() => void) | undefined;
  let generation = 0;
  let frame: number | undefined;
  let lastScrollTop = 0;
  const nearEnd = (el: HTMLElement) => el.scrollHeight - el.clientHeight - el.scrollTop <= 96;
  const rows = (el: HTMLElement) =>
    Array.from(el.querySelectorAll<HTMLElement>('[data-scroll-row]'));

  function setFollowing(value: boolean) {
    if (following === value) return;
    following = value;
    isFollowing.value = value;
    // Returning to the live end clears the new-message summary.
    if (value) unseenCount.value = 0;
  }

  function anchorElement(el: HTMLElement): HTMLElement | undefined {
    return anchorRowId ? rows(el).find((row) => row.dataset.scrollRow === anchorRowId) : undefined;
  }

  /** Pins the anchored turn's user message just below the viewport top. */
  function clearAnchor() {
    anchorRowId = null;
    const spacer = viewport.value?.querySelector<HTMLElement>('[data-timeline-anchor-space]');
    if (spacer) spacer.style.height = '0px';
  }

  function positionAnchor(el: HTMLElement): boolean {
    const row = anchorElement(el);
    if (!row) return false;
    const delta =
      row.getBoundingClientRect().top - el.getBoundingClientRect().top - TIMELINE_ANCHOR_OFFSET;
    const spacer = el.querySelector<HTMLElement>('[data-timeline-anchor-space]');
    if (spacer) {
      const oldHeight = parseFloat(spacer.style.height) || 0;
      const required = Math.max(
        0,
        el.scrollTop + delta + el.clientHeight - (el.scrollHeight - oldHeight),
      );
      if (Math.abs(required - oldHeight) > 0.5) spacer.style.height = `${required}px`;
    }
    if (Math.abs(delta) > 0.5) el.scrollTop += delta;
    return true;
  }

  /** T3 releases a new-turn anchor once the run shows tool work. */
  function contentStartedWork(value: unknown): boolean {
    if (!Array.isArray(value)) return false;
    const anchorIndex = value.findIndex(
      (item) => item && typeof item === 'object' && item.id === anchorRowId,
    );
    return value.slice(anchorIndex + 1).some((item) => {
      if (!item || typeof item !== 'object') return false;
      const candidate = item as {
        status?: string;
        toolActivity?: unknown;
        toolActivities?: unknown[];
        nativeRequests?: unknown[];
        nativeActivity?: unknown;
        nativeActivities?: unknown[];
        approvals?: unknown[];
        askUserRequests?: unknown[];
      };
      return (
        (candidate.status !== undefined && candidate.status !== 'generating') ||
        Boolean(
          candidate.toolActivity ||
          candidate.toolActivities?.length ||
          candidate.nativeRequests?.length ||
          candidate.nativeActivity ||
          candidate.nativeActivities?.length ||
          candidate.approvals?.length ||
          candidate.askUserRequests?.length,
        )
      );
    });
  }

  function capture() {
    const el = viewport.value;
    if (!el || restoring || (awaitingContent !== undefined && content.value === awaitingContent))
      return;
    const box = el.getBoundingClientRect();
    const row = rows(el).find((row) => row.getBoundingClientRect().bottom > box.top);
    position = {
      rowId: row?.dataset.scrollRow,
      offset: row ? row.getBoundingClientRect().top - box.top : 0,
      scrollTop: el.scrollTop,
      atEnd: following,
    };
    lastScrollTop = el.scrollTop;
    textAnchor = undefined;
    if (following || el.scrollTop === 0) return;
    // Capture a visible text line, rather than the start of a long paragraph.
    const doc = el.ownerDocument;
    const caretDoc = doc as Document & {
      caretPositionFromPoint?: (
        x: number,
        y: number,
      ) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
    };
    for (let inset = Math.min(24, box.height / 2); inset < Math.min(64, box.height); inset += 8) {
      const x = box.left + box.width / 2;
      const y = box.top + inset;
      const caret = caretDoc.caretPositionFromPoint?.(x, y);
      const range = doc.createRange();
      if (caret) range.setStart(caret.offsetNode, caret.offset);
      else {
        const fallback = caretDoc.caretRangeFromPoint?.(x, y);
        if (!fallback) continue;
        range.setStart(fallback.startContainer, fallback.startOffset);
      }
      range.collapse(true);
      if (!el.contains(range.startContainer) || range.startContainer.nodeType !== Node.TEXT_NODE)
        continue;
      const top = range.getBoundingClientRect().top - box.top;
      if (top >= 0 && top < el.clientHeight) {
        textAnchor = { range, top };
        break;
      }
    }
  }

  function remember(key = conversationId.value) {
    if (!position || !key) return;
    positions.delete(key);
    positions.set(key, { ...position, atEnd: following });
    if (positions.size > 100) positions.delete(positions.keys().next().value!);
  }

  function correct() {
    const el = viewport.value;
    if (!el || restoring || (awaitingContent !== undefined && content.value === awaitingContent))
      return;
    awaitingContent = undefined;
    if (anchorRowId !== null && contentStartedWork(content.value)) clearAnchor();
    if (!following && position?.rowId && !rows(el).length) return;
    if (following) {
      // A new turn pins its user message near the top until tool work begins.
      const anchored = anchorRowId !== null;
      if (anchored && !positionAnchor(el)) {
        capture();
        remember();
        return;
      }
      if (!anchored) el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    } else if (textAnchor && el.contains(textAnchor.range.startContainer)) {
      const delta =
        textAnchor.range.getBoundingClientRect().top -
        el.getBoundingClientRect().top -
        textAnchor.top;
      if (Math.abs(delta) > 0.5) el.scrollTop += delta;
    } else if (position) {
      const row = rows(el).find((row) => row.dataset.scrollRow === position?.rowId);
      el.scrollTop = row
        ? el.scrollTop +
          row.getBoundingClientRect().top -
          el.getBoundingClientRect().top -
          position.offset
        : position.scrollTop;
    }
    capture();
    remember();
  }

  const stopViewport = watch(
    viewport,
    (el) => {
      stop?.();
      if (!el) return;
      following = position?.atEnd ?? true;
      isFollowing.value = following;
      capture();
      const scroll = () => {
        if (restoring || (awaitingContent !== undefined && content.value === awaitingContent))
          return;
        // A new-turn anchor owns the position until the reader takes over or the
        // end is reached; its own corrective scroll must not release follow.
        if (anchorRowId !== null && following) {
          capture();
          remember();
          return;
        }
        // Corrective scrolls do not re-arm follow after a disclosure or resize.
        const delta = el.scrollTop - lastScrollTop;
        if (delta < -0.5) setFollowing(false);
        else if (delta > 0.5) setFollowing(nearEnd(el));
        capture();
        remember();
      };
      const interrupt = (event: Event) => {
        const upward = event instanceof WheelEvent ? event.deltaY < 0 : true;
        if (upward) {
          setFollowing(false);
          clearAnchor();
        }
        textAnchor = undefined;
        if (frame !== undefined) cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          frame = undefined;
          capture();
          remember();
        });
        remember();
      };
      const keydown = (event: KeyboardEvent) => {
        if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) interrupt(event);
      };
      const resize =
        typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(correct);
      resize?.observe(el);
      const lane = el.querySelector('[role="log"]') ?? el.firstElementChild;
      if (lane) resize?.observe(lane);
      let disclosure: HTMLElement | null = null;
      const click = (event: Event) => {
        disclosure =
          event.target instanceof Element
            ? event.target.closest<HTMLElement>('button[aria-expanded]')
            : null;
      };
      el.addEventListener('click', click, true);
      el.addEventListener('scroll', scroll, { passive: true });
      el.addEventListener('wheel', interrupt, { passive: true });
      el.addEventListener('touchmove', interrupt, { passive: true });
      el.addEventListener('keydown', keydown);
      el.addEventListener('load', correct, true);
      controllers.set(el, {
        disclose(change) {
          capture();
          // A live turn already following the end keeps following it.
          const live = el.querySelector('[data-streaming="true"]');
          if (!live) {
            setFollowing(false);
            clearAnchor();
          }
          change();
          const current = generation;
          const trigger = disclosure;
          const triggerTop = trigger?.getBoundingClientRect().top;
          void nextTick(() => {
            if (current !== generation) return;
            correct();
            if (!following && trigger?.isConnected && triggerTop !== undefined) {
              el.scrollTop += trigger.getBoundingClientRect().top - triggerTop;
              if (trigger.getAttribute('aria-expanded') === 'true') {
                const bounds = trigger
                  .closest('[data-testid="ai-agent-activity"]')
                  ?.getBoundingClientRect();
                const box = el.getBoundingClientRect();
                if (bounds)
                  el.scrollTop += resolveDisclosureRevealScrollDelta(
                    trigger.getBoundingClientRect().top,
                    bounds.bottom,
                    box.top,
                    box.bottom -
                      (el
                        .querySelector<HTMLElement>('[data-testid="ai-timeline-composer-inset"]')
                        ?.getBoundingClientRect().height ?? 0),
                  );
              }
              capture();
              remember();
            }
          });
        },
      });
      stop = () => {
        resize?.disconnect();
        el.removeEventListener('click', click, true);
        controllers.delete(el);
        el.removeEventListener('scroll', scroll);
        el.removeEventListener('wheel', interrupt);
        el.removeEventListener('touchmove', interrupt);
        el.removeEventListener('keydown', keydown);
        el.removeEventListener('load', correct, true);
        if (frame !== undefined) cancelAnimationFrame(frame);
      };
    },
    { flush: 'post' },
  );

  const stopConversation = watch(
    conversationId,
    (_id, previous) => {
      remember(previous);
      generation++;
      restoring = true;
      // The selected ID changes before asynchronous history replaces the old transcript.
      awaitingContent =
        previous && Array.isArray(content.value) && content.value.length
          ? content.value
          : undefined;
      textAnchor = undefined;
      clearAnchor();
      unseenCount.value = 0;
      contentLength = Array.isArray(content.value) ? content.value.length : 0;
      const saved = positions.get(conversationId.value);
      setFollowing(saved?.atEnd ?? true);
      position = saved;
      const current = generation;
      void nextTick(() => {
        if (current !== generation) return;
        restoring = false;
        correct();
      });
    },
    { flush: 'sync' },
  );
  const stopContent = watch(
    content,
    (value) => {
      const nextLength = Array.isArray(value) ? value.length : 0;
      if (!restoring && awaitingContent === undefined && nextLength > contentLength && !following)
        unseenCount.value += nextLength - contentLength;
      contentLength = nextLength;
      correct();
    },
    { deep: true, flush: 'post' },
  );

  /** Pins a just-sent user message near the top, as T3 does for a new turn. */
  function anchorRow(rowId: string) {
    if (!following) return;
    anchorRowId = rowId;
    setFollowing(true);
    const current = generation;
    void nextTick(() => {
      if (current !== generation || anchorRowId !== rowId) return;
      const el = viewport.value;
      if (!el) return;
      positionAnchor(el);
      capture();
      remember();
    });
  }

  function scrollToEnd(options?: { streaming?: boolean; force?: boolean }) {
    const current = generation;
    void nextTick(() => {
      if (
        current !== generation ||
        restoring ||
        (awaitingContent !== undefined && content.value === awaitingContent)
      )
        return;
      const el = viewport.value;
      if (!el || (!following && !options?.force)) return;
      if (anchorRowId && !options?.force) {
        correct();
        return;
      }
      clearAnchor();
      setFollowing(true);
      // Immediate writes avoid smooth-scroll events fighting a streaming resize.
      el.scrollTo({ top: el.scrollHeight, behavior: 'auto' });
      capture();
      remember();
    });
  }

  onBeforeUnmount(() => {
    generation++;
    stop?.();
    stopViewport();
    stopConversation();
    stopContent();
  });
  return { scrollToEnd, anchorRow, isFollowing, unseenCount };
}
