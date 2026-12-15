/**
 * Adapted from pingdotgg/t3code@f2cb0959d8b78014f3f003d84b206569dbb4af05
 * packages/provider-core/src/server/handoffBudget.ts (selectHistory).
 * MIT, Copyright (c) 2026 T3 Tools Inc. See THIRD_PARTY_NOTICES.md.
 * Only eligible message bodies participate. The composer budgets in messages;
 * the host separately budgets the approved subset in rendered UTF-8 bytes.
 */
export function selectHandoffHistory<T extends { readonly role: string }>(
  messages: readonly T[],
  budget: number,
  cost: (message: T, index: number) => number,
): number[] {
  const selected = new Set<number>();
  function tryAdd(index: number) {
    if (index < 0 || selected.has(index)) return;
    const size = cost(messages[index]!, index);
    if (size <= budget) {
      selected.add(index);
      budget -= size;
    }
  }
  function latest(role: string) {
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index]?.role === role) return index;
    }
    return -1;
  }
  tryAdd(latest('user'));
  tryAdd(latest('assistant'));
  tryAdd(messages.findIndex((message) => message.role === 'user'));
  for (let index = messages.length - 1; index >= 0 && budget > 0; index--) tryAdd(index);
  return [...selected].sort((left, right) => left - right);
}
