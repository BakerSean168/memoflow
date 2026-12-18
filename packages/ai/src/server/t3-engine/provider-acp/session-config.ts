// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import { z } from 'zod';
import { LocalAgentError } from '../../../shared/local-agent-error';

/**
 * Port of T3 `provider-acp/src/server/sessionConfig.ts` for MemoFlow's model and
 * mode surface. It keeps T3's rule that only negotiated values are offered:
 * no hard-coded model list, no inferred effort tiers, and an unknown selection
 * is a protocol error rather than a silent fallback to another model.
 */

const MODEL_CONFIG_ID = 'model';
const selectOption = z.object({
  id: z.string(),
  category: z.string().optional(),
  type: z.literal('select'),
  currentValue: z.string(),
  options: z.array(z.unknown()).max(2000),
});
const choice = z.object({ value: z.string().min(1).max(512), name: z.string().max(240) });
const choiceGroup = z.object({
  group: z.string().min(1),
  name: z.string().max(240),
  options: z.array(choice).max(2000),
});
const sessionState = z.object({
  configOptions: z.array(z.unknown()).max(200).optional(),
  models: z
    .object({
      currentModelId: z.string().min(1).max(512),
      availableModels: z
        .array(z.object({ modelId: z.string().min(1).max(512), name: z.string().min(1).max(240) }))
        .max(2000),
    })
    .optional(),
  modes: z
    .object({
      currentModeId: z.string(),
      availableModes: z
        .array(z.object({ id: z.string(), name: z.string().optional() }).passthrough())
        .max(20),
    })
    .optional(),
});

export interface AcpModel {
  id: string;
  name: string;
  provider?: string;
  reasoningEfforts?: string[];
  defaultReasoningEffort?: string;
}

export interface AcpSessionConfig {
  models: AcpModel[];
  currentModelId: string;
  /** `config` = one grouped select; `models` = legacy flat model list. */
  selection: 'config' | 'models';
  modelConfigId?: string;
  thinkingConfigId?: string;
  currentReasoningEffort?: string;
}

export interface AcpSessionModes {
  currentModeId: string;
  availableModes: readonly { id: string; name?: string }[];
}

function selectOptions(raw: unknown) {
  return (Array.isArray(raw) ? raw : [])
    .map((value) => selectOption.safeParse(value))
    .filter((value) => value.success)
    .map((value) => value.data);
}

function choices(raw: unknown) {
  const group = choiceGroup.safeParse(raw);
  return group.success ? group.data.options : [raw];
}

function readThinking(options: ReturnType<typeof selectOptions>) {
  const thinking = options.find(
    (value) => value.id === 'thinking_level' || value.category === 'thought_level',
  );
  const efforts =
    thinking?.options.flatMap((entry) =>
      choices(entry).flatMap((candidate) => {
        const parsed = choice.safeParse(candidate);
        return parsed.success ? [parsed.data.value] : [];
      }),
    ) ?? [];
  const valid =
    thinking &&
    efforts.length > 0 &&
    new Set(efforts).size === efforts.length &&
    efforts.includes(thinking.currentValue);
  return valid
    ? {
        reasoningEfforts: efforts,
        defaultReasoningEffort: thinking.currentValue,
        thinkingConfigId: thinking.id,
        currentReasoningEffort: thinking.currentValue,
      }
    : {};
}

/**
 * Decode a `session/new` or `session/load` response. Accepts both the grouped
 * `configOptions` shape used by current Agents and the older flat `models`
 * array; anything else is a protocol error.
 */
export function readAcpSessionConfig(raw: unknown): AcpSessionConfig {
  const state = sessionState.parse(raw);
  const options = selectOptions(state.configOptions);
  const current = options.find(
    (value) => value.id === MODEL_CONFIG_ID || value.category === 'model',
  );
  const thinking = readThinking(options);
  if (!current) {
    if (!state.models) throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    const models = state.models.availableModels.map((model) => ({
      id: model.modelId,
      name: model.name,
      ...(thinking.reasoningEfforts
        ? {
            reasoningEfforts: thinking.reasoningEfforts,
            defaultReasoningEffort: thinking.defaultReasoningEffort,
          }
        : {}),
    }));
    if (
      (models.length > 0 && !models.some((model) => model.id === state.models!.currentModelId)) ||
      new Set(models.map((model) => model.id)).size !== models.length
    )
      throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
    return {
      models,
      currentModelId: state.models.currentModelId,
      selection: 'models',
      ...(thinking.thinkingConfigId
        ? {
            thinkingConfigId: thinking.thinkingConfigId,
            currentReasoningEffort: thinking.currentReasoningEffort,
          }
        : {}),
    };
  }
  const models: AcpModel[] = [];
  for (const rawOption of current.options) {
    const group = choiceGroup.safeParse(rawOption);
    for (const candidate of group.success ? group.data.options : [rawOption]) {
      const parsed = choice.safeParse(candidate);
      if (!parsed.success) throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
      models.push({
        id: parsed.data.value,
        name: parsed.data.name,
        ...(thinking.reasoningEfforts
          ? {
              reasoningEfforts: thinking.reasoningEfforts,
              defaultReasoningEffort: thinking.defaultReasoningEffort,
            }
          : {}),
        ...(group.success ? { provider: group.data.name } : {}),
      });
    }
  }
  if (
    models.length > 2000 ||
    (models.length > 0 && !models.some((model) => model.id === current.currentValue))
  )
    throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
  if (new Set(models.map((model) => model.id)).size !== models.length)
    throw new LocalAgentError('LOCAL_AGENT_PROTOCOL_ERROR');
  return {
    models,
    currentModelId: current.currentValue,
    selection: 'config',
    modelConfigId: current.id,
    ...(thinking.thinkingConfigId
      ? {
          thinkingConfigId: thinking.thinkingConfigId,
          currentReasoningEffort: thinking.currentReasoningEffort,
        }
      : {}),
  };
}

export function readAcpSessionModes(raw: unknown): AcpSessionModes | undefined {
  return sessionState.parse(raw).modes;
}

/** Only recognized unrestricted modes have known semantics; list order proves nothing. */
export function resolveAcpMode(
  modes: AcpSessionModes,
  runtimeMode: string | undefined,
): string | undefined {
  const permissive = ['bypassPermissions', 'yolo', 'full-access', 'auto-approve'].find((id) =>
    modes.availableModes.some((mode) => mode.id === id),
  );
  const desired = runtimeMode === 'full-access' ? (permissive ?? 'default') : 'default';
  return modes.availableModes.some((mode) => mode.id === desired) ? desired : undefined;
}

/** Read back one option after `session/set_config_option`; never assume it applied. */
export function readAcpConfigValue(raw: unknown, configId: string): string | undefined {
  return selectOptions(sessionState.parse(raw).configOptions).find(
    (option) => option.id === configId,
  )?.currentValue;
}
