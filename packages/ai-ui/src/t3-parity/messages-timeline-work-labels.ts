/**
 * Work-entry presentation: labels, path formatting and tool-group summaries.
 *
 * Formatting only. Whether an entry is visible, and which run it belongs to, is
 * decided by the entry predicates; the timeline projection only calls these to
 * turn an entry into text.
 */

import type { ToolGroupSummaryKind, ViewedImage, WorkLogEntry } from './types';
import { defaultResolver } from './messages-timeline-messages';
import type { MessageResolver } from './messages-timeline-messages';
import { lastOf, workEntryIndicatesToolNeutralStatus } from './messages-timeline-entry-predicates';

export function formatDuration(durationMs: number): string {
  const totalSeconds = Math.round(Math.max(0, durationMs) / 1000);
  if (totalSeconds < 1) return `${Math.max(0, Math.round(durationMs))}ms`;
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes === 0 ? `${hours}h` : `${hours}h ${restMinutes}m`;
}

function formatWorkspaceRelativePath(filePath: string, workspaceRoot: string | undefined): string {
  const normalized = filePath.trim().replace(/\\/g, '/');
  if (!workspaceRoot) return normalized;
  const root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (isHostPath(normalized)) return normalized;
  const relative = normalized.replace(/^\.\//, '').replace(/^\/+/, '');
  return `${root}/${relative}`;
}

function isHostPath(filePath: string): boolean {
  return filePath.startsWith('/') || filePath.startsWith('~') || /^[A-Za-z]:\//.test(filePath);
}

function collectToolFilePaths(input: unknown): string[] {
  const paths = new Set<string>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 4 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (
        (key === 'path' ||
          key === 'filePath' ||
          key === 'file_path' ||
          key === 'changedFiles' ||
          key === 'files') &&
        typeof nested === 'string'
      ) {
        paths.add(nested);
      } else if (
        (key === 'changedFiles' || key === 'files' || key === 'paths') &&
        Array.isArray(nested)
      ) {
        for (const entry of nested) {
          if (typeof entry === 'string') paths.add(entry);
        }
      } else {
        visit(nested, depth + 1);
      }
    }
  };
  visit(input, 0);
  return [...paths];
}

function workEntryToolDataRecord(entry: WorkLogEntry): Record<string, unknown> | undefined {
  return entry.toolData !== null &&
    typeof entry.toolData === 'object' &&
    !Array.isArray(entry.toolData)
    ? (entry.toolData as Record<string, unknown>)
    : undefined;
}

function workEntryReadRawPaths(entry: WorkLogEntry): readonly string[] {
  const fromChanged = entry.changedFiles ?? [];
  if (fromChanged.length > 0) return fromChanged;
  const structured = entry.structuredPayload;
  if (structured?.type === 'dynamic_tool') {
    const structuredPaths = collectToolFilePaths({ input: structured.input });
    if (structuredPaths.length > 0) return structuredPaths;
  }
  return collectToolFilePaths(workEntryToolDataRecord(entry));
}

function workEntryReadPaths(entry: WorkLogEntry, workspaceRoot: string | undefined): string[] {
  return workEntryReadRawPaths(entry).map((filePath) =>
    formatWorkspaceRelativePath(filePath, workspaceRoot),
  );
}

export function toolGroupAction(entry: WorkLogEntry): 'read' | 'edit' | 'search' | 'tool' {
  if (entry.itemType === 'file_change' || (entry.changedFiles?.length ?? 0) > 0) {
    return 'edit';
  }
  if (entry.itemType === 'file_search' || entry.itemType === 'web_search') return 'search';
  if (entry.itemType === 'file_read') return 'read';
  return 'tool';
}

function commandDisplayText(command: string): string {
  const trimmed = command.trim().replace(/\s+/g, ' ');
  return trimmed.length > 0 ? `Ran \`${trimmed}\`` : 'Ran command';
}

function commandProgramName(command: string): string | null {
  const [first] = command.trim().split(/\s+/);
  if (!first) return null;
  const name = lastOf(first.split('/'))?.split('\\').slice(-1)[0] ?? first;
  return name.length > 0 ? name : null;
}

type LiveToolStatus = 'inProgress' | 'completed' | 'failed' | 'declined' | 'stopped';

function liveActivityToolStatus(status: string | undefined, active: boolean): LiveToolStatus {
  if (active) return 'inProgress';
  if (
    status === 'inProgress' ||
    status === 'completed' ||
    status === 'failed' ||
    status === 'declined' ||
    status === 'stopped'
  ) {
    return status;
  }
  return 'completed';
}

