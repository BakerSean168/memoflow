import type { McpServer } from '@modelcontextprotocol/server';
import { GatewayGoalPlanSchema, validateGoalPlan } from '../contracts/goal-plan';
import { goalPlanToolDescriptors } from '../goal-plan-tool-descriptors';
import {
  applyGoalPlan,
  missingGoalPlanPrerequisites,
  type GoalPlanApplyOptions,
} from './apply-goal-plan';

export function registerGoalPlanTools(
  server: McpServer,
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
      prerequisites.push(
        'Per-operation authorization is rechecked during apply; owner version and native-form policies must pass.',
      );
      // Still only an input verdict plus a scope/port precheck: the runtime
      // authorization of every individual operation is rechecked during apply.
      result.apply = { executable: result.valid && prerequisites.length === 1, prerequisites };
      onResult?.('goal_plan_validate', result.valid ? 'OK' : 'INVALID_INPUT');
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        structuredContent: result,
      };
    },
  );
  if (!options?.authority.scopes.includes('goals:write')) return;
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
