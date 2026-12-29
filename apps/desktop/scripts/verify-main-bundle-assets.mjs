#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const desktopRoot = path.resolve(import.meta.dirname, '..');
const distDir = path.join(desktopRoot, 'dist-electron');
// Static assets belong in the unpacked resources/assets tree, not in the
// production main-process bundles. The tray fallback is generated from a small
// inline SVG template at runtime and never appears as a base64 payload.
// Production bundles are currently ~4.7 MiB after #1967; 8 MiB leaves headroom
// while still rejecting re-embedded assets (~12 MiB of base64 in the baseline).
const MIN_EMBEDDED_ASSET_CHARS = 1000;
const MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
const DATA_URI_PATTERN = /data:[^;'"`\s]+;base64,([A-Za-z0-9+/=]+)/gu;

function collectBundleFiles(directory) {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:cjs|mjs|js)$/u.test(entry.name))
    .map((entry) => path.join(directory, entry.name))
    .sort();
}

if (!fs.existsSync(distDir)) {
  console.error(`[verify-main-bundle-assets] Missing build output directory: ${distDir}`);
  process.exit(1);
}

const bundleFiles = collectBundleFiles(distDir);
if (bundleFiles.length === 0) {
  console.error(`[verify-main-bundle-assets] No main-process bundles found in ${distDir}`);
  process.exit(1);
}

let totalBytes = 0;
const violations = [];
for (const file of bundleFiles) {
  const source = fs.readFileSync(file, 'utf8');
  totalBytes += Buffer.byteLength(source);
  for (const match of source.matchAll(DATA_URI_PATTERN)) {
    const payloadLength = match[1].length;
    if (payloadLength >= MIN_EMBEDDED_ASSET_CHARS) {
      violations.push({
        file: path.relative(desktopRoot, file).split(path.sep).join('/'),
        bytes: payloadLength,
        preview: match[0].slice(0, 48),
      });
    }
  }
}

if (violations.length > 0 || totalBytes > MAX_BUNDLE_BYTES) {
  const problems = [];
  if (violations.length > 0) {
    problems.push(
      `Found ${violations.length} embedded binary data URI(s) in production main-process bundles:`,
      ...violations.map(
        (item) => `- ${item.file}: ${item.bytes} base64 chars (${item.preview}...)`,
      ),
    );
  }
  if (totalBytes > MAX_BUNDLE_BYTES) {
    problems.push(
      `Production main-process bundles total ${totalBytes} bytes, exceeding ${MAX_BUNDLE_BYTES} bytes`,
    );
  }
  console.error(`[verify-main-bundle-assets] ${problems.join('\n')}`);
  process.exitCode = 1;
} else {
  console.log(
    `[verify-main-bundle-assets] ${bundleFiles.length} main-process bundle file(s), ${totalBytes} bytes, no large embedded asset data URIs`,
  );
}
