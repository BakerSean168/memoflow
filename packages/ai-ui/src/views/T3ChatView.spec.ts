import { mount, flushPromises } from '@vue/test-utils';
import { shallowRef } from 'vue';
import { it, expect, vi } from 'vitest';
import { T3_CLIENT_KEY } from '../ai-ui-host';
import T3ChatView from './T3ChatView.vue';

it('opens an empty T3 history, sends through the selected instance and releases both subscriptions', async () => {
  const stopShell = vi.fn(),
    stopThread = vi.fn();
  const client = {
    shell: vi.fn((receive) => {
      receive({ threads: [], archivedThreads: [] });
      return stopShell;
    }),
    thread: vi.fn(() => stopThread),
    onProviders: vi.fn((receive) => {
      receive([
        {
          instanceId: 'agent',
          enabled: true,
          installed: true,
          driver: 'acp',
          models: [{ slug: 'model', name: 'Model' }],
        },
      ]);
      return vi.fn();
    }),
    scratch: vi.fn(async () => ({ projectId: 'scratch' })),
    command: vi.fn(async (_input: Record<string, unknown>) => ({ sequence: 1 })),
  };
  const view = mount(T3ChatView, {
    global: { provide: { [T3_CLIENT_KEY as symbol]: shallowRef(client) } },
  });
  await flushPromises();
  expect(view.vm.conversationList).toEqual([]);
  await view.get('select').setValue(JSON.stringify(['agent', 'model']));
  await view.get('textarea').setValue('hello');
  await view.get('form').trigger('submit');
  await flushPromises();
  const first = client.command.mock.calls[0]![0];
  expect(first).toMatchObject({
    type: 'thread.create',
    projectId: 'scratch',
    runtimeMode: 'approval-required',
    modelSelection: { instanceId: 'agent', model: 'model' },
  });
  expect(client.command.mock.calls[1]![0]).toMatchObject({
    type: 'message.dispatch',
    threadId: first.threadId,
    text: 'hello',
  });
  expect(client.thread).toHaveBeenCalledWith(
    first.threadId,
    expect.any(Function),
    expect.any(Function),
  );
  view.vm.startNewConversation();
  expect(stopThread).toHaveBeenCalledOnce();
  view.unmount();
  expect(stopShell).toHaveBeenCalledOnce();
});

it('keeps queued messages out of the timeline and routes answers to the active T3 request', async () => {
  const command = vi.fn(async () => ({ sequence: 1 }));
  const client = {
    command,
    onProviders: () => vi.fn(),
    shell(receive: (data: unknown) => void) {
      receive({
        threads: [
          {
            id: 't',
            title: 'chat',
            activeRunId: 'run',
            modelSelection: { instanceId: 'a', model: 'm' },
          },
        ],
        archivedThreads: [],
      });
      return vi.fn();
    },
    thread(id: string, receive: (data: unknown) => void) {
      receive({
        thread: { id },
        messages: [{ id: 'msg', role: 'user', text: 'next' }],
        queue: { rows: [{ messageId: 'msg', runId: 'later', text: 'next', moves: [] }] },
        pending: {
          approvals: [],
          userInputs: [
            {
              requestId: 'ask',
              responseCapability: 'live',
              questions: [
                {
                  id: 'choice',
                  question: 'Choose',
                  options: [{ label: 'First', value: ' exact ' }],
                },
              ],
            },
          ],
        },
      });
      return vi.fn();
    },
  };
  const view = mount(T3ChatView, {
    global: {
      provide: { [T3_CLIENT_KEY as symbol]: shallowRef(client) },
      stubs: { T3MessageList: true },
    },
  });
  view.vm.selectConversation({ id: 't' });
  await flushPromises();
  expect(view.getComponent({ name: 'T3MessageList' }).props('messages')).toEqual([]);
  await view.get('input[type=radio]').setValue();
  await view.get('form').trigger('submit');
  await flushPromises();
  expect(command).toHaveBeenCalledWith({
    type: 'runtime-request.respond',
    threadId: 't',
    requestId: 'ask',
    drafts: { choice: { customAnswer: '', selectedOptionValues: [' exact '] } },
  });
  await view.get('aside[aria-label="队列"] button').trigger('click');
  expect(command).toHaveBeenCalledWith({
    type: 'queued-run.cancel',
    threadId: 't',
    runId: 'later',
  });
  await view.get('textarea[aria-label="消息"]').setValue('later');
  await view.get('textarea[aria-label="消息"]').trigger('keydown.enter', { altKey: true });
  expect(command).toHaveBeenLastCalledWith(
    expect.objectContaining({
      type: 'message.dispatch',
      dispatchMode: { type: 'queue_after_active' },
    }),
  );
  view.unmount();
});
