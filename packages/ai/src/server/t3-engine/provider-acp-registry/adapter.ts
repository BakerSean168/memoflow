// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import type { LocalAgentDriver } from '@memoflow/ai-contracts';
import type { AcpSessionInfo } from '../provider-acp/session-runtime';
import { opencodeAcpFlavor } from './opencode-acp';
import { acpProviderMetadata, type AcpProviderMetadata } from './registry-support';

/**
 * Port of T3 `provider-acp-registry/src/server/adapter.ts` at the flavor seam.
 *
 * Generic stable v1 behavior lives in `acp/`. A flavor may only *validate* the
 * session a provider returned (for example, that it exposes a selectable model);
 * it must not add a second protocol loop or reinterpret events. A flavor that
 * cannot be satisfied makes the provider unavailable for that connection.
 */
export interface AcpRegistryFlavor {
  /** Called once after `session/new` or `session/resume` succeeds. */
  afterSession?(info: AcpSessionInfo): void;
}

const FLAVORS: Partial<Record<LocalAgentDriver, AcpRegistryFlavor>> = {
  opencode: opencodeAcpFlavor,
};

export interface AcpRegistryAdapter {
  readonly metadata: AcpProviderMetadata;
  readonly args: readonly string[];
  readonly flavor?: AcpRegistryFlavor;
}

export function acpRegistryAdapter(kind: LocalAgentDriver): AcpRegistryAdapter | undefined {
  const metadata = acpProviderMetadata(kind);
  if (!metadata) return undefined;
  return { metadata, args: metadata.args, flavor: FLAVORS[kind] };
}

/** Only the flavor seam is needed to validate a session; a user-added Agent has none. */
export function applyAcpFlavor(
  adapter: { readonly flavor?: AcpRegistryFlavor },
  info: AcpSessionInfo,
) {
  adapter.flavor?.afterSession?.(info);
}
