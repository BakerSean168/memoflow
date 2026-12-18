/**
 * Ported from pingdotgg/t3code (MIT License, SHA 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5)
 * apps/web/src/modelOrdering.ts (replaces the effect/Order dependency with a
 * plain comparator; sorting behavior stays identical).
 */
import type { ProviderInstanceId } from '@memoflow/ai-contracts';

export interface ModelSlugItem {
  readonly slug: string;
}

export interface ProviderModelItem extends ModelSlugItem {
  readonly instanceId: ProviderInstanceId;
}

export function providerModelKey(instanceId: ProviderInstanceId, slug: string): string {
  return `${instanceId}:${slug}`;
}

function rankByValue(values: ReadonlyArray<string>): ReadonlyMap<string, number> {
  return new Map(values.map((value, index) => [value, index] as const));
}

function toSet(
  values: ReadonlySet<string> | ReadonlyArray<string> | undefined,
): ReadonlySet<string> {
  return values instanceof Set ? values : new Set(values ?? []);
}

function compareOptionalRank<T>(left: T, right: T, rank: (item: T) => number | undefined): number {
  const leftRank = rank(left) ?? Number.POSITIVE_INFINITY;
  const rightRank = rank(right) ?? Number.POSITIVE_INFINITY;
  return leftRank === rightRank ? 0 : leftRank < rightRank ? -1 : 1;
}

export function sortModelsForProviderInstance<T extends ModelSlugItem>(
  models: ReadonlyArray<T>,
  options?: {
    readonly modelOrder?: ReadonlyArray<string>;
    readonly favoriteModels?: ReadonlySet<string> | ReadonlyArray<string>;
    readonly groupFavorites?: boolean;
  },
): T[] {
  const modelOrder = options?.modelOrder ?? [];
  const favoriteModels = toSet(options?.favoriteModels);
  const orderBySlug = rankByValue(modelOrder);
  const originalOrder = rankByValue(models.map((model) => model.slug));
  return [...models].sort((left, right) => {
    if (options?.groupFavorites === true) {
      const favoriteDelta =
        Number(favoriteModels.has(right.slug)) - Number(favoriteModels.has(left.slug));
      if (favoriteDelta !== 0) return favoriteDelta;
    }
    const byOrder = compareOptionalRank(left, right, (model) => orderBySlug.get(model.slug));
    if (byOrder !== 0) return byOrder;
    return compareOptionalRank(left, right, (model) => originalOrder.get(model.slug));
  });
}

export function sortProviderModelItems<T extends ProviderModelItem>(
  items: ReadonlyArray<T>,
  options?: {
    readonly favoriteModelKeys?: ReadonlySet<string> | ReadonlyArray<string>;
    readonly groupFavorites?: boolean;
    readonly instanceOrder?: ReadonlyArray<ProviderInstanceId>;
  },
): T[] {
  const favoriteModelKeys = toSet(options?.favoriteModelKeys);
  const instanceOrder = new Map(
    (options?.instanceOrder ?? []).map((instanceId, index) => [instanceId, index] as const),
  );
  const originalOrder = rankByValue(
    items.map((item) => providerModelKey(item.instanceId, item.slug)),
  );
  return [...items].sort((left, right) => {
    if (options?.groupFavorites === true) {
      const favoriteDelta =
        Number(favoriteModelKeys.has(providerModelKey(right.instanceId, right.slug))) -
        Number(favoriteModelKeys.has(providerModelKey(left.instanceId, left.slug)));
      if (favoriteDelta !== 0) return favoriteDelta;
    }
    const byInstance = compareOptionalRank(left, right, (item) =>
      instanceOrder.get(item.instanceId),
    );
    if (byInstance !== 0) return byInstance;
    return compareOptionalRank(left, right, (item) =>
      originalOrder.get(providerModelKey(item.instanceId, item.slug)),
    );
  });
}
