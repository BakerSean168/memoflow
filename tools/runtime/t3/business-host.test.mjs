import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { bindBusinessHost } from './business-host.mjs';

function fixture(tools) {
  const child = new EventEmitter();
  child.connected = true;
  child.send = (message) => child.emit('reply', message);
  const drain = bindBusinessHost(child, tools, new AbortController().signal);
  async function request(message) {
    const reply = once(child, 'reply');
    child.emit('message', { id: 'one', ...message });
    return (await reply)[0];
  }
  return { request, drain };
}

test('passes only authenticated identity to discovery and hides tools on storage failure', async () => {
  const { request } = fixture({
    async visibility(identity) {
      if (!identity.client) throw new Error('private data');
      assert.deepEqual(identity, { agentId: undefined, client: { sessionId: 'session' } });
      return 'read';
    },
  });
  assert.equal(
    (
      await request({
        kind: 'visibility',
        client: { sessionId: 'session' },
        input: { agentId: 'fake' },
      })
    ).data,
    'read',
  );
  assert.deepEqual(await request({ kind: 'visibility' }), {
    kind: 'result',
    id: 'one',
    data: 'none',
  });
});

test('preserves thread limits, bounded conversation projection and approval outcome over IPC', async () => {
  const conversation = { kind: 'list', conversations: [] };
  const { request, drain } = fixture({
    async invoke(name, input, caller) {
      assert.equal(caller.runtimeMode, 'approval-required');
      assert.equal(caller.requestId, 'one');
      assert.deepEqual(caller.conversations, conversation);
      return caller.ask('goal.create');
    },
  });
  for (const answer of ['allow', 'deny', 'unavailable', 'invalidated', 'unexpected']) {
    assert.deepEqual(
      await request({
        kind: 'invoke',
        runtimeMode: 'approval-required',
        conversation,
        input: { runtimeMode: 'full-access' },
      }),
      { kind: 'ask', id: 'one', operation: 'goal.create' },
    );
    assert.equal(
      (await request({ kind: 'approval', answer })).data,
      answer === 'unexpected' ? 'unavailable' : answer,
    );
    await drain();
  }
});

test('invalidates cancelled approval without turning it into a user denial', async () => {
  const { request, drain } = fixture({
    invoke: (_name, _input, caller) => caller.ask('task.delete_permanent'),
  });
  assert.equal((await request({ kind: 'invoke' })).kind, 'ask');
  assert.equal((await request({ kind: 'cancel' })).error, 'CALL_INVALIDATED');
  await drain();
  assert.equal(drain.activeCount(), 0);
});
