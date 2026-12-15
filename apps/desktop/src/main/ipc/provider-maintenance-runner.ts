import { unlinkSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  lstat,
  readdir,
  mkdir,
  readFile,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
  mkdtemp,
} from 'node:fs/promises';
import { download, release, sha, verify, versions, type Version } from './vendor-cli-installation';

async function inspect(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
async function directory(path: string) {
  const stat = await inspect(path);
  if (!stat?.isDirectory() || stat.isSymbolicLink() || (await realpath(path)) !== path)
    throw Error('unsafe directory');
}
async function digest(path: string) {
  const stat = await inspect(path);
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 600_000_000) throw Error('unsafe file');
  return sha(await readFile(path));
}
const executableName = process.platform === 'win32' ? 'codex.exe' : 'codex';

export async function managedReleases(root: string) {
  const base = join(await realpath(root), 'managed-codex');
  const releases = [];
  for (const version of versions) {
    const pin = release(version);
    let state: 'missing' | 'installed' | 'damaged' | 'blocked' = 'missing';
    try {
      if (await inspect(base)) {
        await directory(base);
        const dir = join(base, version);
        if (await inspect(dir)) {
          await directory(dir);
          const receipt = join(dir, 'receipt');
          const prefix = version + ':' + pin.digest + ':';
          if (!(await digest(receipt))) throw Error('receipt missing');
          const record = await readFile(receipt, 'utf8');
          if (!record.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(record.slice(prefix.length)))
            throw Error('unowned');
          state =
            record === prefix + (await digest(join(dir, executableName))) ? 'installed' : 'damaged';
        }
      }
    } catch {
      state = 'blocked';
    }
    releases.push({
      version,
      state,
      source: basename(pin.url),
      recommended: version === versions[0],
    });
  }
  return releases;
}
export type Action = 'install' | 'update' | 'repair' | 'remove' | 'select';
export type Guard = (path: string, commit: (check: () => void) => Promise<void>) => Promise<void>;
export async function maintain(
  root: string,
  version: Version,
  action: Action,
  signal: AbortSignal,
  guard: Guard,
  report: (stage: string) => void,
) {
  const pin = release(version);
  const base = join(await realpath(root), 'managed-codex');
  await mkdir(base, { recursive: true, mode: 0o700 });
  await directory(base);
  const lock = join(base, '.maintenance');
  await mkdir(lock);
  try {
    const dir = join(base, version);
    const name = executableName;
    const path = join(dir, name);
    if (action === 'update') {
      if (version !== '0.177.4') throw Error('not an upgrade');
      const prior = join(base, '0.177.3');
      await directory(prior);
      const hash = await digest(join(prior, name));
      const marker = join(prior, 'receipt');
      if (
        !hash ||
        !(await digest(marker)) ||
        (await readFile(marker, 'utf8')) !== '0.177.3:' + release('0.177.3').digest + ':' + hash
      )
        throw Error('missing managed predecessor');
    }
    const receipt = join(dir, 'receipt');
    const exists = await inspect(dir);
    const receiptFor = (hash: string) => version + ':' + pin.digest + ':' + hash;
    let before: string | null = null;
    let record = '';
    let original: Awaited<ReturnType<typeof inspect>> = null;
    if (exists) {
      await directory(dir);
      if (!(await digest(receipt))) throw Error('missing receipt');
      original = await inspect(path);
      before = await digest(path);
      record = await readFile(receipt, 'utf8');
      const expected = record.slice(receiptFor('').length);
      if (
        !record.startsWith(receiptFor('')) ||
        expected.length !== 64 ||
        !/^[a-f0-9]+$/.test(expected) ||
        (action !== 'repair' && before !== expected)
      )
        throw Error('unowned');
      if (action === 'select' && before) {
        signal.throwIfAborted();
        return path;
      }
      if (action === 'remove' && before) {
        await guard(path, async (check) => {
          signal.throwIfAborted();
          await directory(dir);
          if (
            (await readdir(dir)).length !== 2 ||
            !(await digest(receipt)) ||
            (await readFile(receipt, 'utf8')) !== record
          )
            throw Error('changed');
          if ((await digest(path)) !== before) throw Error('changed');
          check();
          unlinkSync(path);
          await unlink(receipt);
          await rmdir(dir);
        });
        return null;
      }
      if (action !== 'repair') throw Error('already installed or missing executable');
    } else if (action !== 'install' && action !== 'update') throw Error('not installed');
    report('download');
    const bytes = await download(version, signal);
    signal.throwIfAborted();
    report('verify');
    const stage = await mkdtemp(join(base, '.stage-'));
    const binary = join(stage, name);
    const marker = join(stage, 'receipt');
    const home = await mkdtemp(join(base, '.probe-'));
    try {
      await writeFile(binary, bytes, { mode: 0o700, flag: 'wx' });
      const hash = sha(bytes);
      await verify(binary, version, home, signal);
      if ((await digest(binary)) !== hash) throw Error('changed');
      signal.throwIfAborted();
      if (exists) {
        await guard(path, async (check) => {
          await directory(dir);
          if (
            record !== receiptFor(hash) ||
            !(await digest(receipt)) ||
            (await readFile(receipt, 'utf8')) !== record ||
            (await digest(path)) !== before
          )
            throw Error('changed');
          const now = await inspect(path);
          if (
            now?.dev !== original?.dev ||
            now?.ino !== original?.ino ||
            now?.ctimeMs !== original?.ctimeMs ||
            (now && (!now.isFile() || now.nlink !== 1))
          )
            throw Error('changed');
          signal.throwIfAborted();
          check();
          renameSync(binary, path);
        });
      } else {
        await writeFile(marker, receiptFor(hash), { flag: 'wx', mode: 0o600 });
        signal.throwIfAborted();
        await rename(stage, dir);
      }
      return path;
    } finally {
      for (const file of [binary, marker]) await unlink(file).catch(() => undefined);
      for (const folder of [stage, home]) await rmdir(folder).catch(() => undefined);
    }
  } finally {
    await rmdir(lock);
  }
}
