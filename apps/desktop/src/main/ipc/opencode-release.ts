import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';

// Source: anomalyco/opencode v2.4.3 GitHub asset 809619407, Windows x64 only.
// The reviewed ACP manifest d568e535/opencode/agent.json agrees on the archive.
// Never substitute the separately packaged baseline build or a URL from IPC.
export const openCodePin = {
  product: 'opencode' as const,
  version: '2.4.3' as const,
  name: 'opencode.exe',
  url: 'https://github.com/anomalyco/opencode/releases/download/v2.4.3/opencode-windows-x64.zip',
  size: 132301057,
  digest: '4b78df40b66b70bb1f7c02690294d4a0467c38f4563b2f35309b402bc77ad92d',
  executableDigest: 'fe1f4ea81aae4936aa0c0a8f83c921fe8284aedc50ab23e64c987e2c65b00f1a',
};

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// This is a fixed release decoder, not a ZIP extractor. Never interpret member
// names as paths, write archive metadata, follow links, or execute a probe.
export async function readOpenCodeExecutable(bytes: Buffer) {
  if (bytes.length !== openCodePin.size || hash(bytes) !== openCodePin.digest)
    throw Error('archive integrity');
  if (
    bytes.readUInt32LE(0) !== 0x04034b50 ||
    bytes.readUInt16LE(8) !== 8 ||
    bytes.readUInt16LE(6) !== 0 ||
    bytes.readUInt32LE(18) !== 132300935 ||
    bytes.readUInt32LE(22) !== 278918024
  )
    throw Error('archive format');
  const nameEnd = 30 + bytes.readUInt16LE(26);
  const start = nameEnd + bytes.readUInt16LE(28);
  if (bytes.toString('utf8', 30, nameEnd) !== openCodePin.name) throw Error('unexpected member');
  const output = await promisify(inflateRaw)(bytes.subarray(start, start + 132300935), {
    maxOutputLength: 278918024,
  });
  if (hash(output) !== openCodePin.executableDigest) throw Error('executable integrity');
  return output;
}
