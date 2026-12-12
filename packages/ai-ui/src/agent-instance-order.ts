import type { AgentDriverKind, AgentInstance } from '@memoflow/ai-contracts';

/**
 * Fixed Desktop grouping, independent of enabled/probe state or display name.
 *
 * User-added ACP Agents come last: their order among themselves stays stable by
 * creation time, so adding one never reshuffles the built-in Agents above it.
 */
const DRIVER_ORDER: readonly AgentDriverKind[] = [
  'codex',
  'claude',
  'pi',
  'dsh',
  'antigravity',
  'gemini',
  'opencode',
  'goose',
  'custom-acp',
];

export function sortAgentInstances(instances: readonly AgentInstance[]): AgentInstance[] {
  const rank = (driver: AgentDriverKind) => {
    const found = DRIVER_ORDER.indexOf(driver);
    return found === -1 ? DRIVER_ORDER.length : found;
  };
  return [...instances].sort(
    (left, right) =>
      rank(left.driver) - rank(right.driver) ||
      left.createdAt - right.createdAt ||
      left.instanceId.localeCompare(right.instanceId),
  );
}
