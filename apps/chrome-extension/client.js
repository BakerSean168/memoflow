import { buildGroupPayload, buildPayload, previewFields } from './capture.js';
import { endpoint, profiles } from './config.js';
import { inspectUrl } from './url.js';

export const faults = {
  stopped: '服务未启动或已停止，请先启动本机演示监听器；当前未保存任何内容。',
  locked: 'Profile 已锁定，请在宿主解锁后重新确认目标。演示会在 10 秒后自动解锁。',
  denied: '连接或权限已失效，请重新确认目标并授权。',
  incompatible: '客户端与服务版本不兼容，请更新匹配版本后重试。',
  interrupted: '未收到服务回执，已保留操作标识；请重试检查回执，或取消放弃本次操作。',
  invalid: '请求无效，请检查预览字段。',
  conflict: '操作标识已用于不同的保存内容，请修改内容后重试或取消。',
};

export function failure(requestId, code, hint) {
  return {
    kind: 'error',
    requestId,
    code,
    hint: hint ?? faults[code] ?? faults.invalid,
    retryable: code === 'interrupted' || code === 'stopped',
  };
}

export function isReply(value, requestId) {
  if (!value || typeof value !== 'object' || value.requestId !== requestId) return false;
  switch (value.kind) {
    case 'ticket':
      return typeof value.ticket === 'string';
    case 'session':
      return typeof value.session === 'string';
    case 'index':
      return Array.isArray(value.items) && Array.isArray(value.knowledge);
    case 'receipt':
      return (
        typeof value.key === 'string' &&
        (value.data === null || (typeof value.data === 'object' && value.data !== null)) &&
        (value.link === undefined || value.link === null || typeof value.link === 'string')
      );
    case 'disconnected':
      return true;
    case 'error':
      return (
        typeof value.code === 'string' &&
        typeof value.hint === 'string' &&
        typeof value.retryable === 'boolean'
      );
    default:
      return false;
  }
}

export function createTransport({
  fetchImpl = (...args) => fetch(...args),
  timeoutMs = 8000,
} = {}) {
  return {
    async send(request) {
      const { requestId } = request;
      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status === 403) return failure(requestId, 'denied');
        if (response.status === 404) return failure(requestId, 'stopped');
        if (response.status === 400) return failure(requestId, 'invalid');
        if (!response.ok) return failure(requestId, 'interrupted');
        const parsed = await response.json();
        if (!isReply(parsed, requestId)) return failure(requestId, 'incompatible');
        return parsed;
      } catch {
        return failure(requestId, request.method === 'confirm' ? 'stopped' : 'interrupted');
      }
    },
  };
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stable(value[key])]),
    );
  }
  return value;
}

export function sameData(left, right) {
  return JSON.stringify(stable(left)) === JSON.stringify(stable(right));
}

