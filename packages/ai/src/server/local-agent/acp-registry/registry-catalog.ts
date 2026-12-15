import { z } from 'zod';
import { acpProviderMetadata } from './registry-support';
import {
  readRegistryManifest,
  registryIds,
  registryRevision,
  type RegistryId,
} from './registry-source';

// Adapted from T3 Code b17391f, AcpRegistrySupport (target and search rank).
// The host supplies its own environment, never a renderer-selected remote host.
interface RegistryHost {
  platform: NodeJS.Platform;
  arch: string;
  libc?: 'glibc' | 'musl';
}

function platformTarget({ platform, arch, libc }: RegistryHost) {
  const cpu = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? 'aarch64' : undefined;
  if (!cpu) return;
  if (platform === 'linux' && (libc === 'glibc' || libc === 'musl'))
    return `linux-${cpu}${libc === 'musl' ? '-musl' : ''}`;
  if (platform === 'darwin' || platform === 'win32')
    return `${platform === 'win32' ? 'windows' : platform}-${cpu}`;
  return undefined;
}

// Strip all remote launch, link and environment metadata at the boundary.
const manifest = z.object({
  id: z.string(),
  version: z.string(),
  distribution: z.object({
    npx: z.object({ package: z.string() }).optional(),
    binary: z.record(z.string(), z.object({ sha256: z.string().optional() })).optional(),
  }),
});

type Status = 'unavailable' | 'unverified' | 'unsupported' | 'package-only' | 'digest-declared';
interface Entry {
  driver: RegistryId;
  label: string;
  version: string;
  status: Status;
  managedInstall: false;
  selection: string | null;
}

async function inspect(
  driver: RegistryId,
  target: string | undefined,
  version: string,
): Promise<Status> {
  if (!target) return 'unsupported';
  try {
    const source = await readRegistryManifest(driver);
    if (source.status !== 'verified') return source.status;
    const { id, version: published, distribution } = manifest.parse(source.data);
    if (id !== driver || published !== version) return 'unverified';
    if (driver === 'gemini')
      return distribution.npx?.package === `@google/gemini-cli@${version}`
        ? 'package-only'
        : 'unverified';
    const binary = distribution.binary?.[target];
    if (!binary) return 'unsupported';
    return /^[a-f0-9]{64}$/.test(binary.sha256 ?? '') ? 'digest-declared' : 'unverified';
  } catch {
    return 'unavailable';
  }
}

function rank(entry: Entry, query: string) {
  const names = [entry.driver, entry.label.toLowerCase()];
  if (names.includes(query)) return 0;
  if (names.some((name) => name.startsWith(query))) return 1;
  const tokens = names.join(' ').split(/\s+/);
  const terms = query.split(/\s+/);
  if (terms.every((term) => tokens.some((token) => token.startsWith(term)))) return 2;
  return terms.every((term) => tokens.some((token) => token.includes(term))) ? 3 : -1;
}

/** Refresh explicitly. Selection is a disabled local setup draft, never an install or grant. */
export async function loadAcpRegistryCatalog(host: RegistryHost) {
  const target = platformTarget(host);
  const entries: Entry[] = [];
  for (const driver of registryIds) {
    const metadata = acpProviderMetadata(driver);
    if (!metadata) continue;
    const { label, validatedVersion: version } = metadata;
    const status = await inspect(driver, target, version);
    const selection =
      status === 'package-only' || status === 'digest-declared'
        ? [registryRevision, target, driver, version].join(':')
        : null;
    entries.push({ driver, label, version, status, managedInstall: false, selection });
  }
  return {
    revision: registryRevision,
    target,
    search(query: string) {
      const term = query.trim().toLowerCase();
      return entries
        .map((entry) => ({ entry, score: rank(entry, term) }))
        .filter((item) => item.score >= 0)
        .sort((a, b) => a.score - b.score)
        .map(({ entry }) => ({ ...entry }));
    },
    select(selection: string) {
      const entry = entries.find((item) => item.selection !== null && item.selection === selection);
      if (!entry) return;
      return {
        driver: entry.driver,
        version: entry.version,
        setup: 'user-installed',
        enabled: false,
      } as const;
    },
  };
}
