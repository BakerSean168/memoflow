import {
  HandoffSelectionSchema,
  selectableHandoffText,
  type HandoffSelection,
} from '@memoflow/ai-contracts';
import type { AssistantRuntimeEvent, LocalAgentConnection } from '@memoflow/ai-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalAgentSqlite } from '../../testing/local-agent-sqlite';
import { LocalAgentRepository } from '../infrastructure/adapters/powersync/local-agent.repository';
import { LocalAgentRuntime } from './local-agent-runtime';
import type { NativeAgentEvent } from './native-events';
import {
  buildContextHandoff,
  markerOnlyHandoff,
  reconcileHandoffReceipt,
  selectedHandoffItems,
  handoffReferences,
} from './native-handoff';
import { allocateNativeContext } from './native-context';

/**
 * In-thread Agent switch (#1325 slice 3), with T3 `provider.switch` as the oracle.
 *
 * T3 keeps the Thread and its history when the provider changes, blocks the
 * switch while a turn is active, and hands the new provider a bounded digest of
 * what ran before the switch. These tests pin the same invariants against the
 * real SQLite store and a scripted driver.
 */

const codexBinary = process.platform === 'win32' ? 'codex.exe' : 'codex';
const claudeBinary = process.platform === 'win32' ? 'claude.exe' : 'claude';
const databases: ReturnType<typeof createLocalAgentSqlite>[] = [];
const homes: string[] = [];
afterEach(async () => {
  databases.splice(0).forEach((db) => db.close());
  await Promise.all(
    homes.splice(0).map((home) => rm(home, { recursive: true, force: true, maxRetries: 3 })),
  );
});

async function home() {
  const directory = await mkdtemp(join(tmpdir(), 'mf-switch-'));
  await writeFile(join(directory, claudeBinary), 'fixture', { mode: 0o755 });
  // Synthetic cached identities keep both directions independent of the runner's login.
  await writeFile(
    join(directory, 'auth.json'),
    JSON.stringify({ tokens: { account_id: 'fixture-owner' } }),
  );
  await writeFile(
    join(directory, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { expiresAt: 0 } }),
  );
  homes.push(directory);
  return directory;
}

/** Two independent Agents, each recording the context it was handed. */
function scriptedDriver(log: { connectionId: string; context?: unknown; session?: string }[]) {
  return (connection: LocalAgentConnection) => ({
    async *run(input: {
      additionalContext?: Record<string, { value: string }>;
      nativeSessionId?: string | null;
    }): AsyncGenerator<NativeAgentEvent> {
      log.push({
        connectionId: connection.id,
        ...(input.additionalContext ? { context: input.additionalContext } : {}),
        ...(input.nativeSessionId ? { session: input.nativeSessionId } : {}),
      });
      yield {
        type: 'session',
        nativeSessionId: `native-${connection.id}`,
        accountFingerprint: 'a',
      };
      yield { type: 'delta', content: `reply from ${connection.driver}` };
      yield { type: 'completed' };
    },
    cancel() {},
    async close() {},
    respond: () => false,
    async probe() {
      return { status: 'ready' as const, models: [{ id: 'model', name: 'Model' }] };
    },
  });
}

