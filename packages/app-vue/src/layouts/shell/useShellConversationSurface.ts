/**
 * AppShell conversation surface（#1677 AppShell-2 shell-conversation-surface）
 *
 * 从 AppShell 抽出的会话侧栏数据面：消费 AIChatView defineExpose 的会话状态，
 * 派生今天 / 近 7 天 / 更早分组、已归档投影，并把侧栏的会话生命周期动作
 * （选择、新建、归档/恢复、批量动作、归档分页与标题搜索）转发回常驻实例。
 *
 * 纯结构拆分：组合式不注册生命周期、不新增弹窗或提示；AppShell 仍持有
 * AIChatView ref、AIWorkspacePane ref 与 overlay 状态，交互与视觉不变。
 */
import type { Ref } from 'vue';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ConversationAttentionMap } from '@memoflow/ai-ui/composables/useConversationAttention';
import type { ConversationSummary } from '@memoflow/ai-ui/composables/types';
import { getProductTime } from '../../shared/utils/product-time';

/** 侧栏单行的最小投影（分组条目）。 */
export interface ShellConversationEntry {
  id: string;
  title: string;
}

/** 侧栏分组投影（labelKey 是 i18n key，如 shell.conversation.today）。 */
export interface ShellConversationGroup {
  labelKey: string;
  items: ShellConversationEntry[];
}

/**
 * 归档分区条目（与 ConversationSidebar 的 ArchivedConversationEntry 结构一致；
 * 类型在本地声明，因为 *.vue 仅提供组件默认导出类型）。
 */
export interface ShellArchivedConversationEntry extends ShellConversationEntry {
  /** 已格式化的相对时间；时间戳缺失时为空串。 */
  time: string;
}

/**
 * AIChatView 经 defineExpose 暴露的会话面。只声明 AppShell 消费到的成员，
 * 不触碰迁移组件本体；挂载前为 null 时各派生值回落为空。
 */
export interface ShellConversationChatView {
  conversationList?: ConversationSummary[];
  conversationStatuses?: Readonly<ConversationAttentionMap>;
  conversationListLoading?: boolean;
  chatConversationId?: string;
  archivePage?: number;
  archiveHasMore?: boolean;
  archiveSearch?: {
    archiveSearchTitle: Ref<string>;
    archiveSearchRows: Ref<ConversationSummary[]>;
    archiveSearchLoading: Ref<boolean>;
    archiveSearchFailed: Ref<boolean>;
    archiveSearchHasMore: Ref<boolean>;
    archiveSearchPage: Ref<number>;
    changeArchiveSearchPage: (direction: -1 | 1) => void;
    setArchiveSearchTitle: (title: string) => void;
    loadArchiveSearch: (pageIndex?: number) => Promise<void>;
  };
  selectConversation: (item: ConversationSummary) => Promise<void>;
  startNewConversation: (mode?: string) => Promise<void>;
  archiveConversation: (id: string) => Promise<boolean>;
  restoreConversation: (id: string) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  deleteConversations: (ids: string[]) => Promise<{ id: string; success: boolean }[]>;
  archiveConversations: (ids: string[]) => Promise<{ id: string; success: boolean }[]>;
  restoreConversations: (ids: string[]) => Promise<{ id: string; success: boolean }[]>;
  changeArchivePage: (direction: number) => Promise<void>;
  loadConversationList: () => Promise<void>;
}

function conversationTimestamp(item: ConversationSummary): number {
  const raw =
    (item as { updatedAt?: unknown }).updatedAt ?? (item as { createdAt?: unknown }).createdAt ?? 0;
  const value = Number(raw);
  return Number.isFinite(value) ? value : 0;
}

/**
 * @param options.chatView   AppShell 持有的 AIChatView ref。
 * @param options.closeOverlaySidebar 选择/新建会话时关闭 overlay 侧栏（AppShell 注入）。
 */
