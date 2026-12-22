// Resolve the pinned T3 Node.js toolchain from the official nodejs.org release
// channel. MemoFlow takes the exact version from vendor/t3code engines.node, but
// the third-party `node-<platform>-<arch>` npm packages are incomplete: the
// darwin-arm64 package stops at 18.9.0 and has no 26.x releases, so it cannot
// satisfy the pinned engines. Official release archives cover every target and
// ship SHA-256 checksums, giving one canonical source instead of a per-platform
// npm lottery.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const NODE_DIST_BASE_URL = 'https://nodejs.org/dist';

// nodejs.org names Windows releases `win`, not Node's `win32`.
const DIST_PLATFORMS = new Map([
  ['darwin', 'darwin'],
  ['linux', 'linux'],
  ['win32', 'win'],
]);

// Windows ships zip archives; every other target ships gzipped tarballs.
const ARCHIVE_EXTENSIONS = new Map([
  ['darwin', 'tar.gz'],
  ['linux', 'tar.gz'],
  ['win32', 'zip'],
]);

export function resolveNodeDistribution(version, platform, arch) {
  if (!/^\d+\.\d+\.\d+$/u.test(version)) {
    throw new Error(`The Node.js distribution version must be exact: ${version}`);
  }
  const token = DIST_PLATFORMS.get(platform);
  const extension = ARCHIVE_EXTENSIONS.get(platform);
  if (!token || !extension) {
    throw new Error(`Unsupported Node.js distribution platform: ${platform}`);
  }
  const baseUrl = `${NODE_DIST_BASE_URL}/v${version}`;
  const archiveName = `node-v${version}-${token}-${arch}.${extension}`;
  const archiveRoot = archiveName.slice(0, -(extension.length + 1));
  return {
    version,
    platform,
    arch,
    archiveName,
    archiveUrl: `${baseUrl}/${archiveName}`,
    checksumsUrl: `${baseUrl}/SHASUMS256.txt`,
    // Official tarballs nest bin/node; Windows zips keep node.exe at the root.
    binaryPath: platform === 'win32' ? `${archiveRoot}/node.exe` : `${archiveRoot}/bin/node`,
  };
}

export function parseChecksums(contents) {
  const checksums = new Map();
  for (const line of contents.split(/\r?\n/u)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/u.exec(line.trim());
    if (match) checksums.set(match[2], match[1]);
  }
  return checksums;
}

export function expectedChecksum(checksums, archiveName) {
  const checksum = checksums.get(archiveName);
  if (!checksum) throw new Error(`SHASUMS256.txt has no entry for ${archiveName}`);
  return checksum;
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function assertChecksum(actual, expected, archiveName) {
  if (!/^[a-f0-9]{64}$/u.test(actual) || actual !== expected) {
    throw new Error(
      `Checksum mismatch for ${archiveName}: expected ${expected}, received ${actual}`,
    );
  }
  return actual;
}

export async function checksumFile(filePath) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}

export async function downloadFile(url, destination) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download ${url}: ${response.status} ${response.statusText}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
}

export function extractNodeArchive(archive, destination, platform) {
  mkdirSync(destination, { recursive: true });
  // Windows 10+ ships bsdtar, which also reads the official zip releases.
  execFileSync('tar', [platform === 'win32' ? '-xf' : '-xzf', archive, '-C', destination], {
    stdio: 'inherit',
  });
}