async function drain(stream: AsyncIterable<AssistantRuntimeEvent>) {
  const events: AssistantRuntimeEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

async function visibleSelection(
  store: LocalAgentRepository,
  id: string,
): Promise<HandoffSelection> {
  return (await store.listMessages('owner', id)).messages.flatMap(({ id, role, content }) =>
    role === 'system' ? [] : [{ id, role, content }],
  );
}

describe('in-thread Agent switch', () => {
  it('keeps the conversation and its history, then hands the new Agent the prior turns', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const store = new LocalAgentRepository(db);
    const directory = await home();
    await writeFile(join(directory, codexBinary), 'fixture', { mode: 0o755 });
    const first = await store.createConnection('owner', {
      driver: 'codex',
      name: 'Codex',
      homePath: directory,
      executablePath: join(directory, codexBinary),
      enabled: true,
      writeScopes: [],
    });
    const second = await store.createConnection('owner', {
      driver: 'claude',
      name: 'Claude',
      homePath: directory,
      executablePath: join(directory, claudeBinary),
      enabled: true,
      writeScopes: [],
    });
    const conversation = await store.createConversation('owner', {
      connectionId: first.id,
      modelId: 'model',
      name: 'Shared thread',
    });
    const log: { connectionId: string; context?: unknown; session?: string }[] = [];
    let runtime = new LocalAgentRuntime({
      store,
      cwd: directory,
      createDriver: scriptedDriver(log),
    });

    await drain(
      runtime.dispatchMessage({
        identityId: 'owner',
        conversationId: conversation.id,
        content: 'first question',
      }),
    );

    await expect(
      runtime.switchConversation('owner', conversation.id, {
        connectionId: second.id,
        modelId: 'model',
        selection: [{ id: 'not-in-this-chat', role: 'user', content: 'foreign text' }],
      }),
    ).rejects.toThrow();
    expect((await store.getConversation('owner', conversation.id)).connectionId).toBe(first.id);
    const expected = {
      owner: 'owner',
      conversationId: conversation.id,
      source: {
        id: first.id,
        modelId: 'model',
        revision: first.revision,
        createdAt: first.createdAt,
      },
      target: {
        id: second.id,
        modelId: 'model',
        revision: second.revision,
        createdAt: second.createdAt,
      },
    };
    const selection = await visibleSelection(store, conversation.id);
    for (const change of [
      { owner: 'another' },
      { conversationId: 'another' },
      { source: { ...expected.source, revision: first.revision + 1 } },
      { target: { ...expected.target, revision: second.revision + 1 } },
      { target: { ...expected.target, modelId: 'unselected' } },
    ]) {
      await expect(
        runtime.switchConversation('owner', conversation.id, {
          selection,
          connectionId: second.id,
          modelId: 'model',
          expected: { ...expected, ...change },
        }),
      ).rejects.toThrow();
    }
    expect((await store.getConversation('owner', conversation.id)).connectionId).toBe(first.id);
    // A round trip before sending has an empty delta, even after restarting.
    await runtime.switchConversation('owner', conversation.id, {
      expected,
      selection,
      connectionId: second.id,
      modelId: 'model',
    });
    const undo = await runtime.switchConversation('owner', conversation.id, {
      expected: { ...expected, source: expected.target, target: expected.source },
      selection,
      connectionId: first.id,
      modelId: 'model',
    });
    expect(undo.pendingHandoff).toBeUndefined();
    expect((await store.getConversation('owner', conversation.id)).nativeSessionId).toBe(
      'native-' + first.id,
    );
    const switched = await runtime.switchConversation('owner', conversation.id, {
      expected,
      selection,
      connectionId: second.id,
      modelId: 'model',
    });
    // Same Thread: the id survives, only the Agent/model fields change.
    expect(switched.id).toBe(conversation.id);
    expect(switched.connectionId).toBe(second.id);
    expect(switched.driver).toBe('claude');
    expect(switched.handoffReceipt).toMatchObject({ state: 'pending', selected: 2, included: 0 });

    expect(JSON.stringify(switched.pendingHandoff)).not.toContain('first question');
    await runtime.dispose();
    const reopened = new LocalAgentRepository(db);
    // Completion must not depend on a second (possibly failing) receipt transaction.
    const separateWrite = vi
      .spyOn(reopened, 'recordHandoff')
      .mockRejectedValue(new Error('receipt offline'));
    runtime = new LocalAgentRuntime({
      store: reopened,
      cwd: directory,
      createDriver: scriptedDriver(log),
    });
    // History is intact and still in order.
    const beforeSecondTurn = await runtime.listMessages({
      identityId: 'owner',
      conversationId: conversation.id,
    });
    expect(beforeSecondTurn.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(beforeSecondTurn.messages[0]?.content).toBe('first question');

    const completed = await drain(
      runtime.dispatchMessage({
        identityId: 'owner',
        conversationId: conversation.id,
        content: 'second question',
      }),
    );

    // The new Agent starts its own native session (no foreign resume) and is
    // handed the earlier turn instead of starting from nothing.
    expect(completed.at(-1)?.type).toBe('assistant.run.completed');
    expect(separateWrite).not.toHaveBeenCalled();
    expect(log).toHaveLength(2);
    const secondRun = log[1]!;
    expect(secondRun.connectionId).toBe(second.id);
    expect(secondRun.session).toBeUndefined();
    const handoff = JSON.stringify(secondRun.context ?? {});
    expect((await runtime.listConversations('owner'))[0]?.handoffReceipt).toMatchObject({
      state: 'assembled',
      selected: 2,
      included: 2,
    });
    expect(handoff).toContain('first question');
    expect(handoff).toContain('reply from codex');

    // After the new Agent answered, the handoff is consumed and never replayed.
    const afterSwitch = await runtime.listMessages({
      identityId: 'owner',
      conversationId: conversation.id,
    });
    expect(afterSwitch.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
    const stored = await store.getConversation('owner', conversation.id);
    expect(stored.pendingHandoff).toBeUndefined();

    await drain(
      runtime.dispatchMessage({
        identityId: 'owner',
        conversationId: conversation.id,
        content: 'third question',
      }),
    );
    expect(JSON.stringify(log[2]?.context ?? {})).not.toContain('memoflow_thread_handoff');
    // Return to the original native session with only the intervening turns.
    const back = await runtime.switchConversation('owner', conversation.id, {
      connectionId: first.id,
      modelId: 'model',
      expected: { ...expected, source: expected.target, target: expected.source },
      selection: await visibleSelection(store, conversation.id),
    });
    expect(back.handoffReceipt?.selected).toBe(4);
    expect(JSON.stringify(back)).not.toContain('native-' + first.id);
    await drain(
      runtime.dispatchMessage({
        identityId: 'owner',
        conversationId: conversation.id,
        content: 'return',
      }),
    );
    expect(log[3]?.session).toBe('native-' + first.id);
    const delta = JSON.stringify(log[3]?.context);
    expect(delta).toContain('third question');
    expect(delta).not.toContain('first question');
    await runtime.switchConversation('owner', conversation.id, {
      connectionId: second.id,
      modelId: 'model',
    });
    // Switching back does not imply permission to replay either Agent's history.
    const clean = await runtime.switchConversation('owner', conversation.id, {
      connectionId: first.id,
      modelId: 'model',
    });
    expect(clean.pendingHandoff).toBeUndefined();
    await drain(
      runtime.dispatchMessage({
        identityId: 'owner',
        conversationId: conversation.id,
        content: 'fresh start',
      }),
    );
    expect(log[4]?.connectionId).toBe(first.id);
    expect(log[4]?.session).toBeUndefined();
    expect(JSON.stringify(log[4]?.context ?? {})).not.toContain('memoflow_thread_handoff');
    await runtime.dispose();
  });

  it.each(['permissions', 'binary', 'source', 'source-disabled', 'source-account'] as const)(
    'drops a pending grant on %s drift across restart',
    async (drift) => {
      const db = createLocalAgentSqlite();
      databases.push(db);
      const store = new LocalAgentRepository(db);
      const directory = await home();
      const source = await store.createConnection('owner', {
        driver: 'codex',
        name: 'Codex',
        executablePath: join(directory, codexBinary),
        homePath: directory,
        enabled: true,
        writeScopes: [],
      });
      const config = {
        driver: 'claude' as const,
        name: 'Claude',
        executablePath: join(directory, claudeBinary),
        homePath: directory,
        enabled: true,
        writeScopes: [],
      };
      const target = await store.createConnection('owner', config);
      const thread = await store.createConversation('owner', {
        connectionId: source.id,
        modelId: 'model',
        name: 'Grant',
      });
      const log: { connectionId: string; context?: unknown; session?: string }[] = [];
      const reopen = () =>
        new LocalAgentRuntime({
          store: new LocalAgentRepository(db),
          cwd: directory,
          createDriver: scriptedDriver(log),
        });
      const runtime = reopen();
      const input = { identityId: 'owner', conversationId: thread.id };
      await drain(runtime.dispatchMessage({ ...input, content: 'reviewed text' }));
      const switched = await runtime.switchConversation('owner', thread.id, {
        connectionId: target.id,
        modelId: 'model',
        selection: await visibleSelection(store, thread.id),
        expected: {
          owner: 'owner',
          conversationId: thread.id,
          source: {
            id: source.id,
            modelId: 'model',
            revision: source.revision,
            createdAt: source.createdAt,
          },
          target: {
            id: target.id,
            modelId: 'model',
            revision: target.revision,
            createdAt: target.createdAt,
          },
        },
      });
      expect(switched.pendingHandoff?.targetProof).toHaveLength(64);
      await runtime.dispose();
      if (drift === 'permissions')
        await store.updateConnection('owner', target.id, target.revision, {
          ...config,
          writeScopes: ['goals:write'],
        });
      else if (drift === 'source-account')
        await writeFile(
          join(directory, 'auth.json'),
          JSON.stringify({ tokens: { account_id: 'other-fixture-owner' } }),
        );
      else if (drift === 'source' || drift === 'source-disabled')
        await store.updateConnection('owner', source.id, source.revision, {
          driver: 'codex',
          name: 'Changed source',
          homePath: directory,
          executablePath: join(directory, codexBinary),
          enabled: drift !== 'source-disabled',
          writeScopes: [],
        });
      else await writeFile(config.executablePath, 'changed executable fixture');
      const fresh = reopen();
      await drain(fresh.dispatchMessage({ ...input, content: 'new question' }));
      expect(log[1]?.connectionId).toBe(target.id);
      expect(JSON.stringify(log[1]?.context ?? {})).not.toContain('memoflow_thread_handoff');
      expect((await store.getConversation('owner', thread.id)).pendingHandoff).toBeUndefined();
      expect((await fresh.listConversations('owner'))[0]?.handoffReceipt).toMatchObject({
        state: 'invalid',
        included: 0,
      });
      await fresh.dispose();
    },
  );

  it('defers oversized reviewed text and revokes only the matching pending grant after restart', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const store = new LocalAgentRepository(db);
    const directory = await home();
    const first = await store.createConnection('owner', {
      driver: 'codex',
      name: 'Codex',
      homePath: directory,
      executablePath: join(directory, codexBinary),
      enabled: true,
      writeScopes: [],
    });
    const second = await store.createConnection('owner', {
      driver: 'claude',
      name: 'Claude',
      homePath: directory,
      executablePath: join(directory, claudeBinary),
      enabled: true,
      writeScopes: [],
    });
    const conversation = await store.createConversation('owner', {
      connectionId: first.id,
      modelId: 'model',
      name: 'Long thread',
    });
    const log: { connectionId: string; context?: unknown; session?: string }[] = [];
    const runtime = new LocalAgentRuntime({
      store,
      cwd: directory,
      createDriver: scriptedDriver(log),
    });
    const input = { identityId: 'owner', conversationId: conversation.id };
    await drain(runtime.dispatchMessage({ ...input, content: '保'.repeat(23000) }));
    const switched = await runtime.switchConversation('owner', conversation.id, {
      connectionId: second.id,
      modelId: 'model',
      selection: (await visibleSelection(store, conversation.id)).slice(0, 1),
    });
    await drain(runtime.dispatchMessage({ ...input, content: 'new question' }));
    expect(JSON.stringify(log[1]?.context ?? {})).not.toContain('memoflow_thread_handoff');
    await runtime.dispose();
    const fresh = new LocalAgentRuntime({
      store: new LocalAgentRepository(db),
      cwd: directory,
      createDriver: scriptedDriver(log),
    });
    expect((await fresh.listConversations('owner'))[0]?.handoffReceipt).toMatchObject({
      state: 'deferred',
      selected: 1,
      included: 0,
    });
    await expect(fresh.revokeHandoff('owner', conversation.id, 'stale')).rejects.toThrow();
    const revoked = await fresh.revokeHandoff(
      'owner',
      conversation.id,
      switched.handoffReceipt!.grantId,
    );
    expect(revoked.handoffReceipt?.state).toBe('revoked');
    expect(revoked.pendingHandoff).toBeUndefined();
    expect(log).toHaveLength(2);
    await drain(fresh.dispatchMessage({ ...input, content: 'later' }));
    expect(JSON.stringify(log[2]?.context ?? {})).not.toContain('memoflow_thread_handoff');
    await fresh.dispose();
  });

  it('keeps this turn explicit selections when a long handoff shares the one budget', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const store = new LocalAgentRepository(db);
    const directory = await home();
    const first = await store.createConnection('owner', {
      driver: 'codex',
      name: 'Codex',
      homePath: directory,
      executablePath: join(directory, codexBinary),
      enabled: true,
      writeScopes: [],
    });
    const second = await store.createConnection('owner', {
      driver: 'claude',
      name: 'Claude',
      homePath: directory,
      executablePath: join(directory, claudeBinary),
      enabled: true,
      writeScopes: [],
    });
    const conversation = await store.createConversation('owner', {
      connectionId: first.id,
      modelId: 'model',
      name: 'Long thread',
    });
    const log: { connectionId: string; context?: unknown; session?: string }[] = [];
    const runtime = new LocalAgentRuntime({
      store,
      cwd: directory,
      createDriver: scriptedDriver(log),
    });
    for (let turn = 0; turn < 3; turn++)
      await drain(
        runtime.dispatchMessage({
          identityId: 'owner',
          conversationId: conversation.id,
          content: `turn ${turn} ${'x'.repeat(30_000)}`,
        }),
      );
    await runtime.switchConversation('owner', conversation.id, {
      selection: await visibleSelection(store, conversation.id),
      connectionId: second.id,
      modelId: 'model',
    });
    await drain(
      runtime.dispatchMessage({
        identityId: 'owner',
        conversationId: conversation.id,
        content: 'use the selected goal',
        selectedEntities: [{ entityType: 'goal', id: 'goal-1', label: 'Selected goal' }],
      }),
    );
    const context = log.at(-1)!.context as Record<string, { value: string }>;
    const serialized = JSON.stringify(context);
    // The explicitly selected reference survives; the digest takes the rest.
    const receipt = (await runtime.listConversations('owner'))[0]!.handoffReceipt!;
    expect(receipt).toMatchObject({ state: 'assembled', selected: 6 });
    expect(receipt.included).toBeLessThan(receipt.selected);
    expect(serialized).toContain(
      `Selected ${receipt.included} intact items; omitted ${6 - receipt.included} `,
    );
    expect(serialized).toContain('goal-1');
    expect(serialized).toContain('memoflow_thread_handoff');
    const totalBytes = Object.values(context).reduce(
      (sum, entry) => sum + Buffer.byteLength(entry.value, 'utf8'),
      0,
    );
    expect(totalBytes).toBeLessThanOrEqual(64_000);
    await runtime.dispose();
  });

  it('refuses to switch while a turn is active instead of abandoning it', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const store = new LocalAgentRepository(db);
    const directory = await home();
    const first = await store.createConnection('owner', {
      driver: 'codex',
      name: 'Codex',
      homePath: directory,
      executablePath: join(directory, codexBinary),
      enabled: true,
      writeScopes: [],
    });
    const second = await store.createConnection('owner', {
      driver: 'claude',
      name: 'Claude',
      homePath: directory,
      executablePath: join(directory, claudeBinary),
      enabled: true,
      writeScopes: [],
    });
    const conversation = await store.createConversation('owner', {
      connectionId: first.id,
      modelId: 'model',
      name: 'Busy',
    });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runtime = new LocalAgentRuntime({
      store,
      cwd: directory,
      createDriver: () => ({
        async *run(): AsyncGenerator<NativeAgentEvent> {
          yield { type: 'delta', content: 'partial' };
          await blocked;
          yield { type: 'completed' };
        },
        cancel() {
          release();
        },
        async close() {
          release();
        },
        respond: () => false,
        async probe() {
          return { status: 'ready' as const, models: [{ id: 'model', name: 'Model' }] };
        },
      }),
    });
    const stream = runtime.dispatchMessage({
      identityId: 'owner',
      conversationId: conversation.id,
      content: 'slow turn',
    });
    await stream.next();
    await expect(
      runtime.switchConversation('owner', conversation.id, {
        connectionId: second.id,
        modelId: 'model',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    release();
    await drain(stream);
    // The refused switch changed nothing.
    const stored = await store.getConversation('owner', conversation.id);
    expect(stored.connectionId).toBe(first.id);
    await runtime.dispose();
  });

  it.each(['codex', 'claude'] as const)(
    'resumes %s automatically on compatible direct switches',
    async (driver) => {
      const db = createLocalAgentSqlite();
      databases.push(db);
      const store = new LocalAgentRepository(db);
      const directory = await home();
      const executablePath = join(
        directory,
        process.platform === 'win32' ? driver + '.exe' : driver,
      );
      await writeFile(executablePath, 'fixture', { mode: 0o755 });
      const create = (name: string, homePath = directory) =>
        store.createConnection('owner', {
          driver,
          name,
          homePath,
          executablePath,
          enabled: true,
          writeScopes: [],
        });
      const first = await create('First');
      const second = await create('Second');
      const other = await create('Other', await home());
      const { id } = await store.createConversation('owner', {
        connectionId: first.id,
        modelId: 'model',
        name: 'Resume',
      });
      const log: { connectionId: string; session?: string; context?: unknown }[] = [];
      const runtime = new LocalAgentRuntime({
        store,
        cwd: directory,
        createDriver: scriptedDriver(log),
      });
      const send = () =>
        drain(
          runtime.dispatchMessage({ identityId: 'owner', conversationId: id, content: 'question' }),
        );
      await send();
      const endpoint = ({ id, revision, createdAt }: LocalAgentConnection) => ({
        id,
        revision,
        createdAt,
        modelId: 'model',
      });
      const resume = (target: LocalAgentConnection, selection: HandoffSelection = []) =>
        runtime.switchConversation('owner', id, {
          connectionId: target.id,
          modelId: 'model',
          selection,
          expected: {
            owner: 'owner',
            conversationId: id,
            source: endpoint(first),
            target: endpoint(target),
          },
        });
      const fallback = await visibleSelection(store, id);
      await expect(resume(other)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect((await store.getConversation('owner', id)).connectionId).toBe(first.id);
      await resume(second, fallback);
      expect((await store.getConversation('owner', id)).pendingHandoff).toBeUndefined();
      expect(log).toHaveLength(1);
      await send();
      expect(log[1]).toMatchObject({ connectionId: second.id, session: `native-${first.id}` });
      expect(JSON.stringify(log[1])).not.toContain('memoflow_thread_handoff');
      await runtime.switchConversation('owner', id, { connectionId: first.id, modelId: 'model' });
      expect((await store.getConversation('owner', id)).nativeSessionId).toBeNull();
      await send();
      await resume(other, fallback);
      const switched = await store.getConversation('owner', id);
      expect(switched.nativeSessionId).toBeNull();
      expect(switched.pendingHandoff?.selection).toHaveLength(fallback.length);
      await runtime.dispose();
    },
  );

  it.each(['codex', 'claude'] as const)(
    'keeps the bound %s session on a supported model switch',
    async (driver) => {
      const db = createLocalAgentSqlite();
      databases.push(db);
      const store = new LocalAgentRepository(db);
      const directory = await home();
      const first = await store.createConnection('owner', {
        driver,
        name: 'Codex',
        homePath: directory,
        executablePath: join(directory, driver),
        enabled: true,
        writeScopes: [],
      });
      const conversation = await store.createConversation('owner', {
        connectionId: first.id,
        modelId: 'model',
        name: 'Same agent',
      });
      const log: { connectionId: string; context?: unknown; session?: string }[] = [];
      const runtime = new LocalAgentRuntime({
        store,
        cwd: directory,
        createDriver: scriptedDriver(log),
      });
      await drain(
        runtime.dispatchMessage({
          identityId: 'owner',
          conversationId: conversation.id,
          content: 'first question',
        }),
      );
      await runtime.switchConversation('owner', conversation.id, {
        connectionId: first.id,
        modelId: 'model-2',
      });
      const stored = await store.getConversation('owner', conversation.id);
      expect(stored.modelId).toBe('model-2');
      expect(stored.nativeSessionId).toBe(`native-${first.id}`);
      expect(stored.pendingHandoff).toBeUndefined();
      await drain(
        runtime.dispatchMessage({
          identityId: 'owner',
          conversationId: conversation.id,
          content: 'second question',
        }),
      );
      // The session (and its context) survives; no digest is replayed.
      expect(log[1]?.session).toBe(`native-${first.id}`);
      expect(JSON.stringify(log[1]?.context ?? {})).not.toContain('memoflow_thread_handoff');
      await runtime.dispose();
    },
  );

  it.each(['changed-launch', 'unknown-driver', 'no-account-binding'] as const)(
    'refuses an unverified continuation: %s',
    async (caseName) => {
      const db = createLocalAgentSqlite();
      databases.push(db);
      const store = new LocalAgentRepository(db);
      const directory = await home();
      const config = {
        driver: caseName === 'unknown-driver' ? ('pi' as const) : ('codex' as const),
        name: 'Synthetic',
        homePath: directory,
        executablePath: join(directory, codexBinary),
        enabled: true,
        writeScopes: [],
      };
      const connection = await store.createConnection('owner', config);
      const conversation = await store.createConversation('owner', {
        connectionId: connection.id,
        modelId: 'model',
        name: 'Chat',
      });
      await store.bindSession(
        'owner',
        conversation.id,
        'existing-session',
        caseName === 'no-account-binding' ? undefined : 'a',
      );
      const before = await store.getConversation('owner', conversation.id);
      if (caseName === 'changed-launch')
        await store.updateConnection('owner', connection.id, connection.revision, {
          ...config,
          homePath: join(directory, 'other-account'),
        });
      const log: { connectionId: string; context?: unknown; session?: string }[] = [];
      const runtime = new LocalAgentRuntime({
        store,
        cwd: directory,
        createDriver: scriptedDriver(log),
      });
      await expect(
        runtime.switchConversation('owner', conversation.id, {
          connectionId: connection.id,
          modelId: 'model-2',
        }),
      ).rejects.toMatchObject({ code: 'LOCAL_AGENT_SESSION_UNAVAILABLE' });
      const after = await store.getConversation('owner', conversation.id);
      expect(after).toMatchObject({ modelId: 'model', nativeSessionId: 'existing-session' });
      expect(after.connectionFingerprint).toBe(before.connectionFingerprint);
      expect(log).toEqual([]);
      await runtime.dispose();
    },
  );

  it('recovers the target session when the first handoff turn fails', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const store = new LocalAgentRepository(db);
    const directory = await home();
    const first = await store.createConnection('owner', {
      driver: 'codex',
      name: 'Codex',
      homePath: directory,
      executablePath: join(directory, codexBinary),
      enabled: true,
      writeScopes: [],
    });
    const second = await store.createConnection('owner', {
      driver: 'claude',
      name: 'Claude',
      homePath: directory,
      executablePath: join(directory, claudeBinary),
      enabled: true,
      writeScopes: [],
    });
    const conversation = await store.createConversation('owner', {
      connectionId: first.id,
      modelId: 'model',
      name: 'Retry handoff',
    });
    const log: { connectionId: string; context?: unknown; session?: string }[] = [];
    let failTarget = true;
    const runtime = new LocalAgentRuntime({
      store,
      cwd: directory,
      createDriver: (connection: LocalAgentConnection) => ({
        async *run(input: {
          additionalContext?: Record<string, { value: string }>;
          nativeSessionId?: string | null;
        }): AsyncGenerator<NativeAgentEvent> {
          log.push({
            connectionId: connection.id,
            ...(input.additionalContext ? { context: input.additionalContext } : {}),
            ...(input.nativeSessionId ? { session: input.nativeSessionId } : {}),
          });
          yield {
            type: 'session',
            nativeSessionId: input.nativeSessionId ?? `native-${connection.id}`,
            accountFingerprint: 'a',
          };
          if (connection.id === second.id && failTarget) throw new Error('provider unavailable');
          yield { type: 'delta', content: `reply from ${connection.driver}` };
          yield { type: 'completed' };
        },
        cancel() {},
        async close() {},
        respond: () => false,
        async probe() {
          return { status: 'ready' as const, models: [{ id: 'model', name: 'Model' }] };
        },
      }),
    });
    await drain(
      runtime.dispatchMessage({
        identityId: 'owner',
        conversationId: conversation.id,
        content: 'first question',
      }),
    );
    await runtime.switchConversation('owner', conversation.id, {
      selection: await visibleSelection(store, conversation.id),
      connectionId: second.id,
      modelId: 'model',
    });
    const failed = await drain(
      runtime.dispatchMessage({
        identityId: 'owner',
        conversationId: conversation.id,
        content: 'second question',
      }),
    );
    expect(failed.at(-1)?.type).toBe('assistant.run.failed');
    // The handoff is bound to the session the target Agent already created.
    const afterFailure = await store.getConversation('owner', conversation.id);
    expect(afterFailure.handoffReceipt).toMatchObject({ state: 'retry', selected: 2, included: 2 });
    expect(log).toHaveLength(2);
    expect(afterFailure.nativeSessionId).toBe(`native-${second.id}`);
    expect(afterFailure.pendingHandoff?.nativeSessionId).toBe(`native-${second.id}`);
    failTarget = false;
    const retried = await drain(
      runtime.dispatchMessage({
        identityId: 'owner',
        conversationId: conversation.id,
        content: 'second question again',
      }),
    );
    expect(retried.at(-1)?.type).toBe('assistant.run.completed');
    // Retry resumed the bound target session instead of forcing a fresh one.
    expect(log.at(-1)?.session).toBe(`native-${second.id}`);
    expect((await store.getConversation('owner', conversation.id)).pendingHandoff).toBeUndefined();
    await runtime.dispose();
  });

  it('serializes a switch against a concurrent send instead of mixing bindings', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const store = new LocalAgentRepository(db);
    const directory = await home();
    const first = await store.createConnection('owner', {
      driver: 'codex',
      name: 'Codex',
      homePath: directory,
      executablePath: join(directory, codexBinary),
      enabled: true,
      writeScopes: [],
    });
    const second = await store.createConnection('owner', {
      driver: 'claude',
      name: 'Claude',
      homePath: directory,
      executablePath: join(directory, claudeBinary),
      enabled: true,
      writeScopes: [],
    });
    const conversation = await store.createConversation('owner', {
      connectionId: first.id,
      modelId: 'model',
      name: 'Race',
    });
    const log: { connectionId: string; context?: unknown; session?: string }[] = [];
    const runtime = new LocalAgentRuntime({
      store,
      cwd: directory,
      createDriver: scriptedDriver(log),
    });
    await drain(
      runtime.dispatchMessage({
        identityId: 'owner',
        conversationId: conversation.id,
        content: 'first question',
      }),
    );
    // Slow the switch's history read so the send is attempted mid-switch.
    const original = store.listMessages.bind(store);
    let releaseList!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseList = resolve;
    });
    let gated = true;
    store.listMessages = async (owner: string, conversationId: string) => {
      if (gated) {
        gated = false;
        await gate;
      }
      return original(owner, conversationId);
    };
    const switching = runtime.switchConversation('owner', conversation.id, {
      connectionId: second.id,
      modelId: 'model',
    });
    const sending = drain(
      runtime.dispatchMessage({
        identityId: 'owner',
        conversationId: conversation.id,
        content: 'racing question',
      }),
    );
    releaseList();
    await switching;
    await sending;
    // Whichever order won, the binding belongs to one Agent only: the send
    // was admitted after the switch and ran on the new Agent.
    const stored = await store.getConversation('owner', conversation.id);
    expect(stored.connectionId).toBe(second.id);
    expect(stored.nativeSessionId).toBe(`native-${second.id}`);
    expect(log.at(-1)?.connectionId).toBe(second.id);
    await runtime.dispose();
  });

  it('rejects a model the target Agent does not advertise', async () => {
    const db = createLocalAgentSqlite();
    databases.push(db);
    const store = new LocalAgentRepository(db);
    const directory = await home();
    const first = await store.createConnection('owner', {
      driver: 'codex',
      name: 'Codex',
      homePath: directory,
      executablePath: join(directory, codexBinary),
      enabled: true,
      writeScopes: [],
    });
    const second = await store.createConnection('owner', {
      driver: 'claude',
      name: 'Claude',
      homePath: directory,
      executablePath: join(directory, claudeBinary),
      enabled: true,
      writeScopes: [],
    });
    const conversation = await store.createConversation('owner', {
      connectionId: first.id,
      modelId: 'model',
      name: 'Chat',
    });
    const runtime = new LocalAgentRuntime({
      store,
      cwd: directory,
      createDriver: scriptedDriver([]),
    });
    // A fresh ready catalog that lacks the requested model fails before any write.
    await runtime.probeConnection('owner', second.id);
    await expect(
      runtime.switchConversation('owner', conversation.id, {
        connectionId: second.id,
        modelId: 'unknown-model',
      }),
    ).rejects.toMatchObject({ code: 'LOCAL_AGENT_MODEL_UNSUPPORTED' });
    expect((await store.getConversation('owner', conversation.id)).connectionId).toBe(first.id);
    await runtime.dispose();
  });
});

