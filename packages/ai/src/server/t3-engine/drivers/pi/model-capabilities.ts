// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { z } from 'zod';
import type { LocalAgentModel } from '@memoflow/ai-contracts';

/**
 * Port of T3 `packages/provider-pi/src/server/modelCapabilities.ts`.
 *
 * Pi only advertises `{ id, provider, name }` from `get_available_models`.
 * MemoFlow must not invent reasoning-effort or service-tier levels; the option
 * surface stays empty so the UI shows exactly what the Agent reports.
 */
export const piModelCapabilities = {
  discoversModels: true,
  supportsModelOptions: false,
  reason: 'Pi reports provider/model id and display name only; no effort or service-tier options',
} as const;

export const piModelsSchema = z.object({
  models: z
    .array(
      z.object({
        id: z.string().min(1).max(500),
        provider: z.string().min(1).max(240),
        name: z.string().max(240),
      }),
    )
    .max(2000),
});

export interface PiModel {
  id: string;
  provider: string;
  name: string;
}

/** Composite identity used by the runtime's model choice. */
export function piModelId(model: PiModel): string {
  return `${model.provider}/${model.id}`;
}

export function piModelCatalog(models: readonly PiModel[]): LocalAgentModel[] {
  return models.map((model) => ({
    id: piModelId(model),
    name: model.name,
    provider: model.provider,
  }));
}

export function findPiModel(models: readonly PiModel[], modelId: string): PiModel | undefined {
  return models.find((model) => piModelId(model) === modelId);
}
