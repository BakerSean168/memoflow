import { createHash } from 'node:crypto';
import { stageOpenCode } from './opencode-release';
import { constants, unlinkSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  lstat,
  readdir,
  mkdir,
  open,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
  mkdtemp,
} from 'node:fs/promises';
import {
  download,
  openCodeChunks,
  release,
  sha,
  verify,
  versionsFor,
  type Product,
  type Version,
} from './vendor-cli-installation';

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
function sameFile(
  left: Awaited<ReturnType<typeof inspect>>,
  right: Awaited<ReturnType<typeof inspect>>,
) {
  return (
    left !== null &&
    right !== null &&
    right.isFile() &&
    right.nlink === 1 &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.ctimeMs === right.ctimeMs &&
    left.size === right.size
  );
}

async function readOwned<T>(
  path: string,
  limit: number,
  consume: (chunk: Buffer<ArrayBuffer>) => void,
  result: () => T,
) {
  const stat = await inspect(path);
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw Error('unsafe file');
  const handle = await open(
    path,
    process.platform === 'win32'
      ? 'r'
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!sameFile(stat, await handle.stat())) throw Error('changed');
    const buffer = Buffer.alloc(Math.min(limit + 1, 64 * 1024));
    let total = 0;
    while (total <= limit) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, limit - total + 1),
        total,
      );
      if (!bytesRead) break;
      total += bytesRead;
      if (total > limit) throw Error('too large');
      consume(buffer.subarray(0, bytesRead));
    }
    if (
      total !== stat.size ||
      !sameFile(stat, await handle.stat()) ||
      !sameFile(stat, await inspect(path))
    )
      throw Error('changed');
    return result();
  } finally {
    await handle.close();
  }
}
function digest(path: string) {
  const hash = createHash('sha256');
  return readOwned(
    path,
    600_000_000,
    (chunk) => {
      hash.update(chunk);
    },
    () => hash.digest('hex'),
  );
}

function readReceipt(path: string) {
  const chunks: string[] = [];
  return readOwned(
    path,
    160,
    (chunk) => {
      chunks.push(chunk.toString('utf8'));
    },
    () => chunks.join(''),
  );
}

export async function managedReleases(
  root: string,
  product: Product = 'codex',
  configuredPath?: string,
) {
  const versions = versionsFor(product);
  const base = join(await realpath(root), 'managed-' + product);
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
          const record = await readReceipt(receipt);
          if (!record?.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(record.slice(prefix.length)))
            throw Error('unowned');
          state =
            record === prefix + (await digest(join(dir, pin.name))) &&
            (pin.product === 'codex' || record === prefix + pin.executableDigest)
              ? 'installed'
              : 'damaged';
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
      ...(state === 'installed' && configuredPath === join(base, version, pin.name)
        ? { configured: true as const }
        : {}),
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
  const base = join(await realpath(root), 'managed-' + pin.product);
  await mkdir(base, { recursive: true, mode: 0o700 });
  await directory(base);
  const lock = join(base, '.maintenance');
  await mkdir(lock);
  try {
    const dir = join(base, version);
    const name = pin.name;
    const path = join(dir, name);
    if (action === 'update') {
      if (version !== '0.177.4') throw Error('not an upgrade');
      const prior = join(base, '0.177.3');
      await directory(prior);
      const hash = await digest(join(prior, name));
      const marker = join(prior, 'receipt');
      if (
        !hash ||
        (await readReceipt(marker)) !== '0.177.3:' + release('0.177.3').digest + ':' + hash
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
      record = (await readReceipt(receipt)) ?? '';
      original = await inspect(path);
      before = await digest(path);
      const expected = record.slice(receiptFor('').length);
      if (
        !record.startsWith(receiptFor('')) ||
        (pin.product === 'opencode' && expected !== pin.executableDigest) ||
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
          if ((await readdir(dir)).length !== 2 || (await readReceipt(receipt)) !== record)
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
    signal.throwIfAborted();
    const stage = await mkdtemp(join(base, '.stage-'));
    const binary = join(stage, name);
    const marker = join(stage, 'receipt');
    let home: string | undefined;
    try {
      let hash: string;
      if (pin.product === 'opencode') {
        await stageOpenCode(openCodeChunks(signal), stage, signal, () => report('verify'));
        hash = pin.executableDigest;
      } else {
        const bytes = await download(version, signal);
        signal.throwIfAborted();
        report('verify');
        home = await mkdtemp(join(base, '.probe-'));
        await writeFile(binary, bytes, { mode: 0o700, flag: 'wx' });
        hash = sha(bytes);
        await verify(binary, version, home, signal);
      }
      if ((await digest(binary)) !== hash) throw Error('changed');
      signal.throwIfAborted();
      if (exists) {
        await guard(path, async (check) => {
          await directory(dir);
          if (
            record !== receiptFor(hash) ||
            (await readReceipt(receipt)) !== record ||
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
      for (const folder of [stage, home]) if (folder) await rmdir(folder).catch(() => undefined);
    }
  } finally {
    await rmdir(lock);
  }
}
