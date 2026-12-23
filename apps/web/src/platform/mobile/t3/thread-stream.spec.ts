import { describe, expect, it } from 'vitest';
import {
  applyShellDelta,
  applyThreadItem,
  createThreadStream,
  deriveMobileT3PendingRequests,
  lookupMobileT3RuntimeRequest,
  type MobileT3ThreadItemLike,
  type MobileT3ThreadState,
} from './thread-stream';
import { MOBILE_T3_USER_INPUT_DESKTOP_HINT } from './channel-types';

function shellSnapshot(sequence: number, threads: Array<Record<string, unknown>>) {
  return {
    snapshotSequence: sequence,
    threads: threads.map((thread) => ({
      id: 'thread-1',
      projectId: 'project-1',
      title: 'Initial',
      status: 'idle',
      updatedAt: '2026-01-01T00:00:00.000Z',
      branch: null,
      ...thread,
    })),
  };
}

function threadState(overrides: Partial<MobileT3ThreadState> = {}): MobileT3ThreadState {
  return {
    threadId: 'thread-1',
    projection: { thread: { id: 'thread-1' }, turnItems: [] },
    sequence: 0,
    status: 'snapshot',
    generation: 1,
    ...overrides,
  };
}

describe('applyShellDelta', () => {
  it('applies ordered thread deltas and ignores stale sequences', () => {
    const base = shellSnapshot(5, []);
    const added = applyShellDelta(base, {
      kind: 'thread.updated',
      sequence: 6,
      location: 'active',
      thread: {
        id: 'thread-2',
        projectId: 'project-1',
        title: 'New thread',
        status: 'running',
        updatedAt: '2026-01-02T00:00:00.000Z',
        branch: 'feat/a',
      },
    });
    expect(added.snapshotSequence).toBe(6);
    expect(added.threads).toHaveLength(1);
    expect(added.threads[0]?.title).toBe('New thread');

    const patched = applyShellDelta(added, {
      kind: 'thread.patched',
      sequence: 7,
      location: 'active',
      threadId: 'thread-2',
      patch: { title: 'Renamed' },
    });
    expect(patched.threads[0]?.title).toBe('Renamed');
    expect(patched.snapshotSequence).toBe(7);

    // Stale sequence never mutates the snapshot.
    expect(
      applyShellDelta(patched, {
        kind: 'thread.removed',
        sequence: 7,
        location: 'active',
        threadId: 'thread-2',
      }),
    ).toBe(patched);
    expect(
      applyShellDelta(patched, {
        kind: 'thread.removed',
        sequence: 3,
        location: 'active',
        threadId: 'thread-2',
      }).threads[0]?.id,
    ).toBe('thread-2');
  });

  it('moves archive-located rows out of the active list and removes rows', () => {
    const base = shellSnapshot(1, [{ id: 'thread-a' }, { id: 'thread-b' }]);
    const archived = applyShellDelta(base, {
      kind: 'thread.patched',
      sequence: 2,
      location: 'archive',
      threadId: 'thread-a',
      patch: {},
    });
    expect(archived.threads.map((thread) => thread.id)).toEqual(['thread-b']);

    const removed = applyShellDelta(archived, {
      kind: 'thread.removed',
      sequence: 3,
      location: 'active',
      threadId: 'thread-b',
    });
    expect(removed.threads).toEqual([]);
  });

  it('accepts a nested snapshot item and advances cursor/project events', () => {
    const next = applyShellDelta(shellSnapshot(1, []), {
      kind: 'snapshot',
      snapshot: shellSnapshot(9, [{ id: 'thread-9', title: 'From snapshot' }]),
    });
    expect(next.snapshotSequence).toBe(9);
    expect(next.threads[0]?.title).toBe('From snapshot');

    expect(applyShellDelta(next, { kind: 'cursor', sequence: 10 })).toEqual({
      snapshotSequence: 10,
      threads: next.threads,
    });
    expect(
      applyShellDelta(next, { kind: 'project.updated', sequence: 11, project: { id: 'p' } })
        .threads,
    ).toBe(next.threads);
  });
});

