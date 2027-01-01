import type { McpServer } from '@modelcontextprotocol/server';
import { GatewayGoalPlanSchema, validateGoalPlan } from '../contracts/goal-plan';
import { goalPlanToolDescriptors } from '../goal-plan-tool-descriptors';
import { applyGoalPlan, type GoalPlanApplyOptions } from './apply-goal-plan';
import {
  describeGoalPlan,
  missingGoalPlanPrerequisites,
  missingGoalPlanScopes,
} from './goal-plan-precheck';

export function registerGoalPlanTools(
  server: Pick<McpServer, 'registerTool'>,
  options?: GoalPlanApplyOptions,
  onResult?: (name: 'goal_plan_validate' | 'goal_plan_apply', outcome: string) => void,
): void {
  server.registerTool(
    'goal_plan_validate',
    goalPlanToolDescriptors.goal_plan_validate.definition,
    ({ plan }) => {
      const result = validateGoalPlan(plan);
      const parsed = GatewayGoalPlanSchema.safeParse(plan);
      // Input verdict and authorization precheck are distinct: only a valid
      // plan whose write surface already satisfies every prerequisite is
      // executable, and each operation is still authorized during apply. An
      // unparsable plan cannot be checked for scopes, so it reports only the
      // absent write surface, never a verdict about its grants.
      const prerequisites = missingGoalPlanPrerequisites(
        parsed.success ? parsed.data : undefined,
        options,
      );
      const executable = result.valid && prerequisites.length === 0;
      const missingScopes =
        parsed.success && options ? missingGoalPlanScopes(parsed.data, options) : [];
      const summary = parsed.success ? describeGoalPlan(parsed.data) : undefined;
      // Every plan write is a decision point: the trusted host binds one
      // aggregate approval to the previewed digest, while its own policy may
      // decide that no prompt is needed at all (Auto / Full Access inside the
      // grant). A missing scope is surfaced here, before any write.
      prerequisites.push(
        'Per-operation authorization is rechecked during apply; owner version and native-form policies must pass.',
      );
      // Still only an input verdict plus a scope/port precheck: the runtime
      // authorization of every individual operation is rechecked during apply.
      const objects = summary
        ? [
            ...new Set([
              summary.target.mode === 'create' ? 'goal.create' : 'goal.update',
              ...summary.effects.creates.map((item) => `${item.kind}.create`),
              ...summary.effects.modifies.map((item) => `${item.kind}.update`),
            ]),
          ]
        : [];
      // A policy precheck is consulted only when a host port supplies one and
      // the plan parsed; an absent port leaves the decision to the host.
      result.apply = {
        executable,
        prerequisites,
        ...(missingScopes.length ? { missingScopes } : {}),
        ...(summary ? { summary } : {}),
        ...(summary && options?.approval
          ? {
              approval: {
                decision: 'required',
                objects,
              },
            }
          : {}),
      };
      onResult?.('goal_plan_validate', result.valid ? 'OK' : 'INVALID_INPUT');
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        structuredContent: result,
      };
    },
  );
  if (!options) return;
  server.registerTool(
    'goal_plan_apply',
    goalPlanToolDescriptors.goal_plan_apply.definition,
    async (input) => {
      const result = await applyGoalPlan(input, options);
      onResult?.('goal_plan_apply', result.failures[0]?.code ?? 'OK');
      return {
        isError: result.status !== 'success',
        content: [
          ...(result.failures.length
            ? [{ type: 'text' as const, text: result.failures[0]!.code }]
            : []),
          { type: 'text' as const, text: JSON.stringify(result) },
        ],
        structuredContent: result,
      };
    },
  );
}
