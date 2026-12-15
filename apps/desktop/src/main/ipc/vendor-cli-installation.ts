import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { zstdDecompress } from 'node:zlib';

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
export type Version = keyof typeof pins;
export const versions = Object.keys(pins) as Version[];
export const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export function release(version: Version) {
  const platform = process.platform;
  if (
    process.arch !== 'x64' ||
    (platform !== 'linux' && platform !== 'win32') ||
    !versions.includes(version)
  )
    throw Error('unsupported');
  const target = platform === 'linux' ? 'unknown-linux-musl' : 'pc-windows-msvc.exe';
  return {
    digest: pins[version][platform],
    url:
      'https://github.com/openai/codex/releases/download/rust-v' +
      version +
      '/codex-x86_64-' +
      target +
      '.zst',
  };
}
export async function download(version: Version, signal: AbortSignal) {
  const { url, digest } = release(version);
  const options = {
    signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
    redirect: 'manual' as const,
  };
  let response = await fetch(url, options);
  if (response.status === 302) {
    const next = new URL(response.headers.get('location') ?? '');
    if (next.origin !== 'https://release-assets.githubusercontent.com') throw Error('redirect');
    response = await fetch(next, options);
  }
  const size = Number(response.headers.get('content-length'));
  if (
    response.status !== 200 ||
    !response.body ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > 200_000_000
  )
    throw Error('download');
  const reader = response.body.getReader();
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
  if (offset !== size || sha(compressed) !== digest) throw Error('integrity');
  return promisify(zstdDecompress)(compressed, { maxOutputLength: 600_000_000 });
}
export async function verify(path: string, version: Version, home: string, signal: AbortSignal) {
  const { stdout } = await promisify(execFile)(path, ['--version'], {
    cwd: home,
    env: { CODEX_HOME: home, HOME: home, USERPROFILE: home, SystemRoot: process.env.SystemRoot },
    timeout: 10000,
    windowsHide: true,
    signal,
  });
  if (stdout.trim() !== 'codex-cli ' + version) throw Error('version');
}