describe('applyThreadItem', () => {
  it('folds text-delta chunks into the projection turn item', () => {
    const first = applyThreadItem(threadState(), {
      kind: 'text-delta',
      sequence: 4,
      target: 'agent_message',
      id: 'item-1',
      offset: 0,
      chunk: 'hello',
      done: true,
    });
    const projection = first.projection as { turnItems: Array<Record<string, unknown>> };
    expect(projection.turnItems).toEqual([
      { id: 'item-1', type: 'agent_message', streaming: false, content: 'hello' },
    ]);

    const second = applyThreadItem(
      { ...first, sequence: 3 },
      {
        kind: 'text-delta',
        sequence: 5,
        target: 'agent_message',
        id: 'item-1',
        offset: 5,
        chunk: ' world',
      },
    );
    const items = (second.projection as { turnItems: Array<Record<string, unknown>> }).turnItems;
    expect(items[0]?.content).toBe('hello world');
    expect(items[0]?.streaming).toBe(true);
    expect(second.sequence).toBe(5);
  });

  it('ignores stale thread sequences and snapshots replace the projection', () => {
    const state = threadState({ projection: { thread: { id: 'thread-old' }, turnItems: [] } });
    const snapshot = applyThreadItem(state, {
      kind: 'snapshot',
      snapshotSequence: 12,
      projection: { thread: { id: 'thread-new' }, turnItems: [] },
    });
    expect(snapshot.sequence).toBe(12);
    expect(snapshot.projection).toEqual({ thread: { id: 'thread-new' }, turnItems: [] });
    expect(
      applyThreadItem(snapshot, {
        kind: 'event',
        sequence: 11,
        event: { type: 'thread.updated', payload: { thread: { id: 'stale' } } },
      }),
    ).toBe(snapshot);
  });

  it('updates thread metadata from a thread.updated event', () => {
    const next = applyThreadItem(threadState(), {
      kind: 'event',
      sequence: 7,
      event: { type: 'thread.updated', payload: { thread: { id: 'thread-1', title: 'Renamed' } } },
    });
    expect((next.projection as { thread: Record<string, unknown> }).thread.title).toBe('Renamed');
    expect(next.status).toBe('live');
  });
});

