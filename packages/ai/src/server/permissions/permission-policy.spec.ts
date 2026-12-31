import { describe, expect, it } from 'vitest';
import {
  evaluatePermission,
  migrateLegacyPermissionSettings,
  PERMISSION_PRESETS,
  type PermissionPreset,
} from './permission-policy';
import {
  goalPanelSubmitOperationId,
  permissionOperationMcpHints,
  PERMISSION_OPERATIONS,
} from './operation-catalog';

describe('evaluatePermission', () => {
  it('registers each operation exactly once', () => {
    const operationIds = PERMISSION_OPERATIONS.map((operation) => operation.id);
    expect(new Set(operationIds).size).toBe(operationIds.length);
  });

  it.each(
    (Object.keys(PERMISSION_PRESETS) as Exclude<PermissionPreset, 'custom'>[]).flatMap((preset) =>
      (['read', 'create', 'update', 'delete'] as const).map((action) => [preset, action] as const),
    ),
  )('%s preset follows the %s matrix cell', (preset, action) => {
    const operation = PERMISSION_OPERATIONS.find(
      (candidate) => candidate.object === 'goal' && candidate.action === action,
    )!;
    expect(
      evaluatePermission({
        agentId: 'codex',
        operationId: operation.id,
        preset,
      }).decision,
    ).toBe(PERMISSION_PRESETS[preset][action]);
  });

  it('fails closed for unknown operations and locks permission changes in every preset', () => {
    expect(
      evaluatePermission({
        agentId: 'codex',
        operationId: 'goal.publish',
        preset: 'full_auto',
      }),
    ).toMatchObject({ decision: 'deny', reason: 'unregistered' });
    expect(
      evaluatePermission({
        agentId: 'codex',
        operationId: 'ai_permission.update',
        preset: 'full_auto',
      }),
    ).toMatchObject({ decision: 'deny', reason: 'permission_settings_locked' });
  });

  it('keeps user denies above allow rules and presets, while ask rules outrank allow rules', () => {
    const context = {
      agentId: 'codex',
      operationId: 'goal.update',
      preset: 'full_auto' as const,
      globalRules: [
        {
          id: 'allow',
          agentId: null,
          object: 'goal' as const,
          action: 'update' as const,
          effect: 'allow' as const,
          source: 'user' as const,
        },
      ],
      agentRules: [
        {
          id: 'deny',
          agentId: 'codex',
          object: 'goal' as const,
          action: 'update' as const,
          effect: 'deny' as const,
          source: 'user' as const,
        },
      ],
    };
    expect(evaluatePermission(context)).toMatchObject({
      decision: 'deny',
      reason: 'user_deny',
      ruleId: 'deny',
    });
    expect(
      evaluatePermission({
        ...context,
        agentRules: [{ ...context.agentRules[0]!, id: 'ask', effect: 'ask' }],
      }),
    ).toMatchObject({ decision: 'ask', reason: 'ask_rule' });
  });

  it('never lets temporary grants override the global read-only preset', () => {
    const result = evaluatePermission({
      agentId: 'codex',
      operationId: 'goal.update',
      preset: 'read_only',
      now: 10,
      conversationRules: [
        {
          id: 'temporary',
          agentId: 'codex',
          object: 'goal',
          action: 'update',
          effect: 'allow',
          source: 'user',
          expiresAt: 20,
        },
      ],
    });
    expect(result).toMatchObject({ decision: 'deny', reason: 'preset' });
    expect(
      evaluatePermission({
        agentId: 'codex',
        operationId: 'goal.update',
        preset: 'read_only',
        now: 20,
        conversationRules: [
          {
            id: 'expired',
            agentId: 'codex',
            object: 'goal',
            action: 'update',
            effect: 'allow',
            source: 'user',
            expiresAt: 20,
          },
        ],
      }).decision,
    ).toBe('deny');
  });

  it('maps goal panel submission according to draft state', () => {
    expect(goalPanelSubmitOperationId(false)).toBe('goal.create');
    expect(goalPanelSubmitOperationId(true)).toBe('goal.update');
  });

  it('migrates missing write scopes as denies without importing a session preset', () => {
    const migration = migrateLegacyPermissionSettings({
      writeScopes: ['goals:write'],
      agentId: 'codex',
    });
    expect(migration.preset).toBe('confirm_each');
    expect(migration.migratedFrom).toBe('legacy-write-scopes-v2');
    expect(migration.rules).toHaveLength(18);
    expect(migration.rules.every((rule) => rule.agentId === 'codex')).toBe(true);
    expect(
      evaluatePermission({
        agentId: 'codex',
        operationId: 'task.create',
        preset: migration.preset,
        agentRules: migration.rules,
      }),
    ).toMatchObject({ decision: 'deny', reason: 'user_deny' });
    const scoped = migrateLegacyPermissionSettings({
      agentId: 'codex',
      writeScopes: [
        'goals:write',
        'tasks:write',
        'routines:write',
        'notifications:write',
        'schedules:write',
        'knowledge:write',
        'relations:write',
      ],
    });
    expect(scoped.preset).toBe('confirm_each');
    expect(scoped.rules).toEqual([]);
  });

  it.each([
    ['read_only', 'deny'],
    ['confirm_each', 'ask'],
    ['on_demand', 'ask'],
    ['full_auto', 'ask'],
  ] as const)('applies the high risk default for %s', (preset, decision) => {
    expect(
      evaluatePermission({
        agentId: 'codex',
        operationId: 'task.bulk_update',
        preset,
      }),
    ).toMatchObject({ decision, reason: 'preset' });
  });

  describe('dynamic bulk risk (#762)', () => {
    const updateAllowRule = {
      id: 'allow-task-update',
      agentId: null,
      object: 'task' as const,
      action: 'update' as const,
      effect: 'allow' as const,
      source: 'user' as const,
    };

    it('keeps the default threshold boundary exclusive', () => {
      expect(
        evaluatePermission({
          agentId: 'codex',
          operationId: 'task.update',
          preset: 'confirm_each',
          itemCount: 10,
          globalRules: [updateAllowRule],
        }),
      ).toMatchObject({ decision: 'allow', reason: 'allow_rule', operation: { risks: [] } });
    });

    it('escalates an over-threshold update even when an object grant exists', () => {
      expect(
        evaluatePermission({
          agentId: 'codex',
          operationId: 'task.update',
          preset: 'confirm_each',
          itemCount: 11,
          globalRules: [updateAllowRule],
        }),
      ).toMatchObject({ decision: 'ask', reason: 'preset', operation: { risks: ['bulk'] } });
    });

    it('keeps user denies and the read-only preset above dynamic bulk risk', () => {
      expect(
        evaluatePermission({
          agentId: 'codex',
          operationId: 'task.update',
          preset: 'confirm_each',
          itemCount: 11,
          agentRules: [{ ...updateAllowRule, id: 'deny', agentId: 'codex', effect: 'deny' }],
        }),
      ).toMatchObject({ decision: 'deny', reason: 'user_deny', ruleId: 'deny' });
      expect(
        evaluatePermission({
          agentId: 'codex',
          operationId: 'task.update',
          preset: 'read_only',
          itemCount: 11,
          globalRules: [updateAllowRule],
        }),
      ).toMatchObject({ decision: 'deny', reason: 'preset', operation: { risks: ['bulk'] } });
    });

    it('escalates dynamic bulk even in full auto and never escalates reads', () => {
      expect(
        evaluatePermission({
          agentId: 'codex',
          operationId: 'task.update',
          preset: 'full_auto',
          itemCount: 11,
          globalRules: [updateAllowRule],
        }),
      ).toMatchObject({ decision: 'ask', reason: 'preset', operation: { risks: ['bulk'] } });
      expect(
        evaluatePermission({
          agentId: 'codex',
          operationId: 'task.read',
          preset: 'confirm_each',
          itemCount: 500,
        }),
      ).toMatchObject({ decision: 'allow', reason: 'preset', operation: { risks: [] } });
    });

    it('honors a per-call threshold override', () => {
      const context = {
        agentId: 'codex',
        operationId: 'task.update',
        preset: 'confirm_each' as const,
        bulkThreshold: 3,
        globalRules: [updateAllowRule],
      };
      expect(evaluatePermission({ ...context, itemCount: 4 })).toMatchObject({
        decision: 'ask',
        operation: { risks: ['bulk'] },
      });
      expect(evaluatePermission({ ...context, itemCount: 3 })).toMatchObject({
        decision: 'allow',
        reason: 'allow_rule',
        operation: { risks: [] },
      });
    });
  });

  it('uses custom matrix cells and derives MCP hint metadata from the operation catalog', () => {
    expect(
      evaluatePermission({
        agentId: 'codex',
        operationId: 'goal.update',
        preset: 'custom',
        customMatrix: { goal: { update: 'allow' } },
      }).decision,
    ).toBe('allow');
    expect(permissionOperationMcpHints('goal.create')).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(permissionOperationMcpHints('task.bulk_update')).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(permissionOperationMcpHints('unregistered')).toBeUndefined();
    expect(permissionOperationMcpHints('task_plan_create')).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
    });
    expect(permissionOperationMcpHints('knowledge_search')).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(
      permissionOperationMcpHints('goal_panel_submit', {
        isGoalPanelEdit: true,
      }),
    ).toEqual({ readOnlyHint: false, destructiveHint: true });
  });

  describe('high-risk ceiling (#762 phase 4)', () => {
    const riskyOperations = [
      'goal.delete_permanent',
      'task.bulk_update',
      'notification.send_external',
    ] as const;
    const allowEverythingMatrix = {
      goal: { delete: 'allow' as const },
      task: { update: 'allow' as const },
      notification: { create: 'allow' as const },
    };

    it.each(['read_only', 'confirm_each', 'on_demand', 'full_auto', 'custom'] as const)(
      'never auto-approves risky operations under the %s preset',
      (preset) => {
        for (const operationId of riskyOperations) {
          expect(
            evaluatePermission({
              agentId: 'codex',
              operationId,
              preset,
              customMatrix: allowEverythingMatrix,
            }).decision,
          ).toBe(preset === 'read_only' ? 'deny' : 'ask');
        }
      },
    );

    it('does not let a remembered allow rule auto-approve a risky operation', () => {
      expect(
        evaluatePermission({
          agentId: 'codex',
          operationId: 'goal.delete_permanent',
          preset: 'full_auto',
          globalRules: [
            {
              id: 'allow-goal-delete',
              agentId: null,
              object: 'goal',
              action: 'delete',
              effect: 'allow',
              source: 'user',
            },
          ],
        }),
      ).toMatchObject({ decision: 'ask', reason: 'preset' });
    });

    it('keeps explicit user denies above the high-risk ceiling', () => {
      expect(
        evaluatePermission({
          agentId: 'codex',
          operationId: 'goal.delete_permanent',
          preset: 'full_auto',
          agentRules: [
            {
              id: 'deny-goal-delete',
              agentId: 'codex',
              object: 'goal',
              action: 'delete',
              effect: 'deny',
              source: 'user',
            },
          ],
        }),
      ).toMatchObject({ decision: 'deny', reason: 'user_deny', ruleId: 'deny-goal-delete' });
    });

    it('registers a permanent-deletion operation for every business object', () => {
      for (const object of [
        'goal',
        'key_result',
        'task',
        'routine',
        'knowledge',
        'notification',
        'schedule',
      ] as const) {
        expect(
          PERMISSION_OPERATIONS.find((candidate) => candidate.id === `${object}.delete_permanent`),
        ).toMatchObject({ object, action: 'delete', risks: ['delete_permanent'] });
      }
    });

    it('keeps ordinary recoverable deletes on the normal ladder', () => {
      expect(
        evaluatePermission({
          agentId: 'codex',
          operationId: 'goal.delete',
          preset: 'full_auto',
        }),
      ).toMatchObject({ decision: 'allow', reason: 'preset', operation: { risks: [] } });
      expect(
        evaluatePermission({
          agentId: 'codex',
          operationId: 'goal.delete',
          preset: 'confirm_each',
        }),
      ).toMatchObject({ decision: 'ask', reason: 'preset', operation: { risks: [] } });
    });
  });
});

