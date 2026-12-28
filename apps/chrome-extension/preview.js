import { captureGroupPreviews, dedupeMatches, restorePlan } from './capture.js';
import { createPreviewController, createTransport } from './client.js';
import { device, kinds, knowledgeTargets, profiles, projects } from './config.js';
import { inspectUrl } from './url.js';

const byId = (id) => document.getElementById(id);
const codeLabels = {
  stopped: '服务未启动',
  locked: '已锁定',
  denied: '权限失效',
  incompatible: '版本不兼容',
  interrupted: '回执丢失 / 连接中断',
  invalid: '校验失败',
  conflict: '写入冲突',
};

let controller;
let sourceContext = { windowId: null, tabId: null };
let groupPreviews = [];
let selectedGroup = null;
let restoreData = null;
let restoreOpenTabs = [];
let restoreGranted = false;

function setText(id, value) {
  const element = byId(id);
  if (element.textContent !== value) element.textContent = value;
}

function setValue(id, value) {
  const element = byId(id);
  if (element.value !== value) element.value = value;
}

function fillSelect(select, options, value) {
  select.replaceChildren();
  for (const option of options) {
    const element = document.createElement('option');
    element.value = option.value;
    element.textContent = option.label;
    element.disabled = Boolean(option.disabled);
    select.append(element);
  }
  const matched = options.find((option) => option.value === value && !option.disabled);
  select.value = matched ? value : (options[0]?.value ?? '');
}

function conditionText(urlNotice) {
  if (!urlNotice) return '';
  if (urlNotice.restricted) return `来源链接受限：${urlNotice.restricted}`;
  const parts = [];
  if (urlNotice.removedQuery) parts.push('已默认排除 URL 查询参数。');
  if (urlNotice.removedFragment) parts.push('已默认排除 URL 片段。');
  if (urlNotice.sensitiveParams?.length) {
    parts.push(
      `检测到敏感参数名（${urlNotice.sensitiveParams.join('、')}），参数值不会发送或保存。`,
    );
  }
  return parts.length ? parts.join('') : '链接不含查询参数或片段。';
}

function renderFields(fields) {
  const list = byId('fieldList');
  list.replaceChildren();
  for (const field of fields) {
    const row = document.createElement('div');
    const term = document.createElement('dt');
    term.textContent = field.label;
    const value = document.createElement('dd');
    value.textContent = Array.isArray(field.value)
      ? field.value.map((line) => `· ${line}`).join('\n')
      : field.value;
    row.append(term, value);
    list.append(row);
  }
}

function renderItems(state) {
  const list = byId('itemList');
  list.replaceChildren();
  const empty = byId('collectionEmpty');
  empty.hidden = state.items.length > 0;
  empty.textContent =
    state.connection === 'connected'
      ? '当前 Profile 暂无保存项。'
      : '连接后可查看当前 Profile 的示例记录。';
  for (const item of state.items) {
    const row = document.createElement('li');
    const text = document.createElement('span');
    const source = item.source ? ` · ${item.source}` : '';
    text.textContent = `[${kinds[item.type] ?? item.type}] ${item.name} · 项目：${item.project}${source}`;
    row.append(text);
    if (item.type === 'group') {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '预览恢复';
      button.addEventListener('click', () => {
        const permission = requestTabPermissions();
        void openRestore(item.key, permission);
      });
      row.append(button);
    }
    list.append(row);
  }
}

