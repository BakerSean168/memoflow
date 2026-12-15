import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { zstdDecompress } from 'node:zlib';
import { openCodePin } from './opencode-release';

// Reviewed asset digests from api.github.com/repos/openai/codex/releases/tags/rust-v{version}.
// Only single raw binaries: never expand archive entries or execute package scripts.
const pins = {
  '0.177.4': {
    win32: '858d8e197b9b922a284975fe51e5f410239bf795b73f0997ba7dd1ede4664249',
    linux: '1f70e9620f311f9c40ff2463ae3f5b44227459464104af5af047ed1bc68af121',
  },
  '0.177.3': {
    win32: 'fe7568d1071e2c1d2c07b076450f766b458e12b9152781edfa6dbdc0b52234e6',
    linux: '9d8b17587d984770c3f4f48e59b2238fede63b1475c59d9985c4c157e1f7b847',
  },
};
export type Product = 'codex' | 'opencode';
export type Version = keyof typeof pins | typeof openCodePin.version;
export const versionsFor = (product: Product): Version[] =>
  product === 'opencode' ? [openCodePin.version] : (Object.keys(pins) as Version[]);
export const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export function supportsManagedProvider(
  product: Product,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  return arch === 'x64' && (platform === 'win32' || (platform === 'linux' && product === 'codex'));
}
export function release(version: Version) {
  const platform = process.platform;
  if (version === openCodePin.version) {
    if (!supportsManagedProvider('opencode', platform)) throw Error('unsupported');
    return openCodePin;
  }
  if (
    !supportsManagedProvider('codex', platform) ||
    (platform !== 'linux' && platform !== 'win32') ||
    !versionsFor('codex').includes(version)
  )
    throw Error('unsupported');
  const target = platform === 'linux' ? 'unknown-linux-musl' : 'pc-windows-msvc.exe';
  return {
    product: 'codex' as const,
    name: platform === 'win32' ? 'codex.exe' : 'codex',
    digest: pins[version][platform],
    url:
      'https://github.com/openai/codex/releases/download/rust-v' +
      version +
      '/codex-x86_64-' +
      target +
      '.zst',
  };
}
async function fetchRelease(version: Version, signal: AbortSignal) {
  const pin = release(version);
  const { url } = pin;
  const options = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
    redirect: 'manual' as const,
    credentials: 'omit' as const,
    referrerPolicy: 'no-referrer' as const,
  };
  let response = await fetch(url, options);
  if (response.status === 302) {
    const next = new URL(response.headers.get('location') ?? '');
    if (
      next.origin !== 'https://release-assets.githubusercontent.com' ||
      next.username ||
      next.password
    )
      throw Error('redirect');
    response = await fetch(next, options);
  }
  const size = Number(response.headers.get('content-length'));
  if (
    response.status !== 200 ||
    !response.body ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    (pin.product === 'opencode' && size !== pin.size) ||
    size > 200_000_000
  ) {
    await response.body?.cancel();
    throw Error('download');
  }
  return { reader: response.body.getReader(), size, digest: pin.digest };
}

export async function* openCodeChunks(signal: AbortSignal) {
  const { reader } = await fetchRelease(openCodePin.version, signal);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel();
  }
}
export async function download(version: Version, signal: AbortSignal) {
  if (version === openCodePin.version) throw Error('stream required');
  const { reader, size, digest } = await fetchRelease(version, signal);
  const compressed = Buffer.alloc(size);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      compressed.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
  if (offset !== size) throw Error('integrity');
  if (sha(compressed) !== digest) throw Error('integrity');
  return promisify(zstdDecompress)(compressed, { maxOutputLength: 600_000_000 });
}
export async function verify(path: string, version: Version, home: string, signal: AbortSignal) {
  if (version === openCodePin.version) throw Error('no execution');
  const { stdout } = await promisify(execFile)(path, ['--version'], {
    cwd: home,
    env: { CODEX_HOME: home, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot },
    timeout: 10000,
    windowsHide: true,
    signal,
  });
  if (stdout.trim() !== 'codex-cli ' + version) throw Error('version');
}
