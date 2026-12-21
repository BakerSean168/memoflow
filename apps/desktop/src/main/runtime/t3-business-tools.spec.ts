import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionLocalRepository } from '@memoflow/ai';
import { GatewayGoalReceiptSchema } from '@memoflow/agent-gateway';
import { createPowerSyncSqliteFixture } from '@memoflow/test-utils/helpers/powersync-sqlite';
import { createTimeContext } from '@memoflow/time';
import { createT3BusinessTools, type T3BusinessCaller } from './t3-business-tools';

const identityId = 'IdentityId_00000000-0000-4000-8000-000000000001';
const input = { idempotencyKey: 'create-1', goal: { name: 'Original' } };
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
  const { db, sql, close } = createPowerSyncSqliteFixture();
  cleanups.push(close);
  const isActive = vi.fn(() => true);
  const ask = vi.fn(async (_operationId: string) => 'allow' as const);
  const controller = new AbortController();
  const caller: T3BusinessCaller = {
    agentId: 'provider-1',
    threadId: 'thread-1',
    runId: 'run-1',
    signal: controller.signal,
    ask,
  };
  const listRelevantNotes = vi.fn(async () => []);
  const listSchedules = vi.fn(async () => ({ items: [], hasMore: false }));
  const tools = createT3BusinessTools({
    db,
    identityId,
    isActive,
    time: {
      getUserTimeContext: async () => createTimeContext({ timeZone: 'UTC', weekStartsOn: 1 }),
    },
    knowledge: {
      listRelevantNotes,
      getNoteById: vi.fn(),
      getNoteBySource: vi.fn(),
    },
    knowledgeNoteWrites: { writeKnowledgeNote: vi.fn() },
    bindKnowledgeNote: { bind: vi.fn(), ensureIdentity: vi.fn() },
    schedules: { listSchedules, getSchedule: vi.fn() },
  });
  return {
    ...tools,
    db,
    sql,
    isActive,
    caller,
    ask,
    controller,
    listRelevantNotes,
    listSchedules,
  };
}

