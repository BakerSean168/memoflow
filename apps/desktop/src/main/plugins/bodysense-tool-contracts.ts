import { z } from 'zod';
import type { PluginTool } from './plugin-tool-registry';

/** Frozen first-stage contract: no kernel process or body data is accessed. */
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
