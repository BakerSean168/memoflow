/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * packages/shared/src/model.ts (framework-free option helpers; Effect Schema decoded
 * to MemoFlow's ai-contracts zod schemas).
 */
import {
  createModelCapabilities,
  cloneDescriptor,
  type ModelCapabilities,
  type ModelSelection,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ProviderOptionSelectionValue,
} from '@memoflow/ai-contracts';

function getRawSelectionValueById(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  const selection = selections?.find((candidate) => candidate.id === id);
  return selection?.value;
}

function getProviderOptionSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | boolean | undefined {
  return getRawSelectionValueById(selections, id);
}

function getProviderOptionStringSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): string | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === 'string' ? value : undefined;
}

function getProviderOptionBooleanSelectionValue(
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
  id: string,
): boolean | undefined {
  const value = getProviderOptionSelectionValue(selections, id);
  return typeof value === 'boolean' ? value : undefined;
}

export function getModelSelectionStringOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): string | undefined {
  return getProviderOptionStringSelectionValue(modelSelection?.options, id);
}

export function getModelSelectionBooleanOptionValue(
  modelSelection: ModelSelection | null | undefined,
  id: string,
): boolean | undefined {
  return getProviderOptionBooleanSelectionValue(modelSelection?.options, id);
}

function canonicalModelSelectionOptions(
  modelSelection: ModelSelection,
): ReadonlyArray<readonly [id: string, value: string | boolean]> {
  return (modelSelection.options ?? [])
    .map((selection): readonly [id: string, value: string | boolean] => [
      selection.id,
      selection.value,
    ])
    .sort(([leftId], [rightId]) => (leftId < rightId ? -1 : leftId > rightId ? 1 : 0));
}

export function modelSelectionsEqual(left: ModelSelection, right: ModelSelection): boolean {
  if (left.instanceId !== right.instanceId || left.model !== right.model) {
    return false;
  }
  const leftOptions = canonicalModelSelectionOptions(left);
  const rightOptions = canonicalModelSelectionOptions(right);
  return (
    leftOptions.length === rightOptions.length &&
    leftOptions.every(
      ([id, value], index) => id === rightOptions[index]?.[0] && value === rightOptions[index]?.[1],
    )
  );
}

/**
 * Whether a composer's draft model pick is what the thread already runs. Web sends
 * `fastMode: false` for models with a fast toggle while mobile omits it, so off counts as unset.
 */
export function draftModelPickMatchesThread(pick: ModelSelection, thread: ModelSelection): boolean {
  const withoutFastModeOff = (selection: ModelSelection) => {
    const fastMode = selection.options?.find((option) => option.id === 'fastMode');
    return createModelSelection(selection.instanceId, selection.model, [
      ...(selection.options?.filter((option) => option.id !== 'fastMode') ?? []),
      ...(fastMode !== undefined && fastMode.value !== false ? [fastMode] : []),
    ]);
  };
  return modelSelectionsEqual(withoutFastModeOff(pick), withoutFastModeOff(thread));
}

/** Cursor ACP can default Fast to true; T3 requires a user selection. */
export function withImplicitFastModeDefault(
  caps: ModelCapabilities,
  modelOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  const hasExplicitFastMode = modelOptions?.some((selection) => selection.id === 'fastMode');
  if (hasExplicitFastMode) {
    return modelOptions ?? undefined;
  }
  const hasFastModeDescriptor = caps.optionDescriptors?.some(
    (descriptor) => descriptor.type === 'boolean' && descriptor.id === 'fastMode',
  );
  if (!hasFastModeDescriptor) {
    return modelOptions ?? undefined;
  }
  return [...(modelOptions ?? []), { id: 'fastMode', value: false }];
}

function resolveDescriptorChoiceValue(
  descriptor: Extract<ProviderOptionDescriptor, { type: 'select' }>,
  raw: string | null | undefined,
): string | undefined {
  const trimmed = trimOrNull(raw);
  if (!trimmed) {
    return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.length === 0) {
    return trimmed;
  }
  if (
    descriptor.promptInjectedValues?.includes(trimmed) &&
    descriptor.options.some((option) => option.id === trimmed)
  ) {
    return descriptor.options.find((option) => option.isDefault)?.id;
  }
  if (descriptor.options.some((option) => option.id === trimmed)) {
    return trimmed;
  }
  return descriptor.currentValue ?? descriptor.options.find((option) => option.isDefault)?.id;
}

