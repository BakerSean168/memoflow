/**
 * Goal panel tool surface for the Desktop local-agent host.
 *
 * The panel is a native UI seam: these tools drive the Vue Goal editor through
 * the native panel bridge, and `submit` is the only path that persists through
 * the real owner form. Everything is registered only when a panel bridge is
 * bound and the caller's grant carries `goals:write`.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/server';
import { goalPanelSubmitOperationId, type LocalToolContext } from '@memoflow/ai';
import {
  assertGoalIntentCanCommit,
  GoalPanelPatchCommandSchema,
  GoalPanelAddKeyResultCommandSchema,
  GoalPanelRemoveKeyResultCommandSchema,
  GoalPanelFocusCommandSchema,
  GoalPanelSubmitCommandSchema,
  type GoalPanelCommand,
} from '@memoflow/ai-contracts';
import type { IDesktopNativePanelBridge } from './desktop-native-panel-bridge';

export interface GoalPanelToolsOptions {
  readonly server: McpServer;
  readonly context: LocalToolContext;
  readonly panelBridge: IDesktopNativePanelBridge;
}

export function registerGoalPanelTools(options: GoalPanelToolsOptions): void {
  const { server, context, panelBridge } = options;
  async function runPanelAction(command: GoalPanelCommand) {
    try {
      if (command.action === 'submit') assertGoalIntentCanCommit(context.goalIntent ?? '');
      const scope = command.action === 'snapshot' ? 'read' : 'goals:write';
      await context.authorize(scope);
      let response;
      if (command.action === 'submit') {
        const snapshot = await panelBridge.executeCommand(context, {
          action: 'snapshot',
        });
        const operationId = goalPanelSubmitOperationId(snapshot.snapshot?.mode === 'edit');
        response = await context.executeAuthorized(operationId, 'goal_panel_submit', async () => {
          await context.authorize(scope);
          return context.track(() => panelBridge.executeCommand(context, command));
        });
      } else {
        response = await context.track(() => panelBridge.executeCommand(context, command));
      }
      if (!response.ok) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: response.error?.message ?? 'Panel command failed',
            },
          ],
          structuredContent: {
            error: response.error,
            snapshot: response.snapshot,
          },
        };
      }
      const structured = response.submitResult
        ? {
            submitResult: response.submitResult,
            snapshot: response.snapshot,
          }
        : { snapshot: response.snapshot };
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(structured) }],
        structuredContent: structured,
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: error instanceof Error ? error.message : 'INTERNAL_ERROR',
          },
        ],
      };
    }
  }

  server.registerTool(
    'goal_panel_snapshot',
    {
      description:
        'Get a bounded snapshot of the current Goal business panel, including draft state, key results, dirty/busy status, and allowed actions.',
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    () => runPanelAction({ action: 'snapshot' }),
  );

  if (context.writeScopes.includes('goals:write')) {
    server.registerTool(
      'goal_panel_open',
      {
        description:
          'Open the Goal editor panel in create or edit mode and claim exclusive control for this run.',
        inputSchema: z
          .object({
            mode: z.enum(['create', 'edit']).optional(),
            goalId: z.string().optional(),
          })
          .strict(),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (input) =>
        runPanelAction({
          action: 'open',
          mode: input.mode,
          goalId: input.goalId,
        }),
    );

    server.registerTool(
      'goal_panel_patch',
      {
        description:
          'Patch fields of the controlled Goal draft. Changes are reflected in the Vue form immediately.',
        inputSchema: GoalPanelPatchCommandSchema.omit({ action: true }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (input) => runPanelAction({ action: 'patch', ...input }),
    );

    server.registerTool(
      'goal_panel_add_key_result',
      {
        description: 'Add a new Key Result to the controlled Goal draft.',
        inputSchema: GoalPanelAddKeyResultCommandSchema.omit({
          action: true,
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      (input) => runPanelAction({ action: 'add_key_result', ...input }),
    );

    server.registerTool(
      'goal_panel_remove_key_result',
      {
        description: 'Remove a Key Result by index from the controlled Goal draft.',
        inputSchema: GoalPanelRemoveKeyResultCommandSchema.omit({
          action: true,
        }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      (input) => runPanelAction({ action: 'remove_key_result', ...input }),
    );

    server.registerTool(
      'goal_panel_focus',
      {
        description:
          'Focus a specific field in the controlled Goal form (name, summary, or description).',
        inputSchema: GoalPanelFocusCommandSchema.omit({ action: true }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (input) => runPanelAction({ action: 'focus', ...input }),
    );

    server.registerTool(
      'goal_panel_submit',
      {
        description:
          'Validate and persist the controlled Goal draft through the real owner form. Returns saved goal information and releases panel.',
        inputSchema: GoalPanelSubmitCommandSchema.omit({ action: true }),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      (input) => runPanelAction({ action: 'submit', ...input }),
    );

    server.registerTool(
      'goal_panel_release',
      {
        description: 'Release exclusive control of the Goal panel.',
        inputSchema: z.object({}).strict(),
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      () => runPanelAction({ action: 'release' }),
    );
  }
}
