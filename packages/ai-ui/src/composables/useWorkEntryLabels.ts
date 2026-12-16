import { useI18n } from 'vue-i18n';
import type { WorkLogEntry } from '../t3-parity/types';
import type { MessagesTimelineRow } from '../t3-parity/messages-timeline.logic';

const ITEM_NAME_ALIASES: Record<string, string> = {
  command_execution: 'command',
  mcp_tool_call: 'mcp_tool',
  dynamic_tool: 'tool',
  file_search: 'file_search',
};

function workState(entry: WorkLogEntry) {
  switch (entry.toolLifecycleStatus) {
    case 'inProgress':
      return 'running';
    case 'failed':
      return 'failed';
    case 'declined':
      return 'denied';
    case 'stopped':
      return 'interrupted';
    default:
      return 'completed';
  }
}

function workAction(entry: WorkLogEntry, isSearch: boolean, isFileChange: boolean) {
  if (isSearch) return 'search';
  if (isFileChange) return 'edit';
  const name = `${entry.label} ${entry.toolTitle ?? ''}`;
  if (/search|query|grep|find/i.test(name)) return 'search';
  if (/read|list|overview|summary|upcoming|conflicts|fetch|get/i.test(name)) return 'read';
  if (/edit|write|create|update|delete|patch/i.test(name)) return 'edit';
  return 'run';
}

/** The expanded search projection and the visible work rows use the same localized labels. */
export function useWorkEntryLabels() {
  const { t, te, locale } = useI18n();
  function toolName(entry: WorkLogEntry, command: string) {
    if (command.trim()) return command.trim();
    if (entry.toolTitle?.trim()) return entry.toolTitle.trim();
    const name = entry.label?.trim() ?? '';
    const itemKey = entry.itemType
      ? `aiAssistant.activity.itemNames.${ITEM_NAME_ALIASES[entry.itemType] ?? entry.itemType}`
      : '';
    if (name === '') return itemKey && te(itemKey) ? t(itemKey) : '';
    const nameKey = `aiAssistant.activity.toolNames.${name}`;
    if (te(nameKey)) return t(nameKey);
    if (itemKey && (name === entry.itemType || name === 'web_search') && te(itemKey))
      return t(itemKey);
    return name;
  }

  function describeWorkEntry(entry: WorkLogEntry) {
    const payload = entry.structuredPayload;
    const state = workState(entry);
    const isReasoning = entry.itemType === 'reasoning' || entry.tone === 'thinking';
    const isSearch =
      entry.itemType === 'web_search' ||
      entry.itemType === 'file_search' ||
      payload?.type === 'search';
    const isFileChange = entry.itemType === 'file_change' || payload?.type === 'file';
    const command = entry.command?.trim()
      ? entry.command
      : typeof payload?.['command'] === 'string'
        ? payload['command']
        : '';
    const label = isReasoning
      ? t(
          `aiAssistant.activity.${state === 'running' ? 'thinking' : state === 'failed' ? 'thoughtFailed' : state === 'interrupted' ? 'thoughtStopped' : 'thought'}`,
        )
      : t(`aiAssistant.activity.verbs.${workAction(entry, isSearch, isFileChange)}.${state}`, {
          tool: toolName(entry, command),
        });
    return { state, isReasoning, isSearch, isFileChange, command, label };
  }

  function groupSummary(row: Extract<MessagesTimelineRow, { kind: 'work-toggle' }>): string {
    const count = row.hiddenCount;
    const zh = locale.value.toLowerCase().startsWith('zh');
    const unit: Record<string, [string, string, string]> = {
      read: ['read', 'reads', '次读取'],
      search: ['search', 'searches', '次搜索'],
      edit: ['edit', 'edits', '次编辑'],
      tool: ['tool call', 'tool calls', '次工具调用'],
      mixed: ['tool call', 'tool calls', '次工具调用'],
    };
    const [singular, plural, zhUnit] = unit[row.summaryKind] ?? unit.tool!;
    if (zh) return `共 ${count} ${zhUnit}`;
    const base = `${count} ${count === 1 ? singular : plural}`;
    return row.hasFailure ? `${base} · failed` : base;
  }

  return { describeWorkEntry, groupSummary };
}