describe('explicit application modes', () => {
  it.each([
    ['read-only', 'allow', 'deny', 'deny'],
    ['auto', 'allow', 'allow', 'ask'],
    ['full-access', 'allow', 'allow', 'allow'],
  ] as const)('%s applies to registered impacts only', (accessMode, read, standard, sensitive) => {
    const decide = (operationId: string, itemCount = 1, overwritesExistingContent = false) =>
      evaluatePermission({
        agentId: 'test',
        preset: 'confirm_each',
        accessMode,
        operationId,
        itemCount,
        overwritesExistingContent,
      }).decision;
    expect(decide('goal.read')).toBe(read);
    for (const id of [
      'task.plan.create',
      'goal.create',
      'relation.create',
      'knowledge.note.create',
      'key_result.create',
    ])
      expect(decide(id, 25)).toBe(standard);
    expect(decide('task.occurrence.complete')).toBe(standard);
    expect(decide('knowledge.note.update')).toBe(standard);
    expect(decide('knowledge.note.update', 1, true)).toBe(sensitive);
    expect(decide('task.plan.update', 25)).toBe(sensitive);
    for (const id of ['task.delete', 'task.delete_permanent', 'notification.send_external'])
      expect(decide(id)).toBe(sensitive);
    for (const id of ['ai_permission.update', 'unknown']) expect(decide(id)).toBe('deny');
  });
  it('does not widen an explicit denial or a read-only ceiling', () => {
    const context = {
      agentId: 'test',
      operationId: 'task.plan.create',
      accessMode: 'full-access',
    } as const;
    expect(evaluatePermission({ ...context, preset: 'read_only' }).decision).toBe('deny');
    expect(
      evaluatePermission({
        ...context,
        preset: 'custom',
        customMatrix: { task: { create: 'deny' } },
      }).decision,
    ).toBe('deny');
    expect(permissionOperationMcpHints('goal_panel_submit')?.destructiveHint).toBe(true);
  });
});