function statusVerb(status: LiveToolStatus): string {
  switch (status) {
    case 'inProgress':
      return 'Running';
    case 'failed':
      return 'Failed';
    case 'declined':
      return 'Declined';
    case 'stopped':
      return 'Stopped';
    default:
      return 'Ran';
  }
}

function genericCommandStatusLabel(status: LiveToolStatus): string {
  const verb = statusVerb(status);
  return `${verb} command`;
}

function commandlessCommandLabel(entry: WorkLogEntry, status: LiveToolStatus): string | null {
  if (entry.itemType !== 'command_execution') return null;
  if (entry.command?.trim()) return null;
  // Only entries whose own label/title presents a command get the status label;
  // a named tool keeps its name (upstream `commandlessCommandLabel`).
  const presentation = `${entry.toolTitle ?? ''} ${entry.label}`.trim();
  if (!/\bcommand\b/i.test(presentation)) return null;
  return genericCommandStatusLabel(status);
}

function normalizeCompactToolLabel(label: string): string {
  return label.trim().replace(/[:.]+$/, '');
}

function resolveWorkEntryToolPresentation(): null {
  // T3's tool presentation catalog is provider-specific and arrives with the
  // WorkEntry port (M11/M12); the parity projection only needs the fallbacks.
  return null;
}

function dynamicToolTitle(toolName: unknown, _input: unknown, title: string | undefined): string {
  return title?.trim() || (typeof toolName === 'string' ? toolName : 'Tool');
}

function formatSearchToolLabel(record: Record<string, unknown> | undefined): string | null {
  const pattern = record && typeof record.pattern === 'string' ? record.pattern : null;
  return pattern ? `Searched for ${pattern}` : 'Searched';
}

function formatReadToolLabel(path: string, more: number): string {
  return more > 0 ? `${path} +${more} more` : path;
}

export function summarizeToolGroup(entries: ReadonlyArray<WorkLogEntry>): { summary: string } {
  const counts = { read: 0, search: 0, edit: 0, tool: 0 };
  for (const entry of entries) counts[toolGroupAction(entry)] += 1;
  const parts: string[] = [];
  if (counts.read > 0) parts.push(`${counts.read} read${counts.read === 1 ? '' : 's'}`);
  if (counts.search > 0) parts.push(`${counts.search} search${counts.search === 1 ? '' : 'es'}`);
  if (counts.edit > 0) parts.push(`${counts.edit} edit${counts.edit === 1 ? '' : 's'}`);
  if (counts.tool > 0) parts.push(`${counts.tool} tool${counts.tool === 1 ? '' : 's'}`);
  return { summary: parts.join(', ') || 'Worked' };
}

export function toolGroupSummaryKind(entries: ReadonlyArray<WorkLogEntry>): ToolGroupSummaryKind {
  const actions = new Set(entries.map(toolGroupAction));
  if (actions.size === 1) return (actions.values().next().value as ToolGroupSummaryKind) ?? 'tool';
  return 'mixed';
}

export function workEntriesViewedImages(entries: ReadonlyArray<WorkLogEntry>): ViewedImage[] {
  return entries.flatMap((entry) =>
    entry.viewedImagePath ? [{ path: entry.viewedImagePath }] : [],
  );
}

/** Components pass `useMessages()` so the label follows a language switch. */
export function workEntryDisplayLabel(
  entry: WorkLogEntry,
  workspaceRoot: string | undefined,
  resolve: MessageResolver = defaultResolver,
): string {
  if (entry.itemType === 'system_notice') return entry.label;
  if (entry.itemType === 'reasoning' || entry.tone === 'thinking') {
    const thought = entry.detail?.trim().replace(/\s+/g, ' ');
    return thought || entry.label;
  }
  const toolPresentation = resolveWorkEntryToolPresentation();
  if (toolPresentation) return toolPresentation;
  if (entry.command?.trim()) return commandDisplayText(entry.command);
  const status = liveActivityToolStatus(entry.toolLifecycleStatus, false);
  const commandless = commandlessCommandLabel(entry, status);
  if (commandless) return commandless;
  const action = toolGroupAction(entry);
  const isSearch = action === 'search';
  if (isSearch) {
    const searchLabel =
      entry.itemType === 'file_search'
        ? entry.label
        : formatSearchToolLabel(workEntryToolDataRecord(entry));
    if (searchLabel) return searchLabel;
  }
  const readPaths = action === 'read' ? workEntryReadPaths(entry, workspaceRoot) : [];
  if (action === 'read' && readPaths[0]) {
    return formatReadToolLabel(readPaths[0], readPaths.length - 1);
  }
  const item = entry.structuredPayload;
  const title =
    item?.type === 'dynamic_tool' ? dynamicToolTitle(item.toolName, item.input, item.title) : null;
  if (title) return title;
  const compactDetail = entry.detail?.trim();
  const detailIsSearchOutput = isSearch && /[\r\n]/.test(compactDetail ?? '');
  if (compactDetail && action !== 'read' && !detailIsSearchOutput) {
    return compactDetail;
  }
  const [firstPath] = entry.changedFiles ?? [];
  if (firstPath) {
    const path = formatWorkspaceRelativePath(firstPath, workspaceRoot);
    return (entry.changedFiles?.length ?? 1) === 1
      ? path
      : resolve('{path} +{count} more', { path, count: (entry.changedFiles?.length ?? 1) - 1 });
  }
  if (action === 'read' && !entry.viewedImagePath) {
    return 'Read file';
  }
  const heading = normalizeCompactToolLabel(entry.toolTitle || entry.label);
  return `${heading.charAt(0).toUpperCase()}${heading.slice(1)}`;
}

