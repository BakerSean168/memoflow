import { open } from 'node:fs/promises';
import {
  AcpCatalogSnapshotSchema,
  LiveAcpRegistrySearchResultSchema,
  type LiveAcpRegistryAgent,
} from '@memoflow/ai-contracts';
import { loadAcpRegistryCatalog } from '../../server/t3-engine/provider-acp-registry/registry-catalog';

const OFFICIAL_ACP_REGISTRY_URL =
  'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';
const REGISTRY_CACHE_TTL_MS = 5 * 60 * 1_000;
const FIRST_CLASS_REGISTRY_IDS = new Set([
  'codex',
  'codex-acp',
  'claude',
  'claude-acp',
  'claude-code',
  'opencode',
  'gemini',
  'goose',
  'antigravity',
  'pi',
  'dsh',
]);

let cachedRegistry: { agents: LiveAcpRegistryAgent[]; fetchedAt: number } | null = null;

function extractDistributionCommand(raw: unknown): { command?: string; args?: string[] } {
  if (!raw || typeof raw !== 'object') return {};
  const dist = raw as Record<string, unknown>;
  if (dist.npx && typeof dist.npx === 'object') {
    const npx = dist.npx as Record<string, unknown>;
    const pkg = typeof npx.package === 'string' ? npx.package : undefined;
    const extraArgs = Array.isArray(npx.args)
      ? npx.args.filter((a): a is string => typeof a === 'string')
      : [];
    if (pkg) return { command: 'npx', args: ['-y', pkg, ...extraArgs].slice(0, 16) };
  }
  if (dist.uvx && typeof dist.uvx === 'object') {
    const uvx = dist.uvx as Record<string, unknown>;
    const pkg = typeof uvx.package === 'string' ? uvx.package : undefined;
    const extraArgs = Array.isArray(uvx.args)
      ? uvx.args.filter((a): a is string => typeof a === 'string')
      : [];
    if (pkg) return { command: 'uvx', args: [pkg, ...extraArgs].slice(0, 16) };
  }
  return {};
}

export async function searchLiveAcpRegistry(query = '') {
  const now = Date.now();
  if (!cachedRegistry || now - cachedRegistry.fetchedAt > REGISTRY_CACHE_TTL_MS) {
    const response = await fetch(OFFICIAL_ACP_REGISTRY_URL, {
      signal: AbortSignal.timeout(10_000),
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`ACP Registry responded with ${response.status}`);
    }
    const payload = (await response.json()) as { agents?: unknown[] };
    const rawAgents = Array.isArray(payload?.agents) ? payload.agents : [];
    const parsedAgents: LiveAcpRegistryAgent[] = [];
    for (const item of rawAgents) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      if (!id || !name || FIRST_CLASS_REGISTRY_IDS.has(id.toLowerCase())) continue;
      const { command, args } = extractDistributionCommand(rec.distribution);
      parsedAgents.push({
        id: id.slice(0, 128),
        name: name.slice(0, 160),
        description:
          typeof rec.description === 'string' ? rec.description.trim().slice(0, 1024) : '',
        version: typeof rec.version === 'string' ? rec.version.trim().slice(0, 128) : '',
        ...(typeof rec.repository === 'string' && rec.repository.trim()
          ? { repository: rec.repository.trim().slice(0, 512) }
          : {}),
        ...(typeof rec.icon === 'string' && rec.icon.trim()
          ? { icon: rec.icon.trim().slice(0, 512) }
          : {}),
        ...(command ? { command } : {}),
        ...(args?.length ? { args } : {}),
      });
    }
    cachedRegistry = { agents: parsedAgents, fetchedAt: now };
  }

  const term = query.trim().toLowerCase();
  const filtered = term
    ? cachedRegistry.agents.filter(
        (agent) =>
          agent.id.toLowerCase().includes(term) ||
          agent.name.toLowerCase().includes(term) ||
          agent.description.toLowerCase().includes(term),
      )
    : cachedRegistry.agents;

  return LiveAcpRegistrySearchResultSchema.parse({
    agents: filtered.slice(0, 200),
    fetchedAt: cachedRegistry.fetchedAt,
  });
}

// Identify the running Linux executable's interpreter, without inspecting the
// environment, running a shell, or guessing glibc when detection is blocked.
async function linuxLibc() {
  if (process.platform !== 'linux') return;
  try {
    const file = await open('/proc/self/exe', 'r');
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(4096), 0, 4096, 0);
      const header = buffer.toString('latin1', 0, bytesRead);
      if (header.includes('/ld-musl-')) return 'musl' as const;
      if (header.includes('/ld-linux-')) return 'glibc' as const;
    } finally {
      await file.close();
    }
  } catch {
    /* Unknown targets are not selectable. */
  }
  return undefined;
}

export async function readDesktopAcpCatalog() {
  const catalog = await loadAcpRegistryCatalog({
    platform: process.platform,
    arch: process.arch,
    libc: await linuxLibc(),
  });
  return AcpCatalogSnapshotSchema.parse({
    revision: catalog.revision,
    target: catalog.target ?? null,
    entries: catalog.search('').map(({ selection, ...item }) => ({
      ...item,
      manualSetup: selection !== null && catalog.select(selection)?.driver === item.driver,
    })),
  });
}
