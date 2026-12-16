import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

/**
 * Shared install/contract fixtures for plugin contribution tests. Kept outside
 * `src` so the published plugin-contracts build never includes test helpers.
 */

/** Existing UI plugin contract: UI entry, page and legacy card declaration. */
export const uiPluginManifest = {
  manifestVersion: 1,
  id: 'demo.body',
  name: 'Demo Body',
  version: '1.0.0',
  publisher: { id: 'demo' },
  engines: { memoflowPluginApi: '>=1.0.0 <2.0.0' },
  platforms: ['desktop'],
  activation: 'manual',
  artifacts: ['ui/index.html', 'context/schema.json'],
  ui: { entry: 'ui/index.html', bridge: 1 },
  capabilities: {
    imports: ['memoflow.goal.read:selected'],
    exports: ['plugin.demo.body.summary'],
  },
  context: {
    datasets: [
      {
        id: 'demo.body',
        schemaVersion: 1,
        objectTypes: ['metric'],
        layers: ['daily'],
        retention: {},
        sensitivity: 'private',
        writePolicy: 'user_confirmed',
      },
    ],
  },
  contributes: {
    pages: [{ id: 'body', title: 'Body', path: '/plugins/demo.body/body', view: 'main' }],
    cards: [{ id: 'body-summary', kind: 'summary', tool: 'demo_body_summary' }],
  },
};

/**
 * Pure data plugin: no UI entry, versioned context-source and memory
 * declarations mapped to declared exports, and no inline shell/secrets/URLs.
 */
export const dataPluginManifest = {
  manifestVersion: 1,
  id: 'demo.data',
  name: 'Demo Data',
  version: '1.0.0',
  publisher: { id: 'demo' },
  engines: { memoflowPluginApi: '>=1.2.0 <2.0.0' },
  platforms: ['desktop'],
  activation: 'manual',
  artifacts: ['context/schema.json'],
  capabilities: {
    imports: [],
    exports: [
      'plugin.demo.data.notes.search',
      'plugin.demo.data.notes.get',
      'plugin.demo.data.memory.search',
      'plugin.demo.data.memory.get',
      'plugin.demo.data.memory.remember',
    ],
  },
  context: {
    datasets: [
      {
        id: 'demo.data.notes',
        schemaVersion: 1,
        objectTypes: ['note'],
        layers: ['daily'],
        retention: {},
        sensitivity: 'private',
        writePolicy: 'user_confirmed',
      },
    ],
  },
  contributes: {
    contextSources: [
      {
        id: 'demo.data.notes',
        contractVersion: 1,
        displayName: 'Demo notes',
        description: 'Read-only notes contributed by the demo data plugin',
        visibility: 'host',
        operations: {
          search: {
            export: 'plugin.demo.data.notes.search',
            inputSchema: { type: 'object' },
            outputSchema: { type: 'array' },
          },
          get: {
            export: 'plugin.demo.data.notes.get',
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' },
          },
        },
      },
    ],
    memory: [
      {
        id: 'demo.data.memory',
        contractVersion: 1,
        displayName: 'Demo memory',
        visibility: 'host',
        operations: {
          search: { export: 'plugin.demo.data.memory.search' },
          get: { export: 'plugin.demo.data.memory.get' },
          remember: { export: 'plugin.demo.data.memory.remember' },
        },
      },
    ],
  },
};

const clone = <T>(value: T): T => structuredClone(value);

const dataWith = (mutate: (manifest: typeof dataPluginManifest) => void) => {
  const manifest = clone(dataPluginManifest);
  mutate(manifest);
  return manifest;
};

/** Rejection samples shared by contract and installer tests. */
export const rejectedPluginManifests: Readonly<Record<string, object>> = {
  duplicateContributionId: dataWith((manifest) => {
    manifest.contributes.memory[0].id = manifest.contributes.contextSources[0].id;
  }),
  foreignContributionId: dataWith((manifest) => {
    manifest.contributes.contextSources[0].id = 'other.plugin.notes';
  }),
  foreignExport: dataWith((manifest) => {
    manifest.contributes.contextSources[0].operations.search.export = 'plugin.other.plugin.search';
  }),
  undeclaredExport: dataWith((manifest) => {
    manifest.contributes.memory[0].operations.remember.export = 'plugin.demo.data.memory.missing';
  }),
  incompatibleContractVersion: dataWith((manifest) => {
    manifest.contributes.memory[0].contractVersion = 2;
  }),
  readWriteMappingConflict: dataWith((manifest) => {
    manifest.contributes.memory[0].operations.remember.export =
      manifest.contributes.memory[0].operations.search.export;
  }),
  crossContributionMappingConflict: dataWith((manifest) => {
    manifest.contributes.memory[0].operations.search.export =
      manifest.contributes.contextSources[0].operations.search.export;
  }),
  missingReadOperation: dataWith((manifest) => {
    delete (manifest.contributes.memory[0].operations as { search?: unknown }).search;
    delete (manifest.contributes.memory[0].operations as { get?: unknown }).get;
  }),
  pagesWithoutUi: {
    ...clone(dataPluginManifest),
    contributes: {
      ...clone(dataPluginManifest.contributes),
      pages: [{ id: 'body', title: 'Body', path: '/plugins/demo.data/body' }],
    },
  },
  inlineShellOrSecret: {
    ...clone(dataPluginManifest),
    contributes: {
      ...clone(dataPluginManifest.contributes),
      memory: [
        {
          ...clone(dataPluginManifest.contributes.memory[0]),
          operations: {
            ...clone(dataPluginManifest.contributes.memory[0].operations),
            remember: {
              ...clone(dataPluginManifest.contributes.memory[0].operations.remember),
              command: 'sh -c cat',
              apiKey: 'plaintext',
              url: 'https://example.invalid',
            },
          },
        },
      ],
    },
  },
  autoGrantedMemory: {
    ...clone(dataPluginManifest),
    autoGrant: true,
  },
};

function tarEntry(name: string, content: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.fill(32, 148, 156);
  header.write('0', 156);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  return Buffer.concat([header, content, padding]);
}

/** Builds a real checksummed tar.gz package from a manifest and extra files. */
export function pluginPackageArchive(
  manifest: object,
  extraFiles: Readonly<Record<string, string | Buffer>> = {},
  options: { includeUiFile?: boolean } = {},
): Buffer {
  const includeUiFile = options.includeUiFile ?? true;
  const uiEntry = (manifest as { ui?: { entry?: string } }).ui?.entry;
  const entries: Record<string, string | Buffer> = {
    'context/schema.json': '{}',
    ...(includeUiFile && uiEntry ? { [uiEntry]: '<!doctype html><html></html>' } : {}),
    ...extraFiles,
    'manifest.json': JSON.stringify(manifest),
  };
  const checksums: Record<string, { sha256: string; size: number }> = {};
  const blocks: Buffer[] = [];
  for (const [name, value] of Object.entries(entries)) {
    const content = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    checksums[name] = {
      sha256: createHash('sha256').update(content).digest('hex'),
      size: content.length,
    };
    blocks.push(tarEntry(name, content));
  }
  blocks.push(tarEntry('checksums.json', Buffer.from(JSON.stringify(checksums))));
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
