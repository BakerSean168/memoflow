import { z } from 'zod';

const entrySchema = z
  .object({
    driver: z.enum(['gemini', 'opencode', 'goose']),
    label: z.string().min(1).max(64),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    managedInstall: z.literal(false),
  })
  .strict();
export const AcpCatalogSnapshotSchema = z
  .object({
    revision: z.string().regex(/^[a-f0-9]{40}$/),
    target: z.string().max(64).nullable(),
    entries: z
      .array(
        z.union([
          entrySchema.extend({
            status: z.enum(['package-only', 'digest-declared']),
            manualSetup: z.literal(true),
          }),
          entrySchema.extend({
            status: z.enum(['unsupported', 'unavailable', 'unverified']),
            manualSetup: z.literal(false),
          }),
        ]),
      )
      .max(3),
  })
  .strict();
export type AcpCatalogSnapshot = z.infer<typeof AcpCatalogSnapshotSchema>;

type Entry = { driver: string; label: string };
// Shared by the host and renderer. Search terms never leave the device.
function rank(entry: Entry, query: string) {
  const names = [entry.driver, entry.label.toLowerCase()];
  if (names.includes(query)) return 0;
  if (names.some((name) => name.startsWith(query))) return 1;
  const tokens = names.join(' ').split(/\s+/);
  const terms = query.split(/\s+/);
  if (terms.every((term) => tokens.some((token) => token.startsWith(term)))) return 2;
  return terms.every((term) => tokens.some((token) => token.includes(term))) ? 3 : -1;
}

export function searchAcpRegistry<T extends Entry>(entries: readonly T[], query: string): T[] {
  const term = query.trim().toLowerCase();
  return entries
    .map((entry) => ({ entry, score: rank(entry, term) }))
    .filter((item) => item.score >= 0)
    .sort((a, b) => a.score - b.score)
    .map(({ entry }) => ({ ...entry }));
}

export const LiveAcpRegistryAgentSchema = z
  .object({
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(160),
    description: z.string().max(1024).default(''),
    version: z.string().max(128).default(''),
    repository: z.string().max(512).optional(),
    icon: z.string().max(512).optional(),
    command: z.string().max(512).optional(),
    args: z.array(z.string().max(256)).max(16).optional(),
  })
  .strict();
export type LiveAcpRegistryAgent = z.infer<typeof LiveAcpRegistryAgentSchema>;

export const LiveAcpRegistrySearchResultSchema = z
  .object({
    agents: z.array(LiveAcpRegistryAgentSchema).max(200),
    fetchedAt: z.number().int().nonnegative(),
  })
  .strict();
export type LiveAcpRegistrySearchResult = z.infer<typeof LiveAcpRegistrySearchResultSchema>;