function requestTabPermissions() {
  try {
    if (!chrome?.permissions?.request) return Promise.resolve(false);
    return Promise.resolve(
      chrome.permissions.request({ permissions: ['tabs', 'tabGroups'] }),
    ).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

async function captureGroups() {
  const permission = requestTabPermissions();
  const notice = byId('groupNotice');
  notice.textContent = '正在请求可选权限…';
  const granted = await permission;
  if (!granted) {
    notice.textContent =
      '未授予可选权限 tabs/tabGroups，无法读取标签组；基础选区捕获与保存不受影响。';
    return;
  }
  if (sourceContext.windowId == null) {
    notice.textContent = '原窗口已关闭，无法读取标签组。';
    return;
  }
  try {
    const tabs = (await chrome.tabs.query({ windowId: sourceContext.windowId })).filter(
      (tab) => !String(tab.url ?? '').startsWith(chrome.runtime.getURL('')),
    );
    const groups = await chrome.tabGroups.query({ windowId: sourceContext.windowId });
    groupPreviews = captureGroupPreviews({ groups, tabs, windowId: sourceContext.windowId });
    renderGroupPreviews();
    byId('groupEditor').hidden = true;
    selectedGroup = null;
    notice.textContent = groupPreviews.length
      ? '已按当前窗口预览；仅保存你选择的标签组页面，不会自动关闭原标签。'
      : '当前窗口没有可预览的分组标签页。';
  } catch {
    notice.textContent = '读取标签组失败，请确认可选权限与原窗口仍存在。';
  }
}

function renderGroupPreviews() {
  const container = byId('groupPreviews');
  container.replaceChildren();
  for (const preview of groupPreviews) {
    const card = document.createElement('div');
    card.className = 'group-card';
    const title = document.createElement('strong');
    title.textContent = `分组：${preview.name}（${preview.pages.length} 个可保存页面）`;
    card.append(title);
    const pages = document.createElement('ol');
    for (const page of preview.pages) {
      const item = document.createElement('li');
      item.textContent = `${page.name} — ${page.source}`;
      const condition = conditionText(page.urlNotice);
      if (condition && condition !== '链接不含查询参数或片段。') {
        item.textContent += `（${condition}）`;
      }
      pages.append(item);
    }
    card.append(pages);
    if (preview.excluded.length) {
      const excluded = document.createElement('p');
      excluded.className = 'warning';
      excluded.textContent = `已排除 ${preview.excluded.length} 个受限页面：${preview.excluded
        .map((item) => `${item.name}（${item.reason}）`)
        .join('、')}`;
      card.append(excluded);
    }
    const actions = document.createElement('div');
    actions.className = 'actions';
    const select = document.createElement('button');
    select.type = 'button';
    select.textContent = '选择此分组预览';
    select.addEventListener('click', () => selectGroupPreview(preview));
    actions.append(select);
    card.append(actions);
    container.append(card);
  }
}

function selectGroupPreview(preview) {
  selectedGroup = preview;
  byId('groupEditor').hidden = false;
  byId('groupReceipt').hidden = true;
  byId('groupReceiptActions').hidden = true;
  setValue('groupNameInput', preview.name);
  setValue('groupProjectSelect', controller.state.draft?.project ?? projects[0]);
  const pages = byId('groupPages');
  pages.replaceChildren();
  for (const [index, page] of preview.pages.entries()) {
    const item = document.createElement('li');
    item.textContent = `${index + 1}. ${page.name} — ${page.source}`;
    const condition = conditionText(page.urlNotice);
    if (condition && condition !== '链接不含查询参数或片段。') {
      item.textContent += `（${condition}）`;
    }
    pages.append(item);
  }
  const excluded = byId('groupExcluded');
  excluded.textContent = preview.excluded.length
    ? `已排除 ${preview.excluded.length} 个受限页面：${preview.excluded
        .map((item) => `${item.name}（${item.reason}）`)
        .join('、')}`
    : '未发现受限页面被排除。';
  renderGroups(controller.state);
}

async function saveSelectedGroup() {
  if (!selectedGroup) return;
  const draft = {
    name: byId('groupNameInput').value,
    project: byId('groupProjectSelect').value,
    pages: selectedGroup.pages.map((page) => ({ name: page.name, source: page.source })),
  };
  await controller.saveGroup(draft);
}

function openExternal(url) {
  if (!url) return;
  if (chrome?.tabs?.create) {
    void chrome.tabs.create({ url, active: true });
  } else {
    window.open(url, '_blank', 'noopener');
  }
}

function renderGroups(state) {
  if (state.groupError) {
    const label = codeLabels[state.groupError.code] ?? '保存失败';
    byId('groupNotice').textContent = `${label}：${state.groupError.hint}`;
  }
  const receipt = state.groupReceipt;
  const receiptElement = byId('groupReceipt');
  if (receipt) {
    receiptElement.hidden = false;
    receiptElement.textContent = `标签组已保存：${receipt.data.name}（${receipt.data.pages.length} 个页面）。`;
    byId('groupReceiptActions').hidden = !receipt.link;
  } else {
    receiptElement.hidden = true;
    byId('groupReceiptActions').hidden = true;
  }
  byId('saveGroupButton').disabled =
    state.busy || state.connection !== 'connected' || !selectedGroup || !selectedGroup.pages.length;
  const retry = byId('retryGroupButton');
  retry.hidden = !(
    state.groupSubmitted &&
    state.groupSubmitted.status !== 'saved' &&
    state.groupError
  );
  retry.disabled = state.busy;
}

async function openRestore(key, permission) {
  const notice = byId('groupNotice');
  notice.textContent = '正在读取保存的标签组…';
  const granted = await permission;
  restoreGranted = granted;
  const result = await controller.getCapture(key);
  if (!result.ok) {
    notice.textContent = result.error?.hint ?? controller.state.notice ?? '无法读取该保存项。';
    return;
  }
  if (result.data?.type !== 'group') {
    notice.textContent = '该保存项不是标签组。';
    return;
  }
  restoreData = {
    type: 'group',
    project: result.data.project,
    name: result.data.name,
    pages: Array.isArray(result.data.pages) ? result.data.pages : [],
  };
  byId('restorePanel').hidden = false;
  if (!restoreGranted) {
    restoreOpenTabs = [];
    renderRestore();
    notice.textContent =
      '未授予 tabs 可选权限，无法识别已打开页面；基础选区捕获仍可用，当前不能确认恢复。';
    return;
  }
  try {
    restoreOpenTabs = await chrome.tabs.query({});
  } catch {
    restoreOpenTabs = [];
    restoreGranted = false;
    notice.textContent = '无法读取当前标签页，已暂不能识别已打开页面。';
  }
  renderRestore();
  notice.textContent = '已加载保存的标签组预览；请勾选子集并确认恢复。';
}

function renderRestore() {
  const list = byId('restoreList');
  list.replaceChildren();
  if (!restoreData) return;
  const openUrls = new Set();
  for (const tab of restoreOpenTabs ?? []) {
    const inspected = inspectUrl(tab?.url);
    if (inspected.ok) openUrls.add(inspected.source);
  }
  let openCount = 0;
  let restrictedCount = 0;
  for (const [index, page] of restoreData.pages.entries()) {
    const row = document.createElement('li');
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.index = String(index);
    const inspected = inspectUrl(page?.source);
    const valid = inspected.ok && inspected.source === page?.source;
    let text;
    if (!valid) {
      restrictedCount++;
      checkbox.disabled = true;
      checkbox.checked = false;
      text = `[受限地址，已排除] ${page?.name ?? ''}`;
    } else if (openUrls.has(inspected.source)) {
      openCount++;
      checkbox.disabled = true;
      checkbox.checked = false;
      text = `[已打开，跳过] ${page?.name ?? ''} — ${inspected.source}`;
    } else {
      checkbox.checked = true;
      text = `${page?.name ?? ''} — ${inspected.source}`;
    }
    checkbox.disabled = checkbox.disabled || !restoreGranted;
    const caption = document.createElement('span');
    caption.textContent = text;
    label.append(checkbox, caption);
    row.append(label);
    list.append(row);
  }
  byId('restoreExcluded').textContent = restoreGranted
    ? `已打开 ${openCount} 个页面（默认跳过）；受限地址 ${restrictedCount} 个（已排除）。`
    : '未授予可选权限，无法检测已打开页面；恢复按钮已禁用。';
  byId('confirmRestoreButton').disabled = !restoreGranted || controller.state.busy;
}

async function confirmRestore() {
  if (!restoreData) return;
  const inputs = [...byId('restoreList').querySelectorAll('input[type="checkbox"]')];
  const selectedIndexes = inputs
    .filter((input) => input.checked && !input.disabled)
    .map((input) => Number(input.dataset.index));
  const plan = restorePlan(restoreData, restoreOpenTabs, selectedIndexes);
  if (!plan.ok) {
    byId('groupNotice').textContent = plan.error;
    return;
  }
  if (!plan.toOpen.length) {
    byId('groupNotice').textContent =
      `没有可打开的新页面：已打开跳过 ${plan.skippedOpen.length} 个，受限排除 ${plan.excludedRestricted.length} 个。`;
    renderRestore();
    return;
  }
  for (const page of plan.toOpen) {
    await chrome.tabs.create({ url: page.source, active: false });
  }
  restoreOpenTabs = [...restoreOpenTabs, ...plan.toOpen.map((page) => ({ url: page.source }))];
  byId('groupNotice').textContent =
    `已打开 ${plan.toOpen.length} 个新标签；跳过 ${plan.skippedOpen.length} 个已打开页面，排除 ${plan.excludedRestricted.length} 个受限地址。未关闭原标签，也不恢复表单、登录状态或网页 JS 内存。`;
  renderRestore();
}

function render(state) {
  const hasDraft = Boolean(state.draft);
  const restricted = Boolean(state.restrictedReason) && !hasDraft;
  const restrictedText = byId('restrictedText');
  restrictedText.hidden = !restricted;
  if (restricted) restrictedText.textContent = state.restrictedReason;
  byId('draftForm').hidden = !hasDraft;
  byId('preview').hidden = !hasDraft;
  byId('deviceName').textContent = device;

  const connectionLabel =
    state.connection === 'idle'
      ? '未连接'
      : state.connection === 'connected'
        ? '已连接'
        : (codeLabels[state.connection] ?? state.connection);
  setText('connectionStatus', connectionLabel);
  byId('connectionStatus').classList.toggle('online', state.connection === 'connected');

  fillSelect(
    byId('profileSelect'),
    profiles.map((profile) => ({ value: profile, label: profile })),
    state.targetProfile,
  );
  const connectButton = byId('connectButton');
  connectButton.hidden = state.connection === 'connected';
  connectButton.disabled = state.busy;
  connectButton.textContent = state.connection === 'idle' ? '确认目标并连接' : '重试并重新授权';
  const disconnectButton = byId('disconnectButton');
  disconnectButton.hidden = state.connection !== 'connected';
  disconnectButton.disabled = state.busy;
  byId('profileSelect').disabled = state.busy;
  byId('reconfirmNote').hidden = !(
    state.needsReconfirm &&
    (hasDraft || state.groupSubmitted) &&
    state.submitted?.status !== 'saved'
  );

  const errorBox = byId('errorBox');
  if (state.error) {
    errorBox.hidden = false;
    setText('errorTitle', codeLabels[state.error.code] ?? '操作失败');
    setText('errorHint', state.error.hint);
    const phase = state.error.phase;
    const policy =
      phase === 'save'
        ? '尚未确认保存；重试会先按同一操作标识查询回执，不会重复写入。取消则放弃本次操作。'
        : state.error.code === 'locked'
          ? '服务端已拒绝请求，尚未保存任何内容。'
          : state.error.code === 'denied'
            ? '未写入任何内容；请重新确认目标并授权。'
            : '尚未保存任何内容；请恢复服务或重新授权后重试。';
    setText('errorPolicy', policy);
  } else {
    errorBox.hidden = true;
  }

  if (hasDraft) {
    const allowedKnowledge = knowledgeTargets[state.targetProfile] ?? [];
    const typeOptions = Object.keys(kinds)
      .filter((type) => type !== 'group')
      .map((type) => ({
        value: type,
        label:
          type === 'knowledge' && !allowedKnowledge.length
            ? `${kinds[type]}（当前 Profile 无权限）`
            : kinds[type],
        disabled: type === 'knowledge' && !allowedKnowledge.length,
      }));
    fillSelect(byId('typeSelect'), typeOptions, state.draft.type);
    const projectOptions =
      state.draft.type === 'knowledge'
        ? allowedKnowledge.length
          ? allowedKnowledge.map((project) => ({ value: project, label: project }))
          : [{ value: '', label: '（无授权知识库）', disabled: true }]
        : projects.map((project) => ({ value: project, label: project }));
    fillSelect(byId('projectSelect'), projectOptions, state.draft.project);
    const locked = state.busy || Boolean(state.submitted);
    setValue('nameInput', state.draft.name ?? '');
    setValue('sourceInput', state.draft.source ?? '');
    setValue('descriptionInput', state.draft.description ?? '');
    for (const id of [
      'typeSelect',
      'projectSelect',
      'nameInput',
      'sourceInput',
      'descriptionInput',
    ]) {
      byId(id).disabled = locked;
    }
    byId('saveButton').hidden = state.submitted?.status === 'saved';
    byId('saveButton').disabled =
      state.busy || state.connection !== 'connected' || Boolean(state.submitted);
    const retry = byId('retryButton');
    retry.hidden = !(
      state.submitted &&
      state.submitted.status !== 'saved' &&
      state.error?.phase === 'save'
    );
    retry.disabled = state.busy;
    const edit = byId('editButton');
    edit.hidden = !(state.submitted && state.submitted.status !== 'saved') || state.busy;
    edit.disabled = state.busy;
    const cancel = byId('cancelButton');
    cancel.hidden = state.submitted?.status === 'saved';
    cancel.disabled = state.busy;
    setText('urlNotice', conditionText(state.urlNotice));
    const matches = dedupeMatches(state.items, state.draft);
    const dedupe = byId('dedupeHint');
    dedupe.hidden = !matches.length;
    if (matches.length) {
      const changedTarget = matches.some((item) => item.project !== state.draft.project);
      dedupe.textContent = `检测到已有相似条目：${matches
        .map((item) => `${kinds[item.type] ?? item.type}「${item.name}」（项目：${item.project}）`)
        .join(
          '、',
        )}。${changedTarget ? '目标项目已变更，将保存到当前项目；' : ''}可更改目标后保存，或仍保存为新记录。`;
    }
    renderFields(state.fields);
  }

  const receipt = byId('receipt');
  if (state.submitted?.status === 'saved') {
    receipt.hidden = false;
    const type = state.submitted.data?.type;
    setText(
      'receiptText',
      `已保存（${kinds[type] ?? type}）到项目：${state.submitted.data?.project ?? ''}。`,
    );
    const link = state.submitted.link;
    setText('resultLink', link ?? '（服务未返回链接）');
    byId('openResultButton').hidden = !link;
  } else {
    receipt.hidden = true;
  }
  setText('notice', state.notice);
  renderItems(state);
  renderGroups(state);
  if (!byId('restorePanel').hidden) renderRestore();
}

async function init() {
  const transport = createTransport();
  let initial = { draft: null, restrictedReason: '' };
  const token = location.hash.slice(1);
  location.hash = '';
  if (!token) {
    initial.restrictedReason = '没有待处理的捕获内容，请从工具栏按钮或右键菜单触发。';
  } else {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'claimDraft', token });
      if (response?.draft) {
        const { sourceWindowId, sourceTabId, ...draft } = response.draft;
        sourceContext = { windowId: sourceWindowId ?? null, tabId: sourceTabId ?? null };
        initial.draft = draft;
      } else {
        initial.restrictedReason = response?.error ?? '没有待处理的捕获内容，请重新从页面触发。';
      }
    } catch {
      initial.restrictedReason = '无法读取临时捕获草稿，请重新从页面触发。';
    }
  }
  controller = createPreviewController({
    send: transport.send,
    initialDraft: initial.draft,
    restrictedReason: initial.restrictedReason,
    onChange: render,
  });

  byId('profileSelect').addEventListener('change', (event) => {
    void controller.setProfile(event.target.value);
  });
  byId('connectButton').addEventListener('click', () => void controller.connect());
  byId('disconnectButton').addEventListener('click', () => void controller.disconnect());
  byId('typeSelect').addEventListener('change', (event) => {
    controller.updateDraft({ type: event.target.value });
  });
  byId('projectSelect').addEventListener('change', (event) => {
    if (event.target.value) controller.updateDraft({ project: event.target.value });
  });
  byId('nameInput').addEventListener('input', (event) => {
    controller.updateDraft({ name: event.target.value });
  });
  byId('sourceInput').addEventListener('change', (event) => {
    controller.updateDraft({ source: event.target.value });
  });
  byId('descriptionInput').addEventListener('input', (event) => {
    controller.updateDraft({ description: event.target.value });
  });
  byId('saveButton').addEventListener('click', () => void controller.save());
  byId('retryButton').addEventListener('click', () => void controller.retry());
  byId('editButton').addEventListener('click', () => controller.clearAttempt());
  byId('cancelButton').addEventListener('click', () => controller.cancel());
  byId('openResultButton').addEventListener('click', () => {
    openExternal(controller.state.submitted?.link);
  });
  byId('captureGroupsButton').addEventListener('click', () => void captureGroups());
  byId('saveGroupButton').addEventListener('click', () => void saveSelectedGroup());
  byId('retryGroupButton').addEventListener('click', () => void controller.retryGroup());
  byId('openGroupResultButton').addEventListener('click', () => {
    openExternal(controller.state.groupReceipt?.link);
  });
  byId('confirmRestoreButton').addEventListener('click', () => void confirmRestore());
  render(controller.state);
}

void init();
