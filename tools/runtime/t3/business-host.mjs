// One inherited IPC channel per server. There is no listening socket or renderer API.
export function bindBusinessHost(child, tools, lifetime) {
  const calls = new Map();
  function send(message) {
    if (child.connected && !lifetime.aborted) child.send(message, () => {});
  }
  child.on('message', async (message) => {
    if (!message || lifetime.aborted || typeof message.id !== 'string') return;
    const {
      kind,
      id,
      name,
      input,
      threadId,
      runId,
      agentId,
      runtimeMode,
      goalIntent,
      client,
      conversation,
    } = message;
    const active = calls.get(id);
    if (kind === 'definitions') {
      send({ kind: 'result', id, data: tools?.definitions ?? [] });
      return;
    }
    if (kind === 'visibility') {
      try {
        const data = await tools?.visibility?.({ agentId, client });
        send({ kind: 'result', id, data: data ?? 'none' });
      } catch {
        send({ kind: 'result', id, data: 'none' });
      }
      return;
    }
    if (kind === 'cancel') active?.controller.abort();
    if (kind === 'approval') {
      const answer = message.answer;
      active?.answer?.(
        ['allow', 'deny', 'timeout', 'invalidated', 'unavailable'].includes(answer)
          ? answer
          : 'unavailable',
      );
    }
    if (kind !== 'invoke' || active) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime, controller.signal, AbortSignal.timeout(120000)]);
    const call = { controller };
    calls.set(id, call);
    async function askHost(requestId, operation, extra) {
      // Once a compose is aborted the answer is 'invalidated', never a fresh
      // prompt for a cancelled call.
      if (signal.aborted) return signal.reason?.name === 'TimeoutError' ? 'timeout' : 'invalidated';
      const answer = Promise.withResolvers();
      call.answer = answer.resolve;
      const cancel = () =>
        answer.resolve(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'invalidated');
      signal.addEventListener('abort', cancel, { once: true });
      send({ ...extra, id: requestId, operation });
      try {
        return await answer.promise;
      } finally {
        signal.removeEventListener('abort', cancel);
        delete call.answer;
      }
    }
    try {
      if (!tools) throw new Error('FORBIDDEN');
      const data = await tools.invoke(name, input, {
        threadId,
        runId,
        agentId,
        runtimeMode,
        client,
        signal,
        goalIntent,
        conversations: conversation,
        requestId: id,
        ask(operation) {
          return askHost(id, operation, { kind: 'ask' });
        },
        askPlan(summary, operation) {
          return askHost(id, operation, { kind: 'ask-plan', summary });
        },
      });
      signal.throwIfAborted();
      send({ kind: 'result', id, data });
    } catch (error) {
      const code = signal.aborted
        ? signal.reason?.name === 'TimeoutError'
          ? 'TIMEOUT'
          : 'CALL_INVALIDATED'
        : error instanceof Error && /^[A-Z_]{1,64}$/.test(error.message)
          ? error.message
          : 'INTERNAL_ERROR';
      send({ kind: 'result', id, error: code });
    } finally {
      calls.delete(id);
      call.done?.();
    }
  });
  const drain = () =>
    Promise.all(
      Array.from(
        calls.values(),
        (call) =>
          new Promise((resolve) => {
            call.done = resolve;
          }),
      ),
    );
  drain.activeCount = () => calls.size;
  return drain;
}