describe('T3 built-in business tools', () => {
  it('publishes owner input schemas and only tools backed by the profile', async () => {
    const { definitions, invoke, caller, listRelevantNotes, listSchedules, ask } = fixture();
    const names = definitions.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'goal_get',
        'goal_create',
        'goal_update',
        'task_plan_create',
        'schedule_list',
        'knowledge_search',
        'knowledge_get',
      ]),
    );
    expect(names).not.toContain('schedule_create');
    expect(names).toEqual(
      expect.arrayContaining([
        'knowledge_note_create',
        'knowledge_note_update',
        'knowledge_note_bind',
      ]),
    );
    expect(names.every((name) => /^(goal|task|schedule|knowledge)_/.test(name))).toBe(true);
    expect(definitions.find((tool) => tool.name === 'goal_create')).toMatchObject({
      readOnly: false,
      inputSchema: {
        type: 'object',
        required: expect.arrayContaining(['goal', 'idempotencyKey']),
      },
    });
    await expect(invoke('knowledge_search', { query: 'notes' }, caller)).resolves.toEqual({
      items: [],
    });
    expect(listRelevantNotes).toHaveBeenCalledWith(identityId, 'notes', 10);
    await expect(
      invoke('knowledge_get', { documentId: 'kdoc_550e8400-e29b-41d4-a716-446655440521' }, caller),
    ).resolves.toEqual({ note: null });
    await invoke('schedule_list', { startTime: 0, endTime: 10 }, caller);
    expect(listSchedules).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ identityId }),
      expect.anything(),
    );
    expect(ask).not.toHaveBeenCalled();
  });

  it('commits through Goal, replays the receipt and edits against the returned version', async () => {
    const { invoke, caller, ask, sql } = fixture();
    const first = GatewayGoalReceiptSchema.parse(await invoke('goal_create', input, caller));
    expect(await invoke('goal_create', input, caller)).toEqual(first);
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({
      n: 1,
    });
    const edit = {
      idempotencyKey: 'edit-1',
      goalId: first.result.goalId,
      changes: { expectedVersion: first.result.goalVersion, name: 'Edited' },
    };
    await expect(invoke('goal_update', edit, caller)).resolves.toMatchObject({
      result: { goalVersion: first.result.goalVersion + 1 },
    });
    await expect(invoke('goal_get', { id: first.result.goalId }, caller)).resolves.toMatchObject({
      goal: { name: 'Edited' },
    });
    await expect(
      invoke('goal_update', { ...edit, idempotencyKey: 'stale' }, caller),
    ).rejects.toThrow('CONFLICT');
    expect(ask).toHaveBeenCalledWith('goal.create');
    expect(ask).toHaveBeenCalledWith('goal.update');
  });

  it('fails closed on missing confirmation, denial, read-only policy and identity injection', async () => {
    const { invoke, caller, ask, db, sql } = fixture();
    await expect(invoke('goal_create', input, { ...caller, ask: undefined })).rejects.toThrow(
      'PERMISSION_DENIED',
    );
    await expect(
      invoke('goal_create', input, { ...caller, ask: async () => 'deny' }),
    ).rejects.toThrow('PERMISSION_DENIED');
    await expect(
      invoke('goal_create', { ...input, identityId: 'another' }, caller),
    ).rejects.toThrow('VALIDATION_ERROR');
    await expect(invoke('ai_conversation_list', {}, caller)).rejects.toThrow('FORBIDDEN');
    await new PermissionLocalRepository(db).saveSettings(identityId, {
      preset: 'read_only',
      revision: 1,
      agentPresets: {},
    });
    await expect(invoke('goal_create', input, caller)).rejects.toThrow('PERMISSION_DENIED');
    expect(ask).not.toHaveBeenCalled();
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({
      n: 0,
    });
  });

  it('keeps Goal intent checks and Task writes in their owning modules', async () => {
    const { invoke, caller, ask, sql } = fixture();
    await expect(
      invoke('goal_create', input, {
        ...caller,
        goalIntent: '帮我备战 2027 年考研，目标北京大学',
      }),
    ).rejects.toThrow('GOAL_CLARIFICATION_REQUIRED');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({ n: 0 });
    await expect(
      invoke(
        'task_plan_create',
        {
          idempotencyKey: 'task',
          plan: {
            name: 'Read a book',
            importance: 'Moderate',
            schedule: {
              kind: 'OneTime',
              date: new Date().toISOString().slice(0, 10),
              timing: { kind: 'AllDay' },
            },
          },
        },
        caller,
      ),
    ).resolves.toMatchObject({ receiptId: expect.any(String) });
    expect(ask).toHaveBeenCalledWith('task.plan.create');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM task_plans').get()).toMatchObject({ n: 1 });
  });

  it('rejects a late approval after a profile change and suppresses aborted reads', async () => {
    const { invoke, caller, sql, controller, isActive, listRelevantNotes } = fixture();
    await expect(
      invoke('goal_create', input, {
        ...caller,
        ask: async () => {
          isActive.mockReturnValue(false);
          return 'allow';
        },
      }),
    ).rejects.toThrow('FORBIDDEN');
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({
      n: 0,
    });
    isActive.mockReturnValue(true);
    listRelevantNotes.mockImplementationOnce(async () => {
      controller.abort();
      return [];
    });
    await expect(invoke('knowledge_search', { query: 'notes' }, caller)).rejects.toThrow(
      'FORBIDDEN',
    );
  });
});

it.runIf(process.env.MEMOFLOW_T3_SMOKE === '1')(
  'exercises the packaged T3 MCP toolkit via the upstream ACP fixture',
  async () => {
    const { definitions, invoke, sql } = fixture();
    const { pathToFileURL } = await import('node:url');
    const { resolve } = await import('node:path');
    const root = resolve(import.meta.dirname, '../../../../..');
    const { smoke } = await import(
      /* @vite-ignore */ pathToFileURL(resolve(root, 'tools/runtime/t3/smoke.mjs')).href
    );
    const attempts: { intent?: string; rows: number }[] = [];
    await smoke(resolve(root, 'dist/t3'), {
      definitions,
      async invoke(...args: Parameters<typeof invoke>) {
        const [name, , caller] = args;
        try {
          return await invoke(...args);
        } finally {
          if (name === 'goal_create' || name === 'goal_update') {
            const rows = sql.prepare('SELECT COUNT(*) AS n FROM goals').get() as { n: number };
            attempts.push({ intent: caller.goalIntent, rows: rows.n });
          }
        }
      },
    });
    expect(attempts).toEqual([0, 1, 1].map((rows) => ({ intent: 'MemoFlow smoke', rows })));
    expect(sql.prepare('SELECT COUNT(*) AS n FROM goals').get()).toMatchObject({ n: 1 });
  },
  180000,
);
