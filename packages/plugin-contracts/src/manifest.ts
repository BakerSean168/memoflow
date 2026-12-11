import { z } from 'zod';
import { PluginManifestCardSchema, isHostCard } from './cards';

/** 1.1 adds owner-UI-only capability isolation and live theme events. */
export const PLUGIN_API_VERSION = '1.1.0';

export const PluginIdSchema = z.string().regex(/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/);
const relativePath = z
  .string()
  .min(1)
  .refine(
    (path) =>
      !path.startsWith('/') &&
      !path.includes('\\') &&
      path.split('/').every((part) => part !== '..' && part !== '.' && part.length > 0),
    'Expected a safe package-relative path',
  );
const version = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);

/** Platform keys a sidecar binary table may use; mirrors the desktop storage roots. */
export const PLUGIN_PLATFORMS = ['linux', 'darwin', 'win32'] as const;
export type PluginPlatform = (typeof PLUGIN_PLATFORMS)[number];

/** `relativePath` plus drive-letter rejection, so a Windows absolute path cannot slip through. */
const sidecarBinaryPath = relativePath.refine(
  (path) => !/^[A-Za-z]:/.test(path),
  'Expected a safe package-relative path',
);

/**
 * A sidecar is a package-local domain kernel the host starts and speaks MCP
 * stdio to. Paths stay package-relative and are resolved under the installed
 * code directory; an absolute path or traversal was already rejected above.
 */
export const PluginSidecarSchema = z
  .object({
    protocol: z.literal('mcp-stdio'),
    binaries: z
      .partialRecord(z.enum(PLUGIN_PLATFORMS), sidecarBinaryPath)
      .refine((binaries) => Object.keys(binaries).length > 0, {
        message: 'Expected at least one platform binary',
      }),
    handshakeTimeoutMs: z.number().int().positive().default(10_000),
    /** Per tool call budget; bounded exactly like the host tool registry (1..120s). */
    callTimeoutMs: z.number().int().min(1).max(120_000).default(30_000),
  })
  .strict();
export type PluginSidecar = z.infer<typeof PluginSidecarSchema>;

/** Versioned package metadata. Imports describe intent, never host authorization. */
export const PluginManifestSchema = z
  .object({
    manifestVersion: z.literal(1),
    id: PluginIdSchema,
    /** Human label; the host never derives identity or routing from it. */
    name: z.string().min(1).optional(),
    version,
    publisher: z.object({ id: z.string().min(1), publicKey: z.string().optional() }).strict(),
    engines: z.object({ memoflowPluginApi: z.string().min(1) }).strict(),
    platforms: z.tuple([z.literal('desktop')]),
    /**
     * `manual|startup` is the host activation policy; a package may instead
     * publish the plan's explicit trigger list. Neither form widens host
     * authorization, which stays with `capabilities` and the grant set.
     */
    activation: z
      .union([z.enum(['manual', 'startup']), z.array(z.string().min(1))])
      .default('manual'),
    artifacts: z.array(relativePath).min(1),
    /** `1` and the package's `memoflow/1` token both mean bridge protocol 1. */
    ui: z
      .object({
        entry: relativePath,
        bridge: z.union([z.literal(1), z.literal('memoflow/1')]),
      })
      .strict(),
    capabilities: z
      .object({ imports: z.array(z.string().min(1)), exports: z.array(z.string().min(1)) })
      .strict(),
    context: z
      .object({
        datasets: z.array(
          z
            .object({
              id: z.string().min(1),
              schemaVersion: z.number().int().positive(),
              objectTypes: z.array(z.string().min(1)).min(1),
              layers: z.array(z.enum(['daily', 'digest'])).min(1),
              retention: z.record(z.string(), z.unknown()),
              sensitivity: z.string().min(1),
              writePolicy: z.literal('user_confirmed'),
            })
            .strict(),
        ),
      })
      .strict(),
    contributes: z
      .object({
        pages: z.array(z.record(z.string(), z.unknown())).default([]),
        cards: z.array(PluginManifestCardSchema).default([]),
      })
      .strict(),
    settingsSchema: z.record(z.string(), z.unknown()).default({}),
    /** A bare URL list, or the plan's two named origin lists. */
    network: z
      .union([
        z.array(z.string().url()),
        z
          .object({
            connectOrigins: z.array(z.string().url()),
            resourceOrigins: z.array(z.string().url()),
          })
          .strict(),
      ])
      .default([]),
    /** Absent for UI-only plugins, which keep exposing no local tools. */
    sidecar: PluginSidecarSchema.optional(),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    if (!manifest.id.startsWith(manifest.publisher.id + '.'))
      ctx.addIssue({
        code: 'custom',
        path: ['publisher'],
        message: 'Publisher must own the plugin namespace',
      });
    const ids = manifest.context.datasets.map((dataset) => dataset.id);
    if (new Set(ids).size !== ids.length)
      ctx.addIssue({ code: 'custom', path: ['context'], message: 'Duplicate dataset' });
    const cardIds = manifest.contributes.cards.map((card) => card.id);
    if (new Set(cardIds).size !== cardIds.length)
      ctx.addIssue({ code: 'custom', path: ['contributes', 'cards'], message: 'Duplicate card' });
    // A card may only read through an export it declared; the host never calls
    // an undeclared capability on the plugin's behalf.
    manifest.contributes.cards.forEach((card, index) => {
      if (!isHostCard(card) || card.kind === 'link') return;
      if (!manifest.capabilities.exports.includes(card.source.capability))
        ctx.addIssue({
          code: 'custom',
          path: ['contributes', 'cards', index, 'source'],
          message: 'Card source must be a declared export',
        });
    });
  });
export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export const PluginChecksumsSchema = z.record(
  relativePath,
  z
    .object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), size: z.number().int().nonnegative() })
    .strict(),
);
export type PluginChecksums = z.infer<typeof PluginChecksumsSchema>;
