// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import type { LocalAgentDriver } from '@memoflow/ai-contracts';
import { LocalAgentError } from '../../../shared/local-agent-error';

/**
 * Port of T3 `provider-acp-registry/src/server/AcpRegistrySupport.ts` limited to
 * the first release's registry metadata.
 *
 * The registry is deliberately a *validated* list, not the upstream catalog:
 * an Agent appears here only after the offline differential evidence in this
 * slice passed. Listing an Agent is not support, and no entry implies automatic
 * download or installation — every Agent is a user-installed CLI with a fixed,
 * verified version. Qoder/CodeBuddy/Copilot are intentionally absent until
 * their own acceptance lands.
 */

export interface AcpProviderMetadata {
  readonly kind: LocalAgentDriver;
  readonly label: string;
  /** User-installed command name; never an absolute path chosen by MemoFlow. */
  readonly command: string;
  /** Provider-specific ACP entry arguments. Never arbitrary user argv. */
  readonly args: readonly string[];
  /** Version this slice was accepted against. A newer CLI is not assumed compatible. */
  readonly validatedVersion: string;
  readonly license: string;
  readonly homepage: string;
}

/** Ordered by acceptance order in this slice; the runtime and registry both read it. */
const PROVIDERS: Partial<Record<LocalAgentDriver, AcpProviderMetadata>> = {
  gemini: {
    kind: 'gemini',
    label: 'Gemini CLI',
    command: 'gemini',
    args: ['--acp'],
    validatedVersion: '0.72.0',
    license: 'Apache-2.0',
    homepage: 'https://github.com/google-gemini/gemini-cli',
  },
  opencode: {
    kind: 'opencode',
    label: 'OpenCode',
    command: 'opencode',
    args: ['acp'],
    validatedVersion: '2.4.3',
    license: 'MIT',
    homepage: 'https://github.com/sst/opencode',
  },
  goose: {
    kind: 'goose',
    label: 'Goose',
    command: 'goose',
    args: ['acp'],
    validatedVersion: '1.61.1',
    license: 'Apache-2.0',
    homepage: 'https://github.com/block/goose',
  },
};

export function acpProviderMetadata(kind: LocalAgentDriver): AcpProviderMetadata | undefined {
  return PROVIDERS[kind];
}

export function validatedAcpDrivers(): LocalAgentDriver[] {
  return Object.values(PROVIDERS)
    .filter((entry): entry is AcpProviderMetadata => entry !== undefined)
    .map((entry) => entry.kind);
}

export interface AcpLaunch {
  executablePath: string;
  args: string[];
}

/** Resolve the fixed ACP entry arguments for a validated provider. */
export function resolveAcpLaunch(kind: LocalAgentDriver, executablePath: string): AcpLaunch {
  const metadata = acpProviderMetadata(kind);
  if (!metadata) throw new LocalAgentError('LOCAL_AGENT_UNAVAILABLE');
  return { executablePath, args: [...metadata.args] };
}

/** Host platform is recorded, not used to pick a bundled binary: first release is user-installed only. */
export function acpPlatformSupport(kind: LocalAgentDriver): 'user-installed' | undefined {
  return acpProviderMetadata(kind) ? 'user-installed' : undefined;
}