function withDescriptorCurrentValue(
  descriptor: ProviderOptionDescriptor,
  rawCurrentValue: string | boolean | undefined,
): ProviderOptionDescriptor {
  if (descriptor.type === 'boolean') {
    if (typeof rawCurrentValue === 'boolean') {
      return {
        ...descriptor,
        currentValue: rawCurrentValue,
      };
    }
    return descriptor;
  }
  const currentValue =
    typeof rawCurrentValue === 'string'
      ? resolveDescriptorChoiceValue(descriptor, rawCurrentValue)
      : resolveDescriptorChoiceValue(descriptor, descriptor.currentValue);
  if (!currentValue) {
    const { currentValue: _unusedCurrentValue, ...rest } = descriptor;
    return rest;
  }
  return {
    ...descriptor,
    currentValue,
  };
}

// Ultracode was a Claude effort level before it became its own toggle; that level ran at xhigh.
export function withLegacyUltracodeEffort<
  Selections extends ReadonlyArray<ProviderOptionSelection> | null | undefined,
>(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: Selections,
): Selections | Array<ProviderOptionSelection> {
  if (
    getRawSelectionValueById(selections, 'effort') !== 'ultracode' ||
    !descriptors?.some(
      (descriptor) => descriptor.id === 'ultracode' && descriptor.type === 'boolean',
    )
  ) {
    return selections;
  }
  return [
    ...(selections ?? []).map((selection) =>
      selection.id === 'effort' && selection.value === 'ultracode'
        ? { id: 'effort', value: 'xhigh' }
        : selection,
    ),
    ...(getRawSelectionValueById(selections, 'ultracode') === undefined
      ? [{ id: 'ultracode', value: true }]
      : []),
  ];
}

export function getProviderOptionDescriptors(input: {
  caps: ModelCapabilities;
  selections?: ReadonlyArray<ProviderOptionSelection> | null | undefined;
}): ReadonlyArray<ProviderOptionDescriptor> {
  const { caps } = input;
  const baseDescriptors = (caps.optionDescriptors ?? []).map(cloneDescriptor);
  const selections = withLegacyUltracodeEffort(baseDescriptors, input.selections);

  return baseDescriptors.map((descriptor) =>
    withDescriptorCurrentValue(
      descriptor,
      getRawSelectionValueById(selections, descriptor.id) ?? descriptor.currentValue,
    ),
  );
}

function getReportedOptionValue(
  id: string,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
) {
  if (
    !selection ||
    !reportedSelection ||
    selection.instanceId !== reportedSelection.instanceId ||
    selection.model !== reportedSelection.model ||
    selection.options?.some((option) => option.id === id)
  )
    return undefined;
  return getRawSelectionValueById(reportedSelection.options, id);
}

export function getProviderOptionStatedValue(
  id: string,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
) {
  return (
    getRawSelectionValueById(selection?.options, id) ??
    getReportedOptionValue(id, selection, reportedSelection)
  );
}

/** The variant choice that sends no variant; distinct from any variant name a provider defines. */
export const DEFAULT_VARIANT_CHOICE_ID = 't3:default';

export function getProviderOptionCurrentValue(
  descriptor: ProviderOptionDescriptor | null | undefined,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | boolean | undefined {
  if (!descriptor) {
    return undefined;
  }
  const hasExplicitOption = selection?.options?.some((option) => option.id === descriptor.id);
  // Reported values are display-only; callers that build dispatch options omit this context.
  const reportedValue = getReportedOptionValue(descriptor.id, selection, reportedSelection);
  if (reportedValue !== undefined) return reportedValue;
  // Without an explicit variant none is sent, which is exactly the catalog's Default choice.
  if (
    descriptor.type === 'select' &&
    descriptor.id === 'variant' &&
    selection &&
    !hasExplicitOption &&
    descriptor.options.some((option) => option.id === DEFAULT_VARIANT_CHOICE_ID)
  ) {
    return DEFAULT_VARIANT_CHOICE_ID;
  }
  if (descriptor.id === 'variant' && selection && !hasExplicitOption) return undefined;
  if (descriptor.type === 'boolean') {
    return descriptor.currentValue;
  }
  if (descriptor.currentValue) {
    return descriptor.currentValue;
  }
  return descriptor.options.find((option) => option.isDefault)?.id;
}

export function getProviderOptionCurrentLabel(
  descriptor: ProviderOptionDescriptor | null | undefined,
  selection?: ModelSelection | null,
  reportedSelection?: ModelSelection | null,
): string | undefined {
  if (!descriptor) {
    return undefined;
  }
  if (descriptor.type === 'boolean') {
    return typeof descriptor.currentValue === 'boolean'
      ? descriptor.currentValue
        ? 'On'
        : 'Off'
      : undefined;
  }
  const currentValue = getProviderOptionCurrentValue(descriptor, selection, reportedSelection);
  return (
    descriptor.options.find((option) => option.id === currentValue)?.label ??
    (getReportedOptionValue(descriptor.id, selection, reportedSelection) === 'default'
      ? 'Default'
      : descriptor.id === 'variant'
        ? 'Unknown'
        : undefined)
  );
}

export function buildProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!descriptors || descriptors.length === 0) {
    return undefined;
  }

  const nextSelections: Array<ProviderOptionSelection> = [];

  for (const descriptor of descriptors) {
    const value = getProviderOptionCurrentValue(descriptor);
    if (typeof value === 'string' || typeof value === 'boolean') {
      nextSelections.push({ id: descriptor.id, value });
    }
  }

  return nextSelections.length > 0 ? nextSelections : undefined;
}