describe('createThreadStream generation isolation', () => {
  it('merges shell updates into the read-only thread list until loaded', () => {
    const seen: readonly string[][] = [];
    const stream = createThreadStream({
      onShell: (state) => {
        (seen as string[][]).push(state.threads.map((thread) => thread.title));
      },
    });
    stream.setGeneration(1);
    expect(stream.getShellState().loaded).toBe(false);

    stream.ingest({
      type: 'shell',
      generation: 1,
      item: {
        kind: 'snapshot',
        snapshot: shellSnapshot(3, [{ id: 'thread-1', title: 'First' }]),
      },
    });
    expect(stream.getShellState().loaded).toBe(true);
    expect(stream.getShellState().threads).toEqual([
      {
        id: 'thread-1',
        projectId: 'project-1',
        title: 'First',
        status: 'idle',
        updatedAt: '2026-01-01T00:00:00.000Z',
        branch: null,
      },
    ]);

    stream.ingest({
      type: 'shell',
      generation: 1,
      item: {
        kind: 'thread.patched',
        sequence: 4,
        location: 'active',
        threadId: 'thread-1',
        patch: { title: 'Second' },
      },
    });
    expect(stream.getShellState().threads[0]?.title).toBe('Second');
    expect(seen).toEqual([[], ['First'], ['Second']]);
  });

  it('drops late frames from a superseded generation', () => {
    const dropped: string[] = [];
    const stream = createThreadStream({ onDropped: (reason) => dropped.push(reason) });
    stream.setGeneration(2);
    stream.selectThread('thread-1', 2);
    stream.ingest({
      type: 'thread',
      generation: 2,
      item: { kind: 'snapshot', snapshotSequence: 1, projection: { thread: { id: 'thread-1' } } },
    });
    stream.setGeneration(3);

    const late: MobileT3ThreadItemLike = {
      kind: 'text-delta',
      sequence: 2,
      target: 'agent_message',
      id: 'item-1',
      offset: 0,
      chunk: 'stale',
    };
    expect(stream.ingest({ type: 'thread', generation: 2, item: late })).toBe(false);
    expect(stream.getThreadState().projection).toBeNull();
    expect(dropped).toEqual(['stale-generation']);

    stream.ingest({
      type: 'thread',
      generation: 3,
      item: { kind: 'snapshot', snapshotSequence: 9, projection: { thread: { id: 't' } } },
    });
    expect(stream.getThreadState().sequence).toBe(9);
  });

  it('selecting another thread resets selected thread state; clearing returns idle', () => {
    const stream = createThreadStream();
    stream.setGeneration(1);
    stream.selectThread('thread-1', 1);
    stream.ingest({
      type: 'thread',
      generation: 1,
      item: { kind: 'snapshot', snapshotSequence: 2, projection: { thread: { id: 'thread-1' } } },
    });
    stream.selectThread('thread-2', 1);
    expect(stream.getThreadState()).toMatchObject({ threadId: 'thread-2', projection: null });

    stream.selectThread(null, 1);
    expect(stream.getThreadState()).toMatchObject({
      threadId: null,
      status: 'idle',
      projection: null,
      sequence: 0,
    });
  });

  it('drops late frames after dispose and clears state', () => {
    const dropped: string[] = [];
    const stream = createThreadStream({ onDropped: (reason) => dropped.push(reason) });
    stream.setGeneration(1);
    stream.selectThread('thread-1', 1);
    stream.dispose();
    expect(stream.ingest({ type: 'thread', generation: 1, item: { kind: 'synchronized' } })).toBe(
      false,
    );
    expect(dropped).toEqual(['disposed']);
    expect(stream.getThreadState().threadId).toBeNull();
  });
});

