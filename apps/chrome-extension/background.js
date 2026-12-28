import { captureDraft } from './capture.js';

const prefix = 'memoflow:draft:';
const draftTtl = 5 * 60_000;
const menuIds = {
  selection: 'memoflow-capture-selection',
  page: 'memoflow-capture-page',
};

async function pruneExpired() {
  const all = await chrome.storage.session.get(null);
  const remove = [];
  for (const [key, value] of Object.entries(all)) {
    if (
      key.startsWith(prefix) &&
      (!value || !value.createdAt || Date.now() - value.createdAt > draftTtl)
    ) {
      remove.push(key);
    }
  }
  if (remove.length) await chrome.storage.session.remove(remove);
}

async function setMenus() {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: menuIds.selection,
    title: '用 MemoFlow 捕获选中内容…',
    contexts: ['selection'],
  });
  chrome.contextMenus.create({
    id: menuIds.page,
    title: '用 MemoFlow 收集此页面…',
    contexts: ['page'],
  });
}

chrome.runtime.onInstalled.addListener(() => {
  void setMenus();
  void pruneExpired();
});
chrome.runtime.onStartup.addListener(() => {
  void pruneExpired();
});

async function readPage(tabId) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => ({
      title: document.title ?? '',
      url: location.href,
      selection: String(window.getSelection()?.toString() ?? ''),
    }),
  });
  return result?.result ?? null;
}

async function openPreview(tab, input) {
  if (!tab || tab.incognito) return;
  await pruneExpired();
  const token = crypto.randomUUID();
  const key = prefix + token;
  let stored;
  if (!tab.id || typeof tab.windowId !== 'number') {
    stored = { error: '无法读取当前标签页。', createdAt: Date.now() };
  } else {
    const captured = captureDraft(input);
    stored = captured.ok
      ? {
          draft: {
            ...captured.draft,
            sourceWindowId: tab.windowId,
            sourceTabId: tab.id,
          },
          createdAt: Date.now(),
        }
      : { error: captured.reason, createdAt: Date.now() };
  }
  await chrome.storage.session.set({ [key]: stored });
  await chrome.tabs.create({
    url: chrome.runtime.getURL('preview.html#' + token),
    active: true,
  });
}

chrome.action.onClicked.addListener((tab) => {
  void (async () => {
    if (!tab?.id || tab.incognito) return;
    try {
      const page = await readPage(tab.id);
      await openPreview(tab, page ?? { title: tab.title ?? '', url: tab.url ?? '', selection: '' });
    } catch {
      await openPreview(tab, {
        title: tab.title ?? '',
        url: tab.url ?? tab.pendingUrl ?? '',
        selection: '',
      });
    }
  })();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  void (async () => {
    if (!tab || tab.incognito) return;
    if (info.menuItemId !== menuIds.selection && info.menuItemId !== menuIds.page) return;
    let page = null;
    if (tab.id) {
      try {
        page = await readPage(tab.id);
      } catch {
        page = null;
      }
    }
    const selection =
      info.menuItemId === menuIds.selection ? (page?.selection ?? info.selectionText ?? '') : '';
    await openPreview(tab, {
      title: page?.title ?? tab.title ?? '',
      url: page?.url ?? info.pageUrl ?? tab.url ?? '',
      selection,
    });
  })();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'claimDraft') return undefined;
  if (sender.id !== chrome.runtime.id) {
    sendResponse({ error: '无权读取捕获草稿。' });
    return undefined;
  }
  const token = typeof message.token === 'string' ? message.token : '';
  if (!/^[0-9a-f-]{36}$/i.test(token)) {
    sendResponse({ error: '草稿标识无效。' });
    return undefined;
  }
  const key = prefix + token;
  void (async () => {
    try {
      const stored = (await chrome.storage.session.get(key))[key];
      await chrome.storage.session.remove(key);
      if (!stored) {
        sendResponse({ error: '没有待处理的捕获内容，请重新从页面触发。' });
        return;
      }
      if (!stored.createdAt || Date.now() - stored.createdAt > draftTtl) {
        sendResponse({ error: '捕获草稿已过期，请重新从页面触发。' });
        return;
      }
      sendResponse(stored);
    } catch {
      sendResponse({ error: '无法读取临时捕获草稿。' });
    }
  })();
  return true;
});
