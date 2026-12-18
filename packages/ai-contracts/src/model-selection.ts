/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/contracts/src/modelSelection.ts.
 */
import { z } from 'zod';
import { TrimmedNonEmptyStringSchema } from './base-schemas';
import { ProviderOptionSelectionsSchema } from './model';
import { ProviderInstanceIdSchema } from './provider-instance';

const ModelSelectionWireSchema = z.object({
  instanceId: ProviderInstanceIdSchema,
  model: TrimmedNonEmptyStringSchema,
  options: ProviderOptionSelectionsSchema.optional(),
});

const ModelSelectionSourceSchema = z.object({
  provider: z.unknown().optional(),
  instanceId: z.unknown().optional(),
  model: z.unknown(),
  options: z.unknown().nullable().optional(),
});

export const ModelSelectionSchema = ModelSelectionSourceSchema.transform((raw, ctx) => {
  const instanceIdSource =
    raw.instanceId !== undefined
      ? raw.instanceId
      : typeof raw.provider === 'string'
        ? raw.provider
        : undefined;
  const base: Record<string, unknown> = {
    instanceId: instanceIdSource,
    model: raw.model,
  };
  if (raw.options !== undefined && raw.options !== null) base.options = raw.options;
  const parsed = ModelSelectionWireSchema.safeParse(base);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      ctx.addIssue({
        code: 'custom',
        path: issue.path,
        message: issue.message,
      });
    }
    return z.NEVER;
  }
  return parsed.data;
});
export type ModelSelection = z.infer<typeof ModelSelectionSchema>;
