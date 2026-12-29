// One inherited IPC channel per server. There is no listening socket or renderer API.
export function bindBusinessHost(child, tools, lifetime) {
  const calls = new Map();
  function send(message) {
    if (child.connected && !lifetime.aborted) child.send(message, () => {});
  }
  child.on('message', async (message) => {
    if (!message || lifetime.aborted || typeof message.id !== 'string') return;
    const { kind, id, name, input, threadId, runId, agentId, goalIntent, client, conversation } =
      message;
    const active = calls.get(id);
    if (kind === 'definitions') {
      send({ kind: 'result', id, data: tools?.definitions ?? [] });
      return;
    }
    if (kind === 'cancel') active?.controller.abort();
    if (kind === 'approval') active?.answer?.(message.allowed === true ? 'allow' : 'deny');
    if (kind !== 'invoke' || active) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([lifetime, controller.signal, AbortSignal.timeout(120000)]);
    const call = { controller };
    calls.set(id, call);
    try {
      if (!tools) throw new Error('FORBIDDEN');
      const data = await tools.invoke(name, input, {
        threadId,
        runId,
        agentId,
        client,
        signal,
        goalIntent,
        conversation,
        requestId: id,
        async ask(operation) {
          signal.throwIfAborted();
          const answer = Promise.withResolvers();
          call.answer = answer.resolve;
          const cancel = () => answer.resolve('timeout');
          signal.addEventListener('abort', cancel, { once: true });
          send({ kind: 'ask', id, operation });
          try {
            return await answer.promise;
          } finally {
            signal.removeEventListener('abort', cancel);
            delete call.answer;
          }
        },
      });
      signal.throwIfAborted();
      send({ kind: 'result', id, data });
    } catch (error) {
      const code =
        error instanceof Error && /^[A-Z_]{1,64}$/.test(error.message)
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
