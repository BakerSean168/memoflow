import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw } from 'node:zlib';

// Source: anomalyco/opencode v2.4.3 GitHub asset 809619407, Windows x64 only.
// The reviewed ACP manifest d568e535/opencode/agent.json agrees on the archive.
// Never substitute the separately packaged baseline build or a URL from IPC.
export const openCodePin = {
  product: 'opencode' as const,
  version: '2.4.3' as const,
  name: 'opencode.exe',
  url: 'https://github.com/anomalyco/opencode/releases/download/v2.4.3/opencode-windows-x64.zip',
  size: 132301057,
  compressedSize: 132300935,
  executableSize: 278918024,
  digest: '4b78df40b66b70bb1f7c02690294d4a0467c38f4563b2f35309b402bc77ad92d',
  executableDigest: 'fe1f4ea81aae4936aa0c0a8f83c921fe8284aedc50ab23e64c987e2c65b00f1a',
};

// The caller owns a fresh private staging directory. Keep the archive descriptor
// open across both phases; never reopen a path supplied by a ZIP member.
export async function stageOpenCode(
  chunks: AsyncIterable<Uint8Array>,
  stage: string,
  signal: AbortSignal,
  onVerified: () => void,
) {
  const pin = openCodePin;
  const archive = join(stage, '.download');
  const file = await open(archive, 'wx+', 0o600);
  try {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of chunks) {
      signal.throwIfAborted();
      size += chunk.byteLength;
      if (size > pin.size) throw Error('archive size');
      hash.update(chunk);
      await file.writeFile(chunk);
    }
    signal.throwIfAborted();
    if (size !== pin.size || hash.digest('hex') !== pin.digest) throw Error('archive integrity');
    onVerified();
    // This immutable ZIP has one unencrypted DEFLATE entry at offset 0,
    // no data descriptor and no local extra fields. Reject any other layout.
    const header = Buffer.alloc(30 + pin.name.length);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    if (
      bytesRead !== header.length ||
      header.readUInt32LE(0) !== 0x04034b50 ||
      header.readUInt16LE(6) !== 0 ||
      header.readUInt16LE(8) !== 8 ||
      header.readUInt32LE(18) !== pin.compressedSize ||
      header.readUInt32LE(22) !== pin.executableSize ||
      header.readUInt16LE(26) !== pin.name.length ||
      header.readUInt16LE(28) !== 0 ||
      header.toString('utf8', 30) !== pin.name ||
      header.length + pin.compressedSize > size
    )
      throw Error('archive format');
    signal.throwIfAborted();
    const outputHash = createHash('sha256');
    let outputSize = 0;
    await pipeline(
      file.createReadStream({
        start: header.length,
        end: header.length + pin.compressedSize - 1,
        autoClose: false,
      }),
      createInflateRaw(),
      async function* check(source: AsyncIterable<Buffer>) {
        for await (const chunk of source) {
          outputSize += chunk.length;
          if (outputSize > pin.executableSize) throw Error('executable size');
          outputHash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(join(stage, pin.name), { flags: 'wx', mode: 0o700 }),
      { signal },
    );
    if (outputSize !== pin.executableSize || outputHash.digest('hex') !== pin.executableDigest)
      throw Error('executable integrity');
  } finally {
    await file.close();
    await unlink(archive);
  }
}
