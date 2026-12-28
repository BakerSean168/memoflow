import { computed, ref } from 'vue';
import {
  endpoint,
  failure,
  profile,
  replySchema,
  type Fault,
  type LocalTransport,
  type Reply,
  type Request,
  type Task,
  type Write,
} from './protocol';

export const loopbackTransport: LocalTransport = {
  async send(request) {
    const { requestId } = request;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        mode: 'same-origin',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(5000),
        keepalive: request.method === 'disconnect',
      });
      if (response.status === 403) return failure(requestId, 'denied');
      if (response.status === 404) return failure(requestId, 'stopped');
      const result = replySchema.safeParse(await response.json());
      if (!result.success || result.data.requestId !== requestId)
        return failure(requestId, 'incompatible');
      return result.data;
    } catch {
      return failure(requestId, request.method === 'confirm' ? 'stopped' : 'interrupted');
    }
  },
};

type Command<T> = T extends Request ? Omit<T, 'requestId' | 'client' | 'version'> : never;

export function useLocalProfile(transport: LocalTransport) {
  const client = crypto.randomUUID();
  const state = ref<Fault | 'idle' | 'connected'>('idle');
  const tasks = ref<Task[]>([]);
  const query = ref('');
  const draft = ref<Write>();
  const notice = ref('');
  const busy = ref(false);
  const matches = computed(() =>
    tasks.value.filter((task) =>
      task.name.toLowerCase().includes(query.value.trim().toLowerCase()),
    ),
  );
  let session = '';
  let generation = 0;

  function send(command: Command<Request>) {
    return transport.send({ ...command, requestId: crypto.randomUUID(), client, version: 1 });
  }
  function clearData() {
    session = '';
    tasks.value = [];
    query.value = '';
    draft.value = undefined;
    notice.value = '';
  }

  function disconnect() {
    generation++;
    if (session) void send({ method: 'disconnect', session });
    clearData();
    state.value = 'idle';
    busy.value = false;
  }

  function receive(result: Reply) {
    if (result.kind === 'snapshot') {
      tasks.value = result.tasks;
      state.value = 'connected';
      if (result.committed) {
        draft.value = undefined;
        query.value = '';
        notice.value = '已确认保存，已读回最新任务。';
      } else if (
        draft.value &&
        !tasks.value.some(
          (task) => task.id === draft.value?.task && task.version === draft.value?.expectedVersion,
        )
      ) {
        notice.value = '任务已变更。请复制草稿，再取消编辑并核对最新版本。';
      }
      return;
    }
    const code = result.kind === 'error' ? result.code : 'incompatible';
    if (code === 'invalid' || code === 'conflict') {
      notice.value = failure(result.requestId, code).hint;
      return;
    }
    const unsaved = code === 'interrupted' || code === 'stopped' ? draft.value : undefined;
    if (session) void send({ method: 'disconnect', session });
    clearData();
    draft.value = unsaved;
    state.value = code;
  }

  async function run(operation: () => Promise<Reply>) {
    if (busy.value) return;
    const current = generation;
    busy.value = true;
    try {
      const result = await operation();
      if (current === generation) receive(result);
    } finally {
      if (current === generation) busy.value = false;
    }
  }

  function list() {
    return send({ method: 'tasks.list', session, receipt: draft.value?.key });
  }
  function confirm() {
    const current = generation;
    return run(async () => {
      const ticket = await send({ method: 'confirm', profile });
      if (ticket.kind !== 'ticket' || current !== generation) return ticket;
      const grant = await send({ method: 'exchange', ticket: ticket.ticket });
      if (grant.kind !== 'session') return grant;
      if (current !== generation) return send({ method: 'disconnect', session: grant.session });
      session = grant.session;
      return list();
    });
  }
  function refresh() {
    return session ? run(list) : undefined;
  }
  function edit(task: Task) {
    notice.value = '';
    draft.value = {
      key: crypto.randomUUID(),
      task: task.id,
      name: task.name,
      expectedVersion: task.version,
    };
  }
  function save() {
    const write = draft.value;
    if (!session || !write?.name.trim()) return;
    return run(() => send({ method: 'tasks.rename', session, ...write }));
  }
  function simulate(fault: Fault) {
    if (!session) return;
    return run(() => send({ method: 'fixture.fail', session, fault }));
  }
  return {
    state,
    query,
    matches,
    draft,
    notice,
    busy,
    confirm,
    refresh,
    edit,
    save,
    disconnect,
    simulate,
  };
}
