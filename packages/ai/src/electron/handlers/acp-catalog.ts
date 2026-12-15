import { open } from 'node:fs/promises';
import { AcpCatalogSnapshotSchema } from '@memoflow/ai-contracts';
import { loadAcpRegistryCatalog } from '../../server/local-agent/acp-registry/registry-catalog';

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
