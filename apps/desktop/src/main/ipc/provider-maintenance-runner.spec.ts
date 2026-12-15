import { mkdtemp, rm, readFile, writeFile, unlink, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { maintain, type Action, type Guard } from './provider-maintenance-runner';
import { verify, download, type Version } from './vendor-cli-installation';
vi.mock('./vendor-cli-installation', async (original) => ({
  ...(await original<typeof import('./vendor-cli-installation')>()),
  verify: vi.fn(),
  download: vi.fn(async () => Buffer.from('fixture')),
}));
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'managed-cli-'));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});
function run(
  action: Action,
  version: Version = '0.177.4',
  guard: Guard = async (_, commit) => commit(),
  signal = new AbortController().signal,
) {
  return maintain(root, version, action, signal, guard, () => undefined);
}
it('keeps prior version and refuses referenced removal, restores missing file', async () => {
  const old = await run('install', '0.177.3');
  const path = await run('update');
  expect(await run('select', '0.177.3')).toBe(old);
  await expect(
    run('remove', '0.177.4', async () => {
      throw Error('referenced');
    }),
  ).rejects.toThrow('referenced');
  await unlink(path!);
  expect(await run('repair')).toBe(path);
  expect(await run('remove')).toBeNull();
  expect(await run('select', '0.177.3')).toBe(old);
});
it('does not publish a failed version probe or interrupted download', async () => {
  vi.mocked(verify).mockRejectedValueOnce(Error('version'));
  await expect(run('install')).rejects.toThrow('version');
  const abort = new AbortController();
  vi.mocked(download).mockImplementationOnce(async () => {
    abort.abort();
    return Buffer.from('fixture');
  });
  await expect(run('install', '0.177.4', undefined, abort.signal)).rejects.toThrow();
  await expect(run('select')).rejects.toThrow();
});
it('rejects changed binaries, competing writers and linked files', async () => {
  const path = await run('install');
  await run('remove', '0.177.4', async () => {
    await expect(run('install', '0.177.3')).rejects.toThrow(/EEXIST/);
  });
  await writeFile(path!, 'foreign');
  await expect(run('remove')).rejects.toThrow('unowned');
  await expect(run('repair')).rejects.toThrow('unowned');
  const external = join(root, 'external');
  await writeFile(external, 'fixture');
  await unlink(path!);
  await symlink(external, path!);
  await expect(run('remove')).rejects.toThrow('unsafe');
  expect(await readFile(external, 'utf8')).toBe('fixture');
});
it('rejects non-pinned data and arbitrary redirects before decompression', async () => {
  const source = await vi.importActual<typeof import('./vendor-cli-installation')>(
    './vendor-cli-installation',
  );
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response('bad', { headers: { 'content-length': '3' } }))
    .mockResolvedValueOnce(Response.redirect('https://example.org'));
  vi.stubGlobal('fetch', fetcher);
  await expect(source.download('0.177.4', new AbortController().signal)).rejects.toThrow(
    'integrity',
  );
  await expect(source.download('0.177.4', new AbortController().signal)).rejects.toThrow(
    'redirect',
  );
  expect(fetcher).toHaveBeenCalledTimes(2);
});