export function buildExplicitProviderOptionSelectionsFromDescriptors(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | null | undefined,
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): Array<ProviderOptionSelection> | undefined {
  if (!selections || selections.length === 0) {
    return undefined;
  }
  const explicitIds = new Set(
    withLegacyUltracodeEffort(descriptors, selections).map(({ id }) => id),
  );
  const normalized = buildProviderOptionSelectionsFromDescriptors(descriptors)?.filter(
    (selection) => explicitIds.has(selection.id),
  );
  return normalized && normalized.length > 0 ? normalized : undefined;
}

export function isClaudeUltrathinkPrompt(text: string | null | undefined): boolean {
  return typeof text === 'string' && /\bultrathink\b/i.test(text);
}

function trimOrNull<T extends string>(value: T | null | undefined): T | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim() as T;
  return trimmed || null;
}

export function createModelSelection(
  instanceId: ModelSelection['instanceId'],
  model: string,
  options?: ReadonlyArray<ProviderOptionSelection> | null,
): ModelSelection {
  const selections = options ? options.map((selection) => ({ ...selection })) : [];
  const base: ModelSelection = {
    instanceId,
    model,
  };
  return selections.length > 0 ? { ...base, options: selections } : base;
}

// A queued turn keeps its other explicit choices even if the catalog changed while offline.
export function normalizeQueuedCodexEffort(
  selection: ModelSelection,
  capabilities: ModelCapabilities | null | undefined,
): ModelSelection {
  const effort = getModelSelectionStringOptionValue(selection, 'reasoningEffort');
  if (!capabilities || !effort || !selection.options) return selection;
  const descriptor = capabilities.optionDescriptors?.find(({ id }) => id === 'reasoningEffort');
  const value =
    descriptor?.type === 'select' ? resolveDescriptorChoiceValue(descriptor, effort) : undefined;
  if (value === effort) return selection;
  const options = selection.options.filter(({ id }) => id !== 'reasoningEffort');
  if (value) options.push({ id: 'reasoningEffort', value });
  return createModelSelection(selection.instanceId, selection.model, options);
}

export function normalizeSelectionOptions(
  selection: ModelSelection,
  driver: string | undefined,
  capabilities: ModelCapabilities | null | undefined,
): ModelSelection {
  if (!capabilities || !selection.options?.length || driver === 'antigravity') return selection;
  let selections = selection.options;
  if (driver === 'codex') {
    const saved = getModelSelectionStringOptionValue(selection, 'serviceTier');
    const tier = capabilities.optionDescriptors?.find(({ id }) => id === 'serviceTier');
    const wantsFast =
      saved === 'fast' ||
      saved === 'priority' ||
      (saved === undefined && getModelSelectionBooleanOptionValue(selection, 'fastMode'));
    if (wantsFast && tier?.type === 'select' && !tier.options.some(({ id }) => id === saved)) {
      const fast =
        tier.options.find(({ id }) => id === 'fast' || id === 'priority') ??
        tier.options.find(({ label }) => label === 'Fast');
      if (fast) {
        selections = [
          ...selections.filter(({ id }) => id !== 'serviceTier'),
          { id: 'serviceTier', value: fast.id },
        ];
      }
    }
  }
  const options = buildExplicitProviderOptionSelectionsFromDescriptors(
    getProviderOptionDescriptors({ caps: capabilities, selections }),
    selections,
  );
  return options
    ? { ...selection, options }
    : { instanceId: selection.instanceId, model: selection.model };
}

/** A model picker's pick: re-picking the current model keeps its options, another model starts without any. */
export function pickModelSelection(
  current: ModelSelection | null | undefined,
  instanceId: ModelSelection['instanceId'],
  model: string,
): ModelSelection {
  return current?.instanceId === instanceId && current.model === model
    ? current
    : createModelSelection(instanceId, model);
}

export function resolvePromptInjectedEffort(
  caps: ModelCapabilities,
  rawEffort: string | null | undefined,
): string | null {
  const trimmed = trimOrNull(rawEffort);
  if (!trimmed) return null;
  const descriptors = getProviderOptionDescriptors({ caps });
  for (const descriptor of descriptors) {
    if (descriptor.type === 'select' && descriptor.promptInjectedValues?.includes(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

export { createModelCapabilities };
export type { ProviderOptionSelectionValue };
