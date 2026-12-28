import { knowledgeTargets, kinds, profiles, projects } from './config.js';
import { inspectUrl } from './url.js';

export const maxName = 160;
export const maxDescription = 8000;
export const maxPages = 50;

export function fallbackName(source) {
  try {
    return new URL(source).hostname || '未命名页面';
  } catch {
    return '未命名页面';
  }
}

export function captureDraft({ title = '', url = '', selection = '' } = {}) {
  const inspected = inspectUrl(url);
  if (!inspected.ok) return { ok: false, reason: inspected.reason };
  const text = typeof selection === 'string' ? selection : '';
  const trimmedTitle = typeof title === 'string' ? title.trim() : '';
  const name = (trimmedTitle || fallbackName(inspected.source)).slice(0, maxName);
  return {
    ok: true,
    draft: {
      type: text.trim() ? 'task' : 'bookmark',
      name,
      source: inspected.source,
      description: text,
      project: projects[0],
      urlNotice: {
        removedQuery: inspected.removedQuery,
        removedFragment: inspected.removedFragment,
        sensitiveParams: inspected.sensitiveParams,
      },
    },
  };
}

export function draftErrors(draft, profile = profiles[0]) {
  if (!draft) return ['缺少捕获内容'];
  const errors = [];
  if (!Object.hasOwn(kinds, draft.type) || draft.type === 'group') {
    errors.push('保存类型无效');
  }
  const name = typeof draft.name === 'string' ? draft.name.trim() : '';
  if (!name) errors.push('标题不能为空');
  else if (name.length > maxName) errors.push('标题过长');
  if (!projects.includes(draft.project)) errors.push('目标项目无效');
  const source = inspectUrl(draft.source);
  if (!source.ok) errors.push(`来源链接受限：${source.reason}`);
  const description = typeof draft.description === 'string' ? draft.description : '';
  if (description.length > maxDescription) errors.push('内容过长');
  if (draft.type === 'excerpt' && !description.trim()) errors.push('选文内容不能为空');
  if (draft.type === 'knowledge' && !(knowledgeTargets[profile] ?? []).includes(draft.project)) {
    errors.push('当前 Profile 无权写入该知识库目标');
  }
  return errors;
}

export function buildGroupPayload({ name, project, pages }) {
  const errors = [];
  const groupName = typeof name === 'string' ? name.trim() : '';
  if (!groupName) errors.push('标签组名称不能为空');
  else if (groupName.length > maxName) errors.push('标签组名称过长');
  if (!projects.includes(project)) errors.push('目标项目无效');
  if (!Array.isArray(pages) || pages.length < 1) errors.push('至少需要一个页面');
  else if (pages.length > maxPages) errors.push('标签组页面过多');
  const normalized = [];
  for (const [index, page] of (pages ?? []).entries()) {
    const pageName = typeof page?.name === 'string' ? page.name.trim() : '';
    if (!pageName) errors.push(`第 ${index + 1} 个页面缺少标题`);
    else if (pageName.length > maxName) errors.push(`第 ${index + 1} 个页面标题过长`);
    const source = inspectUrl(page?.source);
    if (!source.ok) errors.push(`第 ${index + 1} 个页面受限：${source.reason}`);
    normalized.push({ name: pageName, source: source.ok ? source.source : '' });
  }
  if (errors.length) throw new Error([...new Set(errors)].join('；'));
  return { type: 'group', project, name: groupName, pages: normalized };
}

export function buildPayload(draft, profile = profiles[0]) {
  if (draft?.type === 'group') return buildGroupPayload(draft);
  const errors = draftErrors(draft, profile);
  if (errors.length) throw new Error(errors.join('；'));
  const source = inspectUrl(draft.source);
  return {
    type: draft.type,
    project: draft.project,
    name: draft.name.trim(),
    source: source.source,
    description: typeof draft.description === 'string' ? draft.description : '',
  };
}

export function previewFields(draft, profile = profiles[0]) {
  if (!draft) return [];
  if (draft.type === 'group') {
    const pages = Array.isArray(draft.pages) ? draft.pages : [];
    return [
      { key: 'type', label: '保存类型', value: kinds.group },
      { key: 'project', label: '目标项目', value: draft.project ?? '' },
      { key: 'name', label: '标签组名称', value: typeof draft.name === 'string' ? draft.name : '' },
      {
        key: 'pages',
        label: '页面（按顺序）',
        value: pages.map((page, index) => {
          const source = inspectUrl(page?.source);
          return `${index + 1}. ${page?.name ?? ''} — ${source.ok ? source.source : '受限地址'}`;
        }),
      },
    ];
  }
  const source = inspectUrl(draft.source);
  const errors = draftErrors(draft, profile);
  return [
    { key: 'type', label: '保存类型', value: kinds[draft.type] ?? draft.type },
    { key: 'project', label: '目标项目', value: draft.project ?? '' },
    { key: 'name', label: '标题', value: typeof draft.name === 'string' ? draft.name : '' },
    { key: 'source', label: '来源链接', value: source.ok ? source.source : '受限地址（不会发送）' },
    {
      key: 'description',
      label: '内容 / 选区',
      value:
        typeof draft.description === 'string' && draft.description ? draft.description : '（空）',
    },
    ...(errors.length ? [{ key: 'errors', label: '校验问题', value: errors.join('；') }] : []),
  ];
}