describe('mobile T3 live projection helpers (C-a-3b)', () => {
  it('adds the shell pendingRuntimeRequest summary to thread rows and clears it', () => {
    const stream = createThreadStream();
    stream.setGeneration(1);
    stream.ingest({
      type: 'shell',
      generation: 1,
      item: {
        kind: 'snapshot',
        snapshot: {
          snapshotSequence: 3,
          threads: [
            {
              id: 'thread-1',
              projectId: 'project-1',
              title: 'First',
              status: 'running',
              updatedAt: '2026-01-01T00:00:00.000Z',
              branch: null,
              pendingRuntimeRequest: {
                id: 'req-1',
                kind: 'tool_call',
                createdAt: '2026-01-01T00:00:00.000Z',
                blocking: true,
              },
            },
          ],
        },
      },
    });
    expect(stream.getShellState().threads[0]?.pendingRuntimeRequest).toEqual({
      id: 'req-1',
      kind: 'tool_call',
      createdAt: '2026-01-01T00:00:00.000Z',
      blocking: true,
    });

    stream.ingest({
      type: 'shell',
      generation: 1,
      item: {
        kind: 'thread.patched',
        sequence: 4,
        location: 'active',
        threadId: 'thread-1',
        patch: { pendingRuntimeRequest: null, status: 'idle' },
      },
    });
    expect(stream.getShellState().threads[0]?.pendingRuntimeRequest).toBeUndefined();
    expect(stream.getShellState().threads[0]?.status).toBe('idle');
  });

  it('derives pending approvals and user input hints from the single projection source', () => {
    const projection = {
      thread: { id: 'thread-1' },
      runtimeRequests: [
        {
          id: 'req-a',
          kind: 'tool_call',
          status: 'pending',
          responseCapability: { type: 'live' },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'req-resolved',
          kind: 'tool_call',
          status: 'resolved',
          responseCapability: { type: 'live' },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'req-old',
          kind: 'tool_call',
          status: 'pending',
          responseCapability: { type: 'not_resumable' },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'req-in',
          kind: 'user_input',
          status: 'pending',
          responseCapability: { type: 'live' },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'req-auth',
          kind: 'auth_refresh',
          status: 'pending',
          responseCapability: { type: 'live' },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      turnItems: [
        {
          id: 'item-a',
          type: 'approval_request',
          requestId: 'req-a',
          prompt: 'Run tests',
          reason: 'tool',
          appName: 'shell',
        },
        { id: 'item-in', type: 'user_input_request', requestId: 'req-in', questions: [] },
      ],
    };
    const pending = deriveMobileT3PendingRequests(projection);
    expect(pending.approvals).toEqual([
      {
        requestId: 'req-a',
        requestKind: 'tool_call',
        createdAt: '2026-01-01T00:00:00.000Z',
        detail: 'Run tests',
        reason: 'tool',
        appName: 'shell',
        responseCapability: 'live',
        canRespond: true,
      },
      {
        requestId: 'req-old',
        requestKind: 'tool_call',
        createdAt: '2026-01-01T00:00:00.000Z',
        responseCapability: 'not_resumable',
        canRespond: false,
      },
    ]);
    // user_input is never shaped as an approval; it carries the desktop hint.
    expect(pending.userInputs).toHaveLength(1);
    expect(pending.userInputs[0]).toMatchObject({
      requestId: 'req-in',
      desktopHint: MOBILE_T3_USER_INPUT_DESKTOP_HINT,
    });
    expect(pending.approvals.map((a) => a.requestId)).not.toContain('req-in');
  });

  it('applies incremental runtime-request.updated and turn-item.updated events to the projection', () => {
    const base = threadState({
      projection: { thread: { id: 'thread-1' }, runtimeRequests: [], turnItems: [] },
    });
    const withRequest = applyThreadItem(base, {
      kind: 'event',
      sequence: 4,
      event: {
        type: 'runtime-request.updated',
        payload: {
          id: 'req-1',
          kind: 'tool_call',
          status: 'pending',
          responseCapability: { type: 'live' },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });
    expect(deriveMobileT3PendingRequests(withRequest.projection).approvals).toHaveLength(1);

    const completed = applyThreadItem(withRequest, {
      kind: 'event',
      sequence: 5,
      event: {
        type: 'runtime-request.updated',
        payload: {
          id: 'req-1',
          kind: 'tool_call',
          status: 'resolved',
          responseCapability: { type: 'live' },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
    });
    expect(deriveMobileT3PendingRequests(completed.projection).approvals).toEqual([]);
    expect(lookupMobileT3RuntimeRequest(completed.projection, 'req-1').kind).toBe('handled');
    expect(lookupMobileT3RuntimeRequest(completed.projection, 'forged').kind).toBe('unknown');

    const withCard = applyThreadItem(completed, {
      kind: 'event',
      sequence: 6,
      event: {
        type: 'turn-item.updated',
        payload: { id: 'card-1', type: 'approval_request', requestId: 'req-2', prompt: 'Go' },
      },
    });
    expect(
      (withCard.projection as { turnItems: ReadonlyArray<{ id: string }> }).turnItems.map(
        (i) => i.id,
      ),
    ).toEqual(['card-1']);
  });

  it('reads the pending summary from shell deltas on existing rows', () => {
    const stream = createThreadStream();
    stream.setGeneration(1);
    stream.ingest({
      type: 'shell',
      generation: 1,
      item: {
        kind: 'snapshot',
        snapshot: shellSnapshot(1, [{ id: 'thread-1' }]),
      },
    });
    stream.ingest({
      type: 'shell',
      generation: 1,
      item: {
        kind: 'thread.updated',
        sequence: 2,
        location: 'active',
        thread: {
          id: 'thread-1',
          projectId: 'project-1',
          title: 'First',
          status: 'running',
          updatedAt: '2026-01-01T00:00:00.000Z',
          branch: null,
          pendingRuntimeRequest: {
            id: 'req-2',
            kind: 'user_input',
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        },
      },
    });
    expect(stream.getShellState().threads[0]?.pendingRuntimeRequest).toEqual({
      id: 'req-2',
      kind: 'user_input',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  });
});