export function createPreviewController({
  send,
  initialDraft,
  restrictedReason = '',
  targetProfile = profiles[0],
  clientId = crypto.randomUUID(),
  onChange,
} = {}) {
  const client = clientId;
  let session = '';
  let operationKey = null;
  const state = {
    connection: 'idle',
    busy: false,
    notice: '',
    error: null,
    targetProfile,
    draft: initialDraft ? structuredClone(initialDraft) : null,
    urlNotice: initialDraft?.urlNotice ?? null,
    fields: [],
    items: [],
    knowledge: [],
    submitted: null,
    needsReconfirm: false,
    canceled: false,
    restrictedReason,
    groupSubmitted: null,
    groupReceipt: null,
    groupError: null,
  };
  state.fields = previewFields(state.draft, state.targetProfile);

  function notify() {
    if (typeof onChange === 'function') onChange(state);
  }
  function command(profile, body) {
    return { client, requestId: crypto.randomUUID(), version: 1, profile, ...body };
  }
  function sendCommand(profile, body) {
    return send(command(profile, body));
  }
  function errorOf(reply) {
    if (reply?.kind === 'error') return reply;
    return failure(reply?.requestId ?? crypto.randomUUID(), 'incompatible');
  }
  function applyConnectionError(reply, phase) {
    session = '';
    state.items = [];
    state.knowledge = [];
    state.connection = ['stopped', 'locked', 'denied', 'incompatible', 'interrupted'].includes(
      reply.code,
    )
      ? reply.code
      : 'interrupted';
    state.error = { ...reply, phase };
    state.needsReconfirm = reply.code !== 'locked';
    state.notice = '';
  }
  function refreshFields() {
    state.fields = previewFields(state.draft, state.targetProfile);
  }

  async function doConnect(profile = state.targetProfile) {
    state.error = null;
    state.notice = '';
    if (session) {
      await sendCommand(profile, { method: 'disconnect', session });
      session = '';
    }
    const confirm = await sendCommand(profile, { method: 'confirm' });
    if (confirm.kind !== 'ticket') {
      applyConnectionError(errorOf(confirm), 'connect');
      return false;
    }
    const exchange = await sendCommand(profile, { method: 'exchange', ticket: confirm.ticket });
    if (exchange.kind !== 'session') {
      applyConnectionError(errorOf(exchange), 'connect');
      return false;
    }
    session = exchange.session;
    const list = await sendCommand(profile, { method: 'captures.list', session });
    if (list.kind !== 'index') {
      session = '';
      applyConnectionError(errorOf(list), 'connect');
      return false;
    }
    state.items = list.items;
    state.knowledge = list.knowledge;
    state.connection = 'connected';
    state.error = null;
    state.needsReconfirm = false;
    state.notice = '已连接，本窗口授权仅用于当前 Profile 的示例写入。';
    return true;
  }

  async function doList() {
    const profile = state.targetProfile;
    const reply = await sendCommand(profile, { method: 'captures.list', session });
    if (reply.kind === 'index') {
      state.items = reply.items;
      state.knowledge = reply.knowledge;
      state.notice = '';
      return true;
    }
    const error = errorOf(reply);
    if (error.code === 'invalid' || error.code === 'conflict') {
      state.error = { ...error, phase: 'list' };
      state.notice = error.hint;
      return false;
    }
    applyConnectionError(error, 'list');
    return false;
  }

  async function connect() {
    if (state.busy) return false;
    state.busy = true;
    notify();
    try {
      return await doConnect();
    } finally {
      state.busy = false;
      notify();
    }
  }

  async function refresh() {
    if (state.busy || !session) return false;
    state.busy = true;
    notify();
    try {
      return await doList();
    } finally {
      state.busy = false;
      notify();
    }
  }

  async function setProfile(profile) {
    if (!profiles.includes(profile) || profile === state.targetProfile) return false;
    const previousProfile = state.targetProfile;
    const previousSession = session;
    session = '';
    state.targetProfile = profile;
    state.items = [];
    state.knowledge = [];
    state.connection = 'idle';
    state.error = null;
    state.needsReconfirm = true;
    if (state.submitted && state.submitted.status !== 'saved') {
      state.submitted = null;
      operationKey = null;
    }
    if (state.groupSubmitted && state.groupSubmitted.status !== 'saved') {
      state.groupSubmitted = null;
      state.groupError = null;
    }
    state.notice = '目标 Profile 已切换，未完成操作须重新确认目标并重新授权。';
    refreshFields();
    notify();
    if (previousSession) {
      await sendCommand(previousProfile, { method: 'disconnect', session: previousSession });
    }
    return true;
  }

  function updateDraft(patch) {
    if (!state.draft || state.submitted) return false;
    const next = { ...state.draft, ...patch };
    if (Object.hasOwn(patch, 'source')) {
      const inspected = inspectUrl(String(patch.source ?? ''));
      if (inspected.ok) {
        next.source = inspected.source;
        next.urlNotice = {
          removedQuery: inspected.removedQuery,
          removedFragment: inspected.removedFragment,
          sensitiveParams: inspected.sensitiveParams,
        };
      } else {
        next.source = String(patch.source ?? '');
        next.urlNotice = {
          removedQuery: false,
          removedFragment: false,
          sensitiveParams: [],
          restricted: inspected.reason,
        };
      }
    }
    state.draft = next;
    state.urlNotice = next.urlNotice ?? null;
    state.error = null;
    state.notice = '';
    state.canceled = false;
    refreshFields();
    notify();
    return true;
  }

  function clearAttempt() {
    if (state.submitted?.status === 'saved') return false;
    state.submitted = null;
    operationKey = null;
    if (state.error?.phase === 'save') state.error = null;
    notify();
    return true;
  }

  async function resolveOrCreate(profile, key, data, resolveFirst) {
    if (resolveFirst) {
      const got = await sendCommand(profile, { method: 'captures.get', session, key });
      if (got.kind === 'receipt') {
        if (got.data) {
          if (sameData(got.data, data)) {
            return {
              reply: {
                kind: 'receipt',
                requestId: got.requestId,
                key,
                data: got.data,
                link: got.link,
              },
            };
          }
          return { reply: failure(got.requestId, 'conflict') };
        }
      } else if (got.kind === 'error') {
        return { reply: got };
      } else {
        return { reply: failure(got.requestId, 'incompatible') };
      }
    }
    return {
      reply: await sendCommand(profile, { method: 'captures.create', session, key, data }),
    };
  }

  function finishSaved(key, data, link) {
    state.submitted = { key, data, status: 'saved', link: link ?? null };
    operationKey = null;
    state.error = null;
    state.canceled = false;
    state.notice = '已保存，服务已返回回执。';
    const summary = {
      key,
      type: data.type,
      project: data.project,
      name: data.name,
      ...(data.type === 'group' ? {} : { source: data.source }),
    };
    state.items = [summary, ...state.items.filter((item) => item.key !== key)];
    refreshFields();
    return true;
  }

  async function doSave() {
    if (!state.draft) return false;
    if (state.submitted?.status === 'saved') return true;
    if (!session) {
      state.error = {
        ...failure(crypto.randomUUID(), 'stopped'),
        phase: 'save',
        hint: '请先确认目标并连接后再保存；当前未保存。',
      };
      notify();
      return false;
    }
    let payload;
    try {
      payload = buildPayload(state.draft, state.targetProfile);
    } catch (error) {
      state.error = {
        ...failure(crypto.randomUUID(), 'invalid'),
        phase: 'save',
        hint: error.message,
      };
      state.notice = '';
      notify();
      return false;
    }
    if (state.submitted && !sameData(state.submitted.data, payload)) {
      state.error = { ...failure(crypto.randomUUID(), 'conflict'), phase: 'save' };
      notify();
      return false;
    }
    const key = state.submitted?.key ?? operationKey ?? crypto.randomUUID();
    operationKey = key;
    const previous = state.submitted ?? { key, data: payload, status: 'pending' };
    const resolveFirst = previous.status === 'unknown';
    state.submitted = { ...previous, status: 'pending' };
    notify();
    const { reply } = await resolveOrCreate(state.targetProfile, key, payload, resolveFirst);
    if (reply.kind === 'receipt') {
      if (reply.key !== key || !sameData(reply.data, payload)) {
        state.submitted = { key, data: payload, status: 'unknown' };
        state.error = {
          ...failure(reply.requestId ?? crypto.randomUUID(), 'incompatible'),
          phase: 'save',
        };
        notify();
        return false;
      }
      return finishSaved(key, payload, reply.link);
    }
    const error = errorOf(reply);
    if (error.code === 'invalid' || error.code === 'conflict') {
      state.submitted = { key, data: payload, status: 'failed' };
      state.error = { ...error, phase: 'save' };
      state.notice = '';
      notify();
      return false;
    }
    const status = error.code === 'stopped' || error.code === 'interrupted' ? 'unknown' : 'failed';
    state.submitted = { key, data: payload, status };
    applyConnectionError(error, 'save');
    notify();
    return false;
  }

  async function save() {
    if (state.busy) return false;
    if (state.submitted?.status === 'saved') return true;
    state.busy = true;
    notify();
    try {
      return await doSave();
    } finally {
      state.busy = false;
      notify();
    }
  }

  async function retry() {
    if (state.busy) return false;
    state.busy = true;
    notify();
    try {
      const phase = state.error?.phase;
      if (state.connection !== 'connected') {
        const connected = await doConnect();
        if (!connected) return false;
      }
      if (state.submitted && state.submitted.status !== 'saved') return await doSave();
      if (phase === 'list' || phase === 'restore' || phase === 'connect') return true;
      return true;
    } finally {
      state.busy = false;
      notify();
    }
  }

  async function disconnect() {
    if (state.busy) return false;
    state.busy = true;
    notify();
    try {
      if (session) {
        await sendCommand(state.targetProfile, { method: 'disconnect', session });
      }
      session = '';
      state.items = [];
      state.knowledge = [];
      state.connection = 'idle';
      state.error = null;
      state.needsReconfirm = false;
      state.notice = '已断开并撤销本窗口连接。';
      return true;
    } finally {
      state.busy = false;
      notify();
    }
  }

  function cancel() {
    if (state.busy) return false;
    if (!state.draft || state.submitted?.status === 'saved') return false;
    state.canceled = true;
    state.draft = null;
    state.urlNotice = null;
    state.fields = [];
    state.submitted = null;
    operationKey = null;
    state.error = null;
    state.notice = '已取消，未保存任何内容。';
    notify();
    return true;
  }

  async function simulateFault(fault) {
    if (state.busy || !session) return false;
    state.busy = true;
    notify();
    try {
      const reply = await sendCommand(state.targetProfile, {
        method: 'fixture.fail',
        session,
        fault,
      });
      applyConnectionError(errorOf(reply), 'fault');
      notify();
      return false;
    } finally {
      state.busy = false;
      notify();
    }
  }

  async function getCapture(key) {
    if (state.busy) return { ok: false, error: null };
    state.busy = true;
    notify();
    try {
      if (!session) {
        state.error = {
          ...failure(crypto.randomUUID(), 'stopped'),
          phase: 'restore',
          hint: '请先确认目标并连接后再查看保存内容。',
        };
        return { ok: false, error: state.error };
      }
      const reply = await sendCommand(state.targetProfile, {
        method: 'captures.get',
        session,
        key,
      });
      if (reply.kind === 'receipt') {
        if (!reply.data) {
          state.notice = '未找到该保存项。';
          return { ok: false, error: null };
        }
        return { ok: true, data: reply.data, link: reply.link ?? null };
      }
      const error = errorOf(reply);
      if (error.code === 'invalid' || error.code === 'conflict') {
        state.error = { ...error, phase: 'restore' };
        state.notice = error.hint;
        return { ok: false, error: state.error };
      }
      applyConnectionError(error, 'restore');
      return { ok: false, error };
    } finally {
      state.busy = false;
      notify();
    }
  }

  function finishGroupSaved(key, data, link) {
    state.groupSubmitted = { key, data, status: 'saved', link: link ?? null };
    state.groupReceipt = { key, data, link: link ?? null };
    state.groupError = null;
    const summary = { key, type: 'group', project: data.project, name: data.name };
    state.items = [summary, ...state.items.filter((item) => item.key !== key)];
    state.notice = '标签组已保存，服务已返回回执。';
    return true;
  }

  async function doSaveGroup(groupDraft) {
    if (!session) {
      state.groupError = {
        ...failure(crypto.randomUUID(), 'stopped'),
        phase: 'save',
        hint: '请先确认目标并连接后再保存标签组；当前未保存。',
      };
      notify();
      return false;
    }
    let payload;
    try {
      payload = buildGroupPayload(groupDraft);
    } catch (error) {
      state.groupError = {
        ...failure(crypto.randomUUID(), 'invalid'),
        phase: 'save',
        hint: error.message,
      };
      notify();
      return false;
    }
    if (state.groupSubmitted?.status === 'saved' && sameData(state.groupSubmitted.data, payload)) {
      return true;
    }
    let previous =
      state.groupSubmitted && sameData(state.groupSubmitted.data, payload)
        ? state.groupSubmitted
        : null;
    const key = previous?.key ?? crypto.randomUUID();
    const resolveFirst = previous?.status === 'unknown';
    previous = previous ?? { key, data: payload, status: 'pending' };
    state.groupSubmitted = { ...previous, key, data: payload, status: 'pending' };
    state.groupError = null;
    notify();
    const { reply } = await resolveOrCreate(state.targetProfile, key, payload, resolveFirst);
    if (reply.kind === 'receipt') {
      if (reply.key !== key || !sameData(reply.data, payload)) {
        state.groupSubmitted = { key, data: payload, status: 'unknown' };
        state.groupError = {
          ...failure(reply.requestId ?? crypto.randomUUID(), 'incompatible'),
          phase: 'save',
        };
        return false;
      }
      return finishGroupSaved(key, payload, reply.link);
    }
    const error = errorOf(reply);
    if (error.code === 'invalid' || error.code === 'conflict') {
      state.groupSubmitted = { key, data: payload, status: 'failed' };
      state.groupError = { ...error, phase: 'save' };
      return false;
    }
    const status = error.code === 'stopped' || error.code === 'interrupted' ? 'unknown' : 'failed';
    state.groupSubmitted = { key, data: payload, status };
    applyConnectionError(error, 'save');
    state.groupError = { ...error, phase: 'save' };
    return false;
  }

  async function saveGroup(groupDraft) {
    if (state.busy) return false;
    state.busy = true;
    notify();
    try {
      return await doSaveGroup(groupDraft);
    } finally {
      state.busy = false;
      notify();
    }
  }

  async function retryGroup() {
    if (state.busy || !state.groupSubmitted) return false;
    state.busy = true;
    notify();
    try {
      if (state.connection !== 'connected') {
        const connected = await doConnect();
        if (!connected) return false;
      }
      return await doSaveGroup(state.groupSubmitted.data);
    } finally {
      state.busy = false;
      notify();
    }
  }

  return {
    state,
    connect,
    refresh,
    setProfile,
    updateDraft,
    clearAttempt,
    save,
    retry,
    disconnect,
    cancel,
    simulateFault,
    getCapture,
    saveGroup,
    retryGroup,
    isConnected: () => Boolean(session),
  };
}