export function useShellConversationSurface(options: {
  chatView: Ref<ShellConversationChatView | null>;
  closeOverlaySidebar: () => void;
}) {
  const { chatView, closeOverlaySidebar } = options;
  const { t } = useI18n();

  const conversationStatuses = computed<ConversationAttentionMap>(
    () => chatView.value?.conversationStatuses ?? {},
  );
  const conversations = computed<ConversationSummary[]>(
    () => (chatView.value?.conversationList ?? []) as ConversationSummary[],
  );

  /** 今天 / 近 7 天 / 更早（本地时区自然日边界，V2 §5）。 */
  const conversationGroups = computed<ShellConversationGroup[]>(() => {
    const time = getProductTime();
    const todayMs = Number(time.calendar.startOfDay(Date.now()));
    const weekMs = Number(time.calendar.addDays(todayMs, -6));

    const buckets: Record<
      'today' | 'last7Days' | 'earlier',
      { id: string; title: string; timestamp: number }[]
    > = {
      today: [],
      last7Days: [],
      earlier: [],
    };
    for (const item of conversations.value.filter((item) => item.status !== 'Archived')) {
      const ts = conversationTimestamp(item);
      const entry = {
        id: String(item.id),
        title: (item as { name?: string }).name || t('common.untitled'),
        timestamp: ts,
      };
      if (ts >= todayMs) buckets.today.push(entry);
      else if (ts >= weekMs) buckets.last7Days.push(entry);
      else buckets.earlier.push(entry);
    }
    for (const bucket of Object.values(buckets)) {
      bucket.sort((a, b) => b.timestamp - a.timestamp);
    }
    return (
      [
        {
          labelKey: 'shell.conversation.today',
          items: buckets.today.map(({ id, title }) => ({ id, title })),
        },
        {
          labelKey: 'shell.conversation.last7Days',
          items: buckets.last7Days.map(({ id, title }) => ({ id, title })),
        },
        {
          labelKey: 'shell.conversation.earlier',
          items: buckets.earlier.map(({ id, title }) => ({ id, title })),
        },
      ] as const
    ).filter((group) => group.items.length > 0);
  });

  const activeConversationId = computed<string | null>(
    () => (chatView.value?.chatConversationId as string | undefined) || null,
  );

  /**
   * 已归档投影：侧栏专属分区与恢复动作共用 #804 的归档数据通路
   * （useConversationProjection 的 Archived 分页 + setConversationStatus）。
   */
  const archivedConversations = computed<ShellArchivedConversationEntry[]>(() => {
    const time = getProductTime();
    const search = chatView.value?.archiveSearch;
    const rows = search?.archiveSearchTitle.value.trim()
      ? search.archiveSearchRows.value
      : conversations.value;
    return rows
      .filter((item) => item.status === 'Archived')
      .map((item) => {
        const ts = conversationTimestamp(item);
        return {
          id: String(item.id),
          title: item.name || t('common.untitled'),
          time: ts ? time.format.relative(ts) : '',
        };
      });
  });

  async function selectConversation(id: string) {
    const summary = conversations.value.find((item) => String(item.id) === id);
    if (!summary) return;
    await chatView.value?.selectConversation(summary);
    closeOverlaySidebar();
  }

  /** 会话生命周期只更新 AI 区域，保留业务工作区与草稿。 */
  function newConversation() {
    closeOverlaySidebar();
    chatView.value?.startNewConversation('chat');
  }

  function archiveConversation(id: string) {
    void chatView.value?.archiveConversation(id);
  }

  function restoreConversation(id: string) {
    void chatView.value?.restoreConversation(id);
  }

  async function bulkConversationAction(action: 'archive' | 'restore' | 'delete', ids: string[]) {
    const view = chatView.value;
    if (!view) return ids.map((id) => ({ id, success: false }));
    if (action === 'archive') return view.archiveConversations(ids);
    if (action === 'delete') return view.deleteConversations(ids);
    return view.restoreConversations(ids);
  }

  function changeArchivePage(direction: number) {
    void chatView.value?.changeArchivePage(direction);
  }

  function deleteConversation(id: string) {
    void chatView.value?.deleteConversation(id);
  }

  return {
    // 投影
    conversationStatuses,
    conversationGroups,
    archivedConversations,
    activeConversationId,
    // 动作
    selectConversation,
    newConversation,
    archiveConversation,
    restoreConversation,
    bulkConversationAction,
    changeArchivePage,
    deleteConversation,
  };
}

export type ShellConversationSurface = ReturnType<typeof useShellConversationSurface>;
