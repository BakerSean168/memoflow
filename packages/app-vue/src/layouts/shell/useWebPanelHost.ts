import {
  computed,
  inject,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  watch,
  type InjectionKey,
} from 'vue';
import { useRoute } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { toast } from 'vue-sonner';
import {
  SystemChannels,
  WebPanelChannels,
  type WebPanelBounds,
  type WebPanelErrorCode,
  type WebPanelNotice,
  type WebPanelQuote,
  type WebPanelState,
} from '@memoflow/desktop-contracts';
import type { WebPanelOpenDetail, WebPanelSource } from '@memoflow/ui-host-contracts';
import { WEB_PANEL_EXTERNAL_EVENT, WEB_PANEL_OPEN_EVENT } from '@memoflow/ui-host-contracts';
import {
  DESKTOP_ACCESS_SNAPSHOT_KEY,
  DESKTOP_BRIDGE_KEY,
  REPOSITORY_SERVICE_KEY,
  TASK_SERVICE_KEY,
} from '../../di/keys';
import {
  appendQuoteToMarkdown,
  appendQuoteToTaskDescription,
  formatWebPanelQuote,
} from './web-panel-quote';

export interface WebPanelNoteTarget {
  relativePath: string;
  title: string;
  documentId: string | null;
}

export type WebPanelQuoteTarget =
  | { kind: 'task'; id: string }
  | { kind: 'note'; relativePath: string; title?: string };

export interface WebPanelUiState {
  url: string | null;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  status: WebPanelState['status'];
  error: WebPanelErrorCode | null;
}

export interface WebPanelQuoteDraft {
  url: string;
  title: string;
  selection: string;
}

export interface WebPanelSaveResult {
  kind: 'success' | 'error';
  message: string;
}

interface IpcFailureLike {
  code?: string;
  message?: string;
  context?: Record<string, unknown>;
}

type IpcResult<T> = { ok: true; data: T } | { ok: false; error: IpcFailureLike };

interface FocusSnapshot {
  element: HTMLElement;
  start?: number;
  end?: number;
  ranges?: Range[];
}

const ERROR_CODES = new Set<WebPanelErrorCode>([
  'invalid-url',
  'blocked-protocol',
  'blocked-credentials',
  'blocked-local',
  'blocked-private',
  'blocked-port',
  'blocked-dns',
  'offline',
  'timeout',
  'certificate',
  'crashed',
  'http-error',
  'embed-denied',
  'profile-changed',
  'session-unavailable',
]);

function initialUiState(): WebPanelUiState {
  return {
    url: null,
    title: '',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    status: 'closed',
    error: null,
  };
}

function failureReason(error: IpcFailureLike): WebPanelErrorCode {
  const reason = error.context?.reason;
  if (typeof reason === 'string' && ERROR_CODES.has(reason as WebPanelErrorCode))
    return reason as WebPanelErrorCode;
  if (error.code === 'PROFILE_CHANGED') return 'profile-changed';
  return 'embed-denied';
}

/**
 * Shell-owned controller for the isolated side web panel (#1945).
 *
 * Keeps UI state, quote targets and editor focus restoration in the renderer,
 * delegates all page/session authority to the main process, and turns link
 * actions from task/note packages into window-owned panel/system opens.
 */
