import { z } from 'zod';
import type { PluginTool } from './plugin-tool-registry';

/**
 * Frozen UI callTool protocol (also consumed by the host MCP tool registry):
 * `memoflow.*` uses the existing capability proxy; `plugin.*` resolves only an
 * enabled installation's own declared export through PluginToolRegistry.
 * Results retain the bridge `{ result }` envelope. Unknown or unavailable tools
 * use BRIDGE_TARGET_REJECTED with the stable UNAVAILABLE target code.
 *
 * BodySense exports body.summary with strict {}, and body.assessment.get and
 * body.training_plan.get with strict { id: nonempty string }. Until the kernel
 * arrives all three return this UNAVAILABLE value, including null asOf/revision;
 * they never start a process or access body data. Future sidecar implementations
 * must preserve these names, input contracts and unavailable representation.
 */
export const BodySenseUnavailableSchema = z
  .object({
    source: z.literal('bodysense'),
    asOf: z.null(),
    revision: z.null(),
    status: z.literal('UNAVAILABLE'),
    error: z.object({ code: z.literal('UNAVAILABLE') }).strict(),
  })
  .strict();

export const bodySenseContractTools: readonly PluginTool[] = [
  ['plugin.bodysense.body.summary', 'Read the body summary'],
  ['plugin.bodysense.body.assessment.get', 'Read a body assessment'],
  ['plugin.bodysense.body.training_plan.get', 'Read a body training plan'],
].map(([name, description]) => ({
  name,
  description,
  inputSchema: name.endsWith('.summary')
    ? z.object({}).strict()
    : z.object({ id: z.string().min(1) }).strict(),
  outputSchema: BodySenseUnavailableSchema,
  effect: 'read',
  requiredScope: name,
  timeoutMs: 5000,
  idempotency: 'none',
  async execute() {
    return BodySenseUnavailableSchema.parse({
      source: 'bodysense',
      asOf: null,
      revision: null,
      status: 'UNAVAILABLE',
      error: { code: 'UNAVAILABLE' },
    });
  },
}));