describe('context handoff budget', () => {
  const items = [
    { id: 'u1', role: 'user' as const, content: 'the task statement', createdAt: 1 },
    { id: 'a1', role: 'assistant' as const, content: 'first answer', createdAt: 2 },
    { id: 'u2', role: 'user' as const, content: 'follow up', createdAt: 3 },
    { id: 'a2', role: 'assistant' as const, content: 'second answer', createdAt: 4 },
  ];
  const base = {
    conversationId: 'thread-1',
    fromDriver: 'codex' as const,
    fromModelId: 'gpt',
    toDriver: 'claude' as const,
    toModelId: 'sonnet',
  };

  it('limits transfer to reviewed text, fails closed on stale grants and ignores hidden metadata', () => {
    const history = items.map((item) => ({
      ...item,
      conversationId: 'thread-1',
      attachments: [],
      reasoning: 'private reasoning',
    }));
    const grant = { throughItemId: 'a2', selection: handoffReferences([items[1]!]) };
    const select = (messages = history) => selectedHandoffItems(messages, grant, 'thread-1');
    expect(select()).toEqual([items[1]]);
    expect(select(history.slice(0, -1))).toEqual([]);
    expect(selectedHandoffItems(history, { throughItemId: 'a2' }, 'thread-1')).toEqual([]);
    expect(selectedHandoffItems(history, grant, 'other')).toEqual([]);
    expect(select(history.map((item) => ({ ...item, content: 'edited' })))).toEqual([]);
    for (const item of [
      { ...history[1]!, content: 'Bearer synthetic-credential' },
      { ...history[1]!, role: 'system' as const },
    ]) {
      expect(selectableHandoffText(item)).toBe(false);
      expect(
        selectedHandoffItems(
          [item],
          { throughItemId: item.id, selection: [{ id: item.id, digest: '0'.repeat(64) }] },
          'thread-1',
        ),
      ).toEqual([]);
    }
  });

  it('hands off more than twelve short messages and identifies omitted items for recovery', () => {
    const history = Array.from({ length: 35 }, (_, i) => ({
      ...items[0]!,
      id: 'id-' + i,
      content: 'message ' + i,
    }));
    const selection = history.map(({ id, role, content }) => ({ id, role, content }));
    expect(HandoffSelectionSchema.parse(selection)).toHaveLength(35);
    const full = buildContextHandoff({ ...base, items: history, maxBytes: 64000 });
    expect(full.included).toBe(35);
    const recovery = new Map();
    const small = buildContextHandoff({ ...base, items: history, maxBytes: 2500, recovery });
    expect(recovery.size).toBe(small.omitted);
    expect(recovery.has('id-34')).toBe(false);
    expect(small.text).toContain('memoflow_handoff_read');
    expect(small.text).toContain('Omitted item IDs');
    expect(small.text).toContain('message 34');
    expect(Buffer.byteLength(small.text)).toBeLessThanOrEqual(2500);
  });

  it('shares terminal tool counts only with automatic replies and keeps raw labels out', () => {
    const history = items.map((item) => ({
      ...item,
      conversationId: 'thread-1',
      attachments: [],
      nativeActivities: [
        { toolCallId: 'private-id', label: 'private path', state: 'failed' as const },
      ],
    }));
    const grant = { throughItemId: 'a2', selection: handoffReferences([items[1]!]) };
    const render = (automatic: boolean) =>
      buildContextHandoff({
        ...base,
        maxBytes: 64000,
        items: selectedHandoffItems(
          history,
          {
            ...grant,
            ...(automatic
              ? { sourceBinding: { id: 'source', revision: 1, modelId: 'model', createdAt: 1 } }
              : {}),
          },
          'thread-1',
        ),
      }).text;
    expect(render(true)).toContain('1 failed');
    expect(render(true)).not.toContain('private');
    expect(render(false)).not.toContain('Tool outcomes');
  });

  it('labels every message with its role and ids and states the coverage', () => {
    const handoff = buildContextHandoff({ ...base, items, maxBytes: 64_000 });
    expect(handoff.text).toContain('Provider context handoff. Thread: thread-1.');
    expect(handoff.text).toContain('Previous Agent: codex (gpt). Current Agent: claude (sonnet).');
    expect(handoff.text).toContain(
      '[Historical user; user_message; thread=thread-1; run=imported; provider-thread=none; item=u1;',
    );
    expect(handoff.text).toContain('Selected 4 intact items; omitted 0 items.');
    expect(handoff.throughItemId).toBe('a2');
  });

  it('keeps the first user turn and the newest messages when the budget is tight', () => {
    const long = items.map((item, index) => ({
      ...item,
      content: `${item.content} ${'x'.repeat(index === 0 ? 10 : 2_000)}`,
    }));
    const handoff = buildContextHandoff({ ...base, items: long, maxBytes: 6_000 });
    expect(handoff.included).toBeGreaterThan(1);
    expect(handoff.included).toBeLessThan(long.length);
    expect(handoff.omitted).toBe(long.length - handoff.included);
    // The task statement is preserved and the newest turn is always included.
    expect(handoff.text).toContain('the task statement');
    expect(handoff.text).toContain('second answer');
  });

  it('prioritizes the latest user request and skips an oversized reply without blocking smaller turns', () => {
    const mixed = items.map((item, index) => ({
      ...item,
      content: ['x'.repeat(1300), 'earlier answer', 'latest request'.repeat(90), '大'.repeat(3000)][
        index
      ]!,
    }));
    const result = buildContextHandoff({ ...base, items: mixed, maxBytes: 2500 });
    expect(result.text).toContain('latest request');
    expect(result.text).toContain('earlier answer');
    expect(result.included).toBe(2);
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(2500);
  });

  it('produces nothing for an empty thread', () => {
    expect(buildContextHandoff({ ...base, items: [], maxBytes: 64_000 })).toEqual({
      text: '',
      throughItemId: null,
      included: 0,
      omitted: 0,
    });
  });

  it('never exceeds the remaining budget and delivers nothing when nothing fits', () => {
    const long = items.map((item) => ({ ...item, content: 'x'.repeat(5_000) }));
    const handoff = buildContextHandoff({ ...base, items: long, maxBytes: 6_000 });
    expect(Buffer.byteLength(handoff.text, 'utf8')).toBeLessThanOrEqual(6_000);
    expect(buildContextHandoff({ ...base, items: long, maxBytes: 100 })).toEqual({
      text: '',
      throughItemId: null,
      included: 0,
      omitted: long.length,
    });
  });

  it('summarizes the handoff without any content when the share carries only markers', () => {
    const long = items.map((item) => ({ ...item, content: 'x'.repeat(5_000) }));
    const marker = markerOnlyHandoff({ ...base, items: long, maxBytes: 6_000 }, false);
    expect(marker).toBeDefined();
    expect(marker!.text).toContain('Selected 0 intact items; omitted 4 items.');
    expect(marker!.text).toContain('Omitted item IDs');
    expect(marker!.text).not.toContain('the task statement');
    expect(marker!.included).toBe(0);
    expect(marker!.omitted).toBe(long.length);
    expect(Buffer.byteLength(marker!.text, 'utf8')).toBeLessThanOrEqual(6_000);
    // Below the marker size nothing is rendered at all.
    expect(markerOnlyHandoff({ ...base, items: long, maxBytes: 10 }, false)).toBeUndefined();
  });

  it('charges the shared budget exactly the digest bytes it renders', () => {
    const long = items.map((item) => ({ ...item, content: 'x'.repeat(5_000) }));
    let digest: ReturnType<typeof buildContextHandoff> | undefined;
    let reconciled: ReturnType<typeof reconcileHandoffReceipt> | undefined;
    const allocation = allocateNativeContext(
      [
        { key: 'memoflow_memory_01', kind: 'untrusted', value: 'memory text' },
        { key: 'memoflow_thread_handoff', kind: 'application', value: ' ' },
      ],
      {
        totalBytes: 6_000,
        sectionValueKey: 'memoflow_thread_handoff',
        sectionValue: (_section, remaining) => {
          const probe = buildContextHandoff({ ...base, items: long, maxBytes: remaining });
          const built =
            probe.text.length > 0
              ? probe
              : markerOnlyHandoff({ ...base, items: long, maxBytes: remaining }, false);
          digest = built;
          return built?.text ?? undefined;
        },
        sectionSettled: (_section, _index, actual) => {
          if (!digest || Buffer.byteLength(digest.text, 'utf8') !== actual.bytes)
            throw new RangeError('digest bytes differ from the payload');
          reconciled = reconcileHandoffReceipt(
            digest,
            actual.entries.map(([, entry]) => entry.value).join(''),
            long.length,
          );
        },
      },
    );
    const payloadBytes = Object.values(allocation.context).reduce(
      (sum, entry) => sum + Buffer.byteLength(entry.value, 'utf8'),
      0,
    );
    expect(payloadBytes).toBeLessThanOrEqual(6_000);
    // The profile only rewrites its own section; the memory section keeps its text.
    expect(allocation.context.memoflow_memory_01).toEqual({
      kind: 'untrusted',
      value: 'memory text',
    });
    expect(allocation.sections[0]?.status).toBe('assembled');
    expect(allocation.sections[1]?.status).toBe('assembled');
    expect(reconciled).toEqual({
      selected: long.length,
      included: digest!.included,
    });
    expect(digest!.included).toBeGreaterThanOrEqual(1);
    expect(digest!.included).toBeLessThan(long.length);
  });

  it('refuses a receipt that does not match the payload it describes', () => {
    const built = buildContextHandoff({ ...base, items, maxBytes: 64_000 });
    expect(reconcileHandoffReceipt(built, built.text, items.length)).toEqual({
      selected: items.length,
      included: 4,
    });
    expect(() => reconcileHandoffReceipt(built, built.text + 'x', items.length)).toThrow(
      /assembled payload/,
    );
    expect(() => reconcileHandoffReceipt(built, built.text, items.length - 1)).toThrow(
      /selected items/,
    );
  });
});