export function dedupeMatches(items, draft) {
  if (!Array.isArray(items) || !draft) return [];
  const name = typeof draft.name === 'string' ? draft.name.trim() : '';
  const source = inspectUrl(draft.source);
  const cleaned = source.ok ? source.source : null;
  return items.filter((item) => {
    if (!item || item.type !== draft.type) return false;
    if (draft.type === 'group') return item.project === draft.project && item.name === name;
    const sameSource = Boolean(cleaned && item.source === cleaned);
    const sameName = Boolean(name && item.name === name);
    return sameSource || sameName;
  });
}

function previewGroup(id, name, color, tabs) {
  const pages = [];
  const excluded = [];
  const sorted = [...tabs].sort((left, right) => (left.index ?? 0) - (right.index ?? 0));
  for (const tab of sorted) {
    const inspected = inspectUrl(tab.url);
    const title = (typeof tab.title === 'string' ? tab.title.trim() : '').slice(0, maxName);
    if (!inspected.ok) {
      excluded.push({ name: title || '受限页面', reason: inspected.reason });
      continue;
    }
    pages.push({
      name: title || fallbackName(inspected.source),
      source: inspected.source,
      urlNotice: {
        removedQuery: inspected.removedQuery,
        removedFragment: inspected.removedFragment,
        sensitiveParams: inspected.sensitiveParams,
      },
    });
  }
  return {
    id,
    name: (typeof name === 'string' ? name.trim() : '') || '未命名标签组',
    color: color ?? null,
    pages,
    excluded,
  };
}

export function captureGroupPreviews({ groups = [], tabs = [], windowId } = {}) {
  const scopedTabs = tabs.filter((tab) => windowId == null || tab.windowId === windowId);
  const scopedGroups = groups.filter((group) => windowId == null || group.windowId === windowId);
  const groupIds = new Set(scopedGroups.map((group) => group.id));
  const previews = scopedGroups.map((group) => {
    const tabsInGroup = scopedTabs.filter((tab) => tab.groupId === group.id);
    return {
      ...previewGroup(group.id, group.title, group.color, tabsInGroup),
      order: Math.min(...tabsInGroup.map((tab) => tab.index ?? 0), Number.MAX_SAFE_INTEGER),
    };
  });
  const loose = scopedTabs.filter((tab) => !groupIds.has(tab.groupId));
  if (loose.length) {
    previews.push({
      ...previewGroup('ungrouped', '未分组标签页', null, loose),
      order: Math.min(...loose.map((tab) => tab.index ?? 0), Number.MAX_SAFE_INTEGER),
    });
  }
  return previews
    .filter((preview) => preview.pages.length || preview.excluded.length)
    .sort((left, right) => left.order - right.order)
    .map(({ order: _order, ...preview }) => preview);
}

export function restorePlan(group, openTabs = [], selectedIndexes) {
  const pages = Array.isArray(group?.pages) ? group.pages : [];
  if (!pages.length) return { ok: false, error: '标签组没有可恢复的页面' };
  if (selectedIndexes !== undefined) {
    if (!Array.isArray(selectedIndexes)) return { ok: false, error: '恢复选择无效' };
    if (!selectedIndexes.length) return { ok: false, error: '请至少勾选一个页面' };
  }
  const selected = selectedIndexes ? new Set(selectedIndexes) : null;
  const openUrls = new Set();
  for (const tab of openTabs ?? []) {
    const inspected = inspectUrl(tab?.url);
    if (inspected.ok) openUrls.add(inspected.source);
  }
  const toOpen = [];
  const skippedOpen = [];
  const excludedRestricted = [];
  const unselected = [];
  pages.forEach((page, index) => {
    if (selected && !selected.has(index)) {
      unselected.push({ index, name: page?.name ?? '', source: page?.source ?? '' });
      return;
    }
    const inspected = inspectUrl(page?.source);
    if (!inspected.ok || inspected.source !== page.source) {
      excludedRestricted.push({
        index,
        name: page?.name ?? '',
        reason: inspected.ok ? '地址未脱敏' : inspected.reason,
      });
      return;
    }
    if (openUrls.has(inspected.source)) {
      skippedOpen.push({ index, name: page?.name ?? '', source: inspected.source });
      return;
    }
    toOpen.push({ index, name: page?.name ?? '', source: inspected.source });
  });
  return { ok: true, toOpen, skippedOpen, excludedRestricted, unselected };
}