export function workEntryReadOutput(
  entry: Pick<
    WorkLogEntry,
    'changedFiles' | 'detail' | 'viewedImagePath' | 'structuredPayload' | 'toolData'
  >,
  workspaceRoot: string | undefined,
): string | null {
  const paths = [
    ...new Set(
      workEntryReadRawPaths(entry as WorkLogEntry)
        .map((path) => {
          const trimmed = path.trim().replace(/\\/g, '/');
          if (!workspaceRoot || isHostPath(trimmed)) {
            return trimmed;
          }
          const root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
          const relative = trimmed.replace(/^\.\//, '').replace(/^\/+/, '');
          return `${root}/${relative}`;
        })
        .filter((path) => path.length > 0),
    ),
  ];
  if (paths.length > 0) {
    return paths.join('\n');
  }
  return null;
}

/** Components pass `useMessages()` so the label follows a language switch. */
export function liveWorkEntryLabel(
  entry: WorkLogEntry,
  workspaceRoot: string | undefined,
  active: boolean,
  resolve: MessageResolver = defaultResolver,
): string {
  const status = liveActivityToolStatus(entry.toolLifecycleStatus, active);
  if (entry.itemType === 'reasoning') {
    return (
      entry.detail?.trim().replace(/\s+/g, ' ') ||
      (status === 'inProgress' ? resolve('Thinking') : resolve('Thought'))
    );
  }
  const toolPresentation = resolveWorkEntryToolPresentation();
  if (toolPresentation) return toolPresentation;
  const command = entry.command?.trim();
  if (command) {
    const program = commandProgramName(command);
    if (program === null) return genericCommandStatusLabel(status);
    return resolve(
      status === 'inProgress'
        ? 'Running {program}'
        : status === 'failed'
          ? 'Failed {program}'
          : status === 'declined'
            ? 'Declined {program}'
            : status === 'stopped'
              ? 'Stopped {program}'
              : 'Ran {program}',
      { program },
    );
  }
  return (
    commandlessCommandLabel(entry, status) ?? workEntryDisplayLabel(entry, workspaceRoot, resolve)
  );
}

export function singleToolCallLabel(
  entry: WorkLogEntry,
  resolve: MessageResolver,
): string | undefined {
  if (entry.itemType === 'reasoning') {
    return entry.detail?.trim().replace(/\s+/g, ' ') || resolve('Thought');
  }
  const toolPresentation = resolveWorkEntryToolPresentation();
  if (toolPresentation) return toolPresentation;
  const item = entry.structuredPayload;
  const title =
    item?.type === 'dynamic_tool' ? dynamicToolTitle(item.toolName, item.input, item.title) : null;
  if (title) return title;
  if (entry.itemType === 'web_search') return entry.toolTitle ?? resolve('Web search');
  if (entry.command?.trim()) return commandDisplayText(entry.command);
  return (
    commandlessCommandLabel(entry, liveActivityToolStatus(entry.toolLifecycleStatus, false)) ??
    undefined
  );
}

export function workEntryIsVisibleInGroup(
  entry: WorkLogEntry,
  expandedToolGroupEntry = false,
): boolean {
  if (entry.itemType === 'reasoning') return Boolean(entry.detail?.trim());
  return (
    (expandedToolGroupEntry &&
      (entry.toolLifecycleStatus === 'inProgress' ||
        entry.sourceActivityKind === 'task.progress')) ||
    entry.toolLifecycleStatus === 'stopped' ||
    !workEntryIndicatesToolNeutralStatus(entry)
  );
}
