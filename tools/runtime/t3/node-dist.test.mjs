import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertChecksum,
  expectedChecksum,
  parseChecksums,
  resolveNodeDistribution,
  sha256,
} from './node-dist.mjs';

const VERSION = '26.14.0';
const BASE = `https://nodejs.org/dist/v${VERSION}`;

test('resolves every release target to an official nodejs.org archive', () => {
  const cases = [
    ['darwin', 'arm64', 'node-v26.14.0-darwin-arm64.tar.gz', 'node-v26.14.0-darwin-arm64/bin/node'],
    ['darwin', 'x64', 'node-v26.14.0-darwin-x64.tar.gz', 'node-v26.14.0-darwin-x64/bin/node'],
    ['linux', 'x64', 'node-v26.14.0-linux-x64.tar.gz', 'node-v26.14.0-linux-x64/bin/node'],
    ['win32', 'x64', 'node-v26.14.0-win-x64.zip', 'node-v26.14.0-win-x64/node.exe'],
  ];
  for (const [platform, arch, archive, binary] of cases) {
    const dist = resolveNodeDistribution(VERSION, platform, arch);
    assert.equal(dist.archiveName, archive);
    assert.equal(dist.archiveUrl, `${BASE}/${archive}`);
    assert.equal(dist.checksumsUrl, `${BASE}/SHASUMS256.txt`);
    assert.equal(dist.binaryPath, binary);
    assert.match(dist.archiveUrl, /^https:\/\/nodejs\.org\/dist\/v26\.14\.0\//u);
    assert.doesNotMatch(`${dist.archiveUrl} ${dist.binaryPath}`, /node_modules|@/u);
  }
});

test('derives the archive version from the pinned engines instead of hardcoding it', () => {
  const dist = resolveNodeDistribution('1.2.3', 'darwin', 'arm64');
  assert.equal(dist.archiveName, 'node-v1.2.3-darwin-arm64.tar.gz');
  assert.equal(dist.archiveUrl, 'https://nodejs.org/dist/v1.2.3/node-v1.2.3-darwin-arm64.tar.gz');
  assert.throws(() => resolveNodeDistribution('26.14', 'darwin', 'arm64'), /exact/u);
  assert.throws(() => resolveNodeDistribution('26.14.0', 'freebsd', 'x64'), /Unsupported/u);
});

test('matches SHASUMS256 entries and fails hard on a bad archive', () => {
  const body = Buffer.from('official node archive bytes');
  const digest = sha256(body);
  const checksums = parseChecksums(
    [
      `${'0'.repeat(64)}  node-v26.14.0-linux-x64.tar.gz`,
      `${digest}  node-v26.14.0-darwin-arm64.tar.gz`,
      `${digest} *node-v26.14.0-win-x64.zip`,
    ].join('\n'),
  );
  const expected = expectedChecksum(checksums, 'node-v26.14.0-darwin-arm64.tar.gz');
  assert.equal(expected, digest);
  assert.equal(assertChecksum(digest, expected, 'node-v26.14.0-darwin-arm64.tar.gz'), digest);
  assert.throws(
    () => assertChecksum(sha256('tampered'), expected, 'node-v26.14.0-darwin-arm64.tar.gz'),
    /Checksum mismatch/u,
  );
  assert.throws(() => expectedChecksum(checksums, 'node-v26.14.0-darwin-x64.tar.gz'), /no entry/u);
});