export function useWebPanelHost() {
  const bridge = inject(DESKTOP_BRIDGE_KEY, null);
  const access = inject(DESKTOP_ACCESS_SNAPSHOT_KEY, null);
  const tasks = inject(TASK_SERVICE_KEY, null);
  const repository = inject(REPOSITORY_SERVICE_KEY, null);
  const route = useRoute();
  const { t } = useI18n();

  const profile = computed(() =>
    access?.value?.unlockState === 'UNLOCKED' ? access.value.profile?.profileId : undefined,
  );
  const open = ref(false);
  const targetUrl = ref<string | null>(null);
  const source = ref<WebPanelSource | undefined>();
  const bounds = ref<WebPanelBounds | null>(null);
  const state = reactive<WebPanelUiState>(initialUiState());
  const quoteDraft = ref<WebPanelQuoteDraft | null>(null);
  const savingQuote = ref(false);
  const saveResult = ref<WebPanelSaveResult | null>(null);
  const taskTarget = ref<{ id: string; title: string } | null>(null);
  const noteTargets = ref<WebPanelNoteTarget[]>([]);
  const loadingTargets = ref(false);

  let focusSnapshot: FocusSnapshot | null = null;
  let seq = 0;
  let openedFor: { profileId: string; url: string } | null = null;
  let lastLayoutKey = '';
  let stopState: (() => void) | undefined;

  async function invoke<T>(channel: string, payload: unknown): Promise<IpcResult<T>> {
    if (!bridge) return { ok: false, error: { code: 'UNAVAILABLE' } };
    try {
      return (await bridge.invoke(channel, payload)) as IpcResult<T>;
    } catch (error) {
      return {
        ok: false,
        error: { code: 'IPC_FAILED', message: error instanceof Error ? error.message : '' },
      };
    }
  }

  function captureEditorFocus(): void {
    if (typeof document === 'undefined') return;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) {
      focusSnapshot = null;
      return;
    }
    if (active.closest('[data-testid="shell-web-panel-host"]')) return;
    const snapshot: FocusSnapshot = { element: active };
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
      snapshot.start = active.selectionStart ?? undefined;
      snapshot.end = active.selectionEnd ?? undefined;
    } else {
      const selection = window.getSelection();
      if (selection && selection.rangeCount > 0) {
        snapshot.ranges = Array.from({ length: selection.rangeCount }, (_, index) =>
          selection.getRangeAt(index).cloneRange(),
        );
      }
    }
    focusSnapshot = snapshot;
  }

  function restoreEditorFocus(): void {
    const snapshot = focusSnapshot;
    focusSnapshot = null;
    if (!snapshot) return;
    const restore = () => {
      let element = snapshot.element;
      if (!element.isConnected) {
        const testId = element.getAttribute('data-testid');
        if (!testId) return;
        const replacement = document.querySelector<HTMLElement>(
          `[data-testid="${CSS.escape(testId)}"]`,
        );
        if (!replacement) return;
        element = replacement;
      }
      try {
        element.focus({ preventScroll: true });
        if (
          (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) &&
          snapshot.start !== undefined &&
          snapshot.end !== undefined
        ) {
          element.setSelectionRange(snapshot.start, snapshot.end);
        } else if (snapshot.ranges && typeof window.getSelection === 'function') {
          const selection = window.getSelection();
          selection?.removeAllRanges();
          for (const range of snapshot.ranges) selection?.addRange(range);
        }
      } catch {
        /* The original editor may have unmounted while the panel was open. */
      }
    };
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(restore);
    } else {
      restore();
    }
  }

  function resetLocal(): void {
    open.value = false;
    targetUrl.value = null;
    source.value = undefined;
    bounds.value = null;
    quoteDraft.value = null;
    saveResult.value = null;
    taskTarget.value = null;
    noteTargets.value = [];
    loadingTargets.value = false;
    Object.assign(state, initialUiState());
    openedFor = null;
    lastLayoutKey = '';
  }

  function applyState(next: WebPanelState): void {
    state.url = next.url;
    state.title = next.title;
    state.loading = next.loading;
    state.canGoBack = next.canGoBack;
    state.canGoForward = next.canGoForward;
    state.status = next.status;
    state.error = next.error;
  }

  function showNotice(notice: WebPanelNotice | null): void {
    if (!notice) return;
    const keys: Record<WebPanelNotice['code'], string> = {
      'popup-blocked': 'shell.webPanel.notice.popupBlocked',
      'download-blocked': 'shell.webPanel.notice.downloadBlocked',
      'permission-denied': 'shell.webPanel.notice.permissionDenied',
      'navigation-blocked': 'shell.webPanel.notice.navigationBlocked',
    };
    toast.info(t(keys[notice.code]));
  }

  function handleStateEvent(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const next = raw as WebPanelState;
    if (!profile.value || next.profileId !== profile.value) return;
    if (next.status === 'closed') {
      if (open.value) {
        resetLocal();
        restoreEditorFocus();
      }
      return;
    }
    if (!open.value) return;
    applyState(next);
    if (next.notice) showNotice(next.notice);
  }

  async function openUrl(url: string, nextSource?: WebPanelSource): Promise<void> {
    if (!bridge || !profile.value) {
      await openSystemUrl(url);
      return;
    }
    captureEditorFocus();
    quoteDraft.value = null;
    saveResult.value = null;
    taskTarget.value = null;
    noteTargets.value = [];
    openedFor = null;
    lastLayoutKey = '';
    targetUrl.value = url;
    source.value = nextSource;
    Object.assign(state, initialUiState(), { status: 'empty' as const });
    open.value = true;
    seq++;
    syncView();
  }

  function syncView(): void {
    if (!open.value || !profile.value || !targetUrl.value) return;
    const profileId = profile.value;
    const url = targetUrl.value;
    const currentBounds = quoteDraft.value ? null : bounds.value;
    if (!openedFor || openedFor.profileId !== profileId || openedFor.url !== url) {
      if (!currentBounds || quoteDraft.value) return;
      openedFor = { profileId, url };
      lastLayoutKey = JSON.stringify(currentBounds);
      const current = ++seq;
      void invoke<WebPanelState>(WebPanelChannels.OPEN, {
        profileId,
        url,
        bounds: currentBounds,
      }).then((result) => {
        if (current !== seq || !open.value) return;
        if (result.ok) {
          applyState(result.data);
          return;
        }
        state.url = null;
        state.title = '';
        state.loading = false;
        state.canGoBack = false;
        state.canGoForward = false;
        state.status = 'error';
        state.error = failureReason(result.error);
        const reason = state.error;
        toast.error(
          reason === 'profile-changed'
            ? t('shell.webPanel.error.profileChanged')
            : t('shell.webPanel.error.openBlocked'),
        );
      });
      return;
    }
    if (!currentBounds) {
      if (lastLayoutKey !== 'null') {
        lastLayoutKey = 'null';
        void invoke(WebPanelChannels.LAYOUT, { profileId, bounds: null });
      }
      return;
    }
    const key = JSON.stringify(currentBounds);
    if (key === lastLayoutKey) return;
    lastLayoutKey = key;
    void invoke<WebPanelState | null>(WebPanelChannels.LAYOUT, {
      profileId,
      bounds: currentBounds,
    }).then((result) => {
      if (result.ok && result.data && open.value) applyState(result.data);
    });
  }

  function setSurfaceBounds(next: WebPanelBounds | null): void {
    bounds.value = next;
    syncView();
  }

  async function close(): Promise<void> {
    const profileId = profile.value;
    const wasOpen = open.value;
    resetLocal();
    seq++;
    if (profileId && bridge && wasOpen) {
      await invoke(WebPanelChannels.CLOSE, { profileId });
    }
    restoreEditorFocus();
  }

  async function navigate(action: 'back' | 'forward' | 'reload'): Promise<void> {
    const profileId = profile.value;
    if (!profileId || !bridge) return;
    const result = await invoke<WebPanelState>(WebPanelChannels.NAVIGATE, {
      profileId,
      action,
    });
    if (result.ok) {
      applyState(result.data);
      if (result.data.notice) showNotice(result.data.notice);
    }
  }

  async function loadTargets(): Promise<void> {
    const taskId =
      route.name === 'task-detail' && typeof route.params.id === 'string' ? route.params.id : null;
    loadingTargets.value = true;
    try {
      if (taskId && tasks) {
        const plan = await tasks.getPlan(taskId);
        taskTarget.value = plan.ok
          ? { id: taskId, title: plan.data.name }
          : { id: taskId, title: taskId };
      } else {
        taskTarget.value = null;
      }
      if (!repository) {
        noteTargets.value = [];
        return;
      }
      const binding = await repository.getLocalVaultBinding();
      if (!binding.ok || !binding.data || binding.data.health.state !== 'Available') {
        noteTargets.value = [];
        return;
      }
      const notes = await repository.listKnowledgeNotes({ limit: 100 });
      if (!notes.ok) {
        noteTargets.value = [];
        return;
      }
      noteTargets.value = notes.data.items.map((item) => ({
        relativePath: item.relativePath,
        title: item.title,
        documentId: item.documentId,
      }));
    } finally {
      loadingTargets.value = false;
    }
  }

  async function startQuote(): Promise<void> {
    const profileId = profile.value;
    if (!profileId || !bridge) return;
    const result = await invoke<WebPanelQuote>(WebPanelChannels.QUOTE, { profileId });
    if (!result.ok) {
      toast.error(t('shell.webPanel.quote.readFailed'));
      return;
    }
    if (!result.data.selection.trim()) {
      toast.info(t('shell.webPanel.quote.emptySelection'));
      return;
    }
    quoteDraft.value = { ...result.data };
    saveResult.value = null;
    void loadTargets();
  }

  function cancelQuote(): void {
    quoteDraft.value = null;
    saveResult.value = null;
  }

  async function saveQuote(target: WebPanelQuoteTarget): Promise<void> {
    const draft = quoteDraft.value;
    if (!draft || savingQuote.value) return;
    savingQuote.value = true;
    saveResult.value = null;
    try {
      const quote = formatWebPanelQuote({
        selection: draft.selection,
        title: draft.title,
        url: draft.url,
        sourceLabel: t('shell.webPanel.sourceLabel'),
      });
      if (target.kind === 'task') {
        if (!tasks) throw new Error(t('shell.webPanel.quote.saveFailed'));
        const plan = await tasks.getPlan(target.id);
        if (!plan.ok) throw new Error(plan.error.message || t('shell.webPanel.quote.saveFailed'));
        const description = appendQuoteToTaskDescription(plan.data.description, quote);
        if (description === null) {
          throw new Error(t('shell.webPanel.quote.tooLong'));
        }
        const updated = await tasks.updatePlan(target.id, { description });
        if (!updated.ok) {
          throw new Error(updated.error.message || t('shell.webPanel.quote.saveFailed'));
        }
        const message = t('shell.webPanel.quote.savedTask', { title: plan.data.name });
        saveResult.value = { kind: 'success', message };
        toast.success(message);
        return;
      }
      if (!repository) throw new Error(t('shell.webPanel.quote.saveFailed'));
      const binding = await repository.getLocalVaultBinding();
      if (!binding.ok || !binding.data || binding.data.health.state !== 'Available') {
        throw new Error(t('shell.webPanel.quote.noWritableNote'));
      }
      const note = await repository.readLocalVaultNote({ relativePath: target.relativePath });
      if (!note.ok) throw new Error(note.error.message || t('shell.webPanel.quote.saveFailed'));
      const contentMarkdown = appendQuoteToMarkdown(note.data.contentMarkdown, quote);
      const requestId =
        typeof crypto !== 'undefined' && 'randomUUID' in crypto
          ? crypto.randomUUID()
          : `web-quote-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const written = await repository.writeLocalVaultNote({
        operation: 'update',
        expectedBindingId: binding.data.binding.id,
        relativePath: target.relativePath,
        contentMarkdown,
        requestId,
        expectedContentHash: note.data.contentHash,
        expectedDocumentId: note.data.knowledgeDocumentId,
      });
      if (!written.ok) {
        throw new Error(written.error.message || t('shell.webPanel.quote.saveFailed'));
      }
      const message = t('shell.webPanel.quote.savedNote', {
        title: target.title || note.data.title,
      });
      saveResult.value = { kind: 'success', message };
      toast.success(message);
    } catch (error) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : t('shell.webPanel.quote.saveFailed');
      saveResult.value = { kind: 'error', message };
      toast.error(message);
    } finally {
      savingQuote.value = false;
    }
  }

  async function openPanelInSystemBrowser(): Promise<void> {
    const profileId = profile.value;
    const url = state.url ?? targetUrl.value;
    if (!profileId || !bridge || !url) return;
    const result = await invoke(WebPanelChannels.OPEN_EXTERNAL, { profileId, url });
    if (!result.ok) toast.error(t('shell.webPanel.error.externalFailed'));
  }

  async function openSystemUrl(url: string): Promise<void> {
    if (bridge) {
      const result = await invoke(SystemChannels.OPEN_EXTERNAL_URL, { url });
      if (!result.ok) toast.error(t('shell.webPanel.error.externalFailed'));
      return;
    }
    if (typeof window !== 'undefined') window.open(url, '_blank', 'noopener,noreferrer');
  }

  function handleOpenEvent(event: Event): void {
    const detail = (event as CustomEvent<WebPanelOpenDetail>).detail;
    if (!detail || typeof detail.url !== 'string' || !detail.url) return;
    if (!bridge || !profile.value) {
      void openSystemUrl(detail.url);
      return;
    }
    void openUrl(detail.url, detail.source);
  }

  function handleExternalEvent(event: Event): void {
    const detail = (event as CustomEvent<{ url?: string }>).detail;
    if (!detail || typeof detail.url !== 'string' || !detail.url) return;
    void openSystemUrl(detail.url);
  }

  watch(profile, (next, previous) => {
    if (previous !== undefined && next !== previous) {
      resetLocal();
      restoreEditorFocus();
    }
  });

  onMounted(() => {
    if (typeof window !== 'undefined') {
      window.addEventListener(WEB_PANEL_OPEN_EVENT, handleOpenEvent);
      window.addEventListener(WEB_PANEL_EXTERNAL_EVENT, handleExternalEvent);
    }
    stopState = bridge?.on(WebPanelChannels.STATE, handleStateEvent);
  });

  onBeforeUnmount(() => {
    if (typeof window !== 'undefined') {
      window.removeEventListener(WEB_PANEL_OPEN_EVENT, handleOpenEvent);
      window.removeEventListener(WEB_PANEL_EXTERNAL_EVENT, handleExternalEvent);
    }
    stopState?.();
    stopState = undefined;
    const profileId = profile.value;
    if (open.value && profileId && bridge) {
      void invoke(WebPanelChannels.CLOSE, { profileId });
    }
    resetLocal();
  });

  return {
    open,
    targetUrl,
    source,
    state,
    quoteDraft,
    savingQuote,
    saveResult,
    taskTarget,
    noteTargets,
    loadingTargets,
    profile,
    setSurfaceBounds,
    openUrl,
    close,
    navigate,
    startQuote,
    cancelQuote,
    saveQuote,
    openPanelInSystemBrowser,
    openSystemUrl,
  };
}

export type WebPanelHost = ReturnType<typeof useWebPanelHost>;
export const WEB_PANEL_HOST_KEY: InjectionKey<WebPanelHost> = Symbol('WebPanelHost');
