import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  PluginManifestSchema,
  PLUGIN_API_VERSION,
  PluginChecksumsSchema,
  type PluginManifest,
} from '@memoflow/plugin-contracts';
import { gt, satisfies } from 'semver';
import { isDeepStrictEqual } from 'node:util';
import { isUiOnlyPluginCapability } from './plugin-tool-registry';

const MAX_BYTES = 64 * 1024 * 1024;
/**
 * One budget for a whole download phase (release metadata plus package). A
 * stalled GitHub response must never outlive the Profile that asked for it,
 * even when nobody cancels explicitly.
 */
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
/**
 * Release archives are compressed once and expand to every platform binary; a
 * real multi-platform package is well above the compressed budget. The bound
 * still caps a decompression bomb, just at the unpacked size.
 */
const MAX_EXTRACTED_BYTES = 256 * 1024 * 1024;

/** Only GitHub repository identities are accepted; credentials and arbitrary URLs are rejected. */
export function parsePluginSource(input: string) {
  const match = input
    .trim()
    .match(/^(?:https:\/\/github\.com\/)?([\w-]+)\/([\w.-]+?)(?:\.git)?(?:@([\w./-]+))?\/?$/);
  if (!match || match[2] === '.' || match[2] === '..') throw new Error('INVALID_SOURCE');
  return {
    owner: match[1],
    repo: match[2],
    tag: match[3],
    repository: `https://github.com/${match[1]}/${match[2]}`,
  };
}

/** Bounded regular-file-only tar reader. No links, special files, traversal or archive bombs. */
export function unpackPluginArchive(archive: Uint8Array): Map<string, Buffer> {
  if (archive.byteLength > MAX_BYTES) throw new Error('PACKAGE_TOO_LARGE');
  const tar = gunzipSync(archive, { maxOutputLength: MAX_EXTRACTED_BYTES });
  const files = new Map<string, Buffer>();
  const entries: Array<{ name: string; content: Buffer }> = [];
  const string = (buffer: Buffer) => buffer.toString('utf8').replace(/\0.*$/s, '');
  for (let offset = 0, count = 0; offset + 512 <= tar.length; count++) {
    if (count > 10000) throw new Error('PACKAGE_TOO_LARGE');
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const expected = parseInt(string(header.subarray(148, 156)).trim(), 8);
    const actual = header.reduce(
      (sum, value, index) => sum + (index >= 148 && index < 156 ? 32 : value),
      0,
    );
    if (expected !== actual) throw new Error('INVALID_ARCHIVE');
    const prefix = string(header.subarray(345, 500));
    let name = (prefix ? prefix + '/' : '') + string(header.subarray(0, 100));
    // A leading `./` is a benign tar convention (the release packager emits it).
    // Only that exact prefix is dropped; any later `.` part still fails below.
    while (name.startsWith('./')) name = name.slice(2);
    name = name.replace(/\/+$/, '');
    const type = String.fromCharCode(header[156]);
    // The archive's own root directory entry collapses to an empty name.
    if (!name && type !== '5') throw new Error('INVALID_PATH');
    if (
      name &&
      (name.startsWith('/') ||
        name.includes('\\') ||
        name.split('/').some((part) => part === '..' || part === '.' || part.length === 0))
    )
      throw new Error('INVALID_PATH');
    const size = parseInt(string(header.subarray(124, 136)).trim(), 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tar.length)
      throw new Error('INVALID_ARCHIVE');
    if (type !== '0' && type !== '\0' && type !== '5' && type !== 'g')
      throw new Error('UNSUPPORTED_ARCHIVE_ENTRY');
    if (type !== '5')
      entries.push({ name, content: tar.subarray(offset + 512, offset + 512 + size) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  // GitHub snapshots contain exactly one repository root directory.
  const root = entries.some((entry) => entry.name === 'manifest.json')
    ? ''
    : entries.find((entry) => /^[^/]+\/manifest.json$/.test(entry.name))?.name.split('/')[0] + '/';
  for (const entry of entries) {
    if (!entry.name.startsWith(root)) throw new Error('INVALID_ARCHIVE');
    const path = entry.name.slice(root.length);
    if (!path || files.has(path)) throw new Error('INVALID_ARCHIVE');
    files.set(path, entry.content);
  }
  return files;
}

/** Checksums are mandatory even for first-party unsigned packages. */
export function validatePluginPackage(
  files: ReadonlyMap<string, Buffer>,
  tag: string,
): PluginManifest {
  const json = (path: string) => {
    const bytes = files.get(path);
    if (!bytes) throw new Error('MISSING_ARTIFACT: ' + path);
    return JSON.parse(bytes.toString('utf8'));
  };
  const manifest = PluginManifestSchema.parse(json('manifest.json'));
  // A publisher may release its app and plugin independently in the same repository.
  const pluginTag = `${manifest.publisher.id}-plugin-v${manifest.version}`;
  if (tag !== manifest.version && tag !== pluginTag) throw new Error('VERSION_MISMATCH');
  if (!satisfies(PLUGIN_API_VERSION, manifest.engines.memoflowPluginApi))
    throw new Error('INCOMPATIBLE_API');
  const checksums = PluginChecksumsSchema.parse(json('checksums.json'));
  for (const [path, bytes] of files) {
    if (path === 'checksums.json') continue;
    const digest = checksums[path];
    if (
      !digest ||
      digest.size !== bytes.length ||
      digest.sha256 !== createHash('sha256').update(bytes).digest('hex')
    )
      throw new Error('CHECKSUM_MISMATCH: ' + path);
  }
  for (const path of [
    ...Object.keys(checksums),
    ...manifest.artifacts,
    ...(manifest.ui ? [manifest.ui.entry] : []),
    'context/schema.json',
  ]) {
    if (!files.has(path)) throw new Error('MISSING_ARTIFACT: ' + path);
  }
  return manifest;
}

/** Verified package extracted to a private staging directory; no install path is touched. */
export interface StagedPluginPackage {
  manifest: PluginManifest;
  repository: string;
  tag: string;
  stagingDirectory: string;
}

/** Verified package moved to its final code directory. */
export interface InstalledPluginPackage {
  manifest: PluginManifest;
  repository: string;
  tag: string;
  codeDirectory: string;
}

/** The caller stopped waiting (Profile shutdown); never a package failure. */
export class PluginDownloadCanceledError extends Error {
  constructor() {
    super('CANCELED');
    this.name = 'PluginDownloadCanceledError';
  }
}

function canceled(): never {
  throw new PluginDownloadCanceledError();
}

/**
 * Settle with `work` unless `signal` aborts first. `release` runs on abort so a
 * stalled body stops holding its stream; both inputs stay observed by `race`,
 * so the loser can never surface as an unhandled rejection.
 */
async function untilAborted<T>(
  signal: AbortSignal,
  work: Promise<T>,
  release?: () => void,
): Promise<T> {
  if (signal.aborted) {
    release?.();
    canceled();
  }
  let detach = () => {};
  // The aborted branch may win the race, so the loser must stay observed.
  void work.catch(() => {});
  const aborted = new Promise<never>((_, reject) => {
    const listener = () => {
      release?.();
      reject(new PluginDownloadCanceledError());
    };
    signal.addEventListener('abort', listener, { once: true });
    detach = () => signal.removeEventListener('abort', listener);
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    detach();
  }
}

/**
 * Downloads into staging and publishes verified code only. Installation executes
 * no plugin code. The caller verifies identity/version against its registry
 * between `stage` and `commit`; a rejected package never touches a live
 * installation's code directory.
 */
export class PluginInstaller {
  constructor(
    private readonly codeRoot: string,
    private readonly request: typeof fetch = fetch,
    private readonly downloadTimeoutMs: number = DEFAULT_DOWNLOAD_TIMEOUT_MS,
  ) {}
  /**
   * One bounded download inside the caller's total budget. The shared scope is
   * the Profile shutdown signal composed with that deadline, so both a closing
   * Profile and a response that never ends release the stream instead of pinning
   * the whole module teardown behind a live socket.
   */
  private async download(url: string, scope: AbortSignal, caller: AbortSignal): Promise<Buffer> {
    if (scope.aborted) throw this.downloadFailure(undefined, scope, caller);
    let response: Response;
    try {
      response = await untilAborted(
        scope,
        this.request(url, { headers: { accept: 'application/vnd.github+json' }, signal: scope }),
      );
    } catch (error) {
      throw this.downloadFailure(error, scope, caller);
    }
    if (!response.ok || !response.body) throw new Error('DOWNLOAD_FAILED');
    const reader = response.body.getReader();
    // A stalled body is the reported P2: aborting must cancel the stream, not
    // merely race it, or the underlying socket keeps the read pending forever.
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await untilAborted(
            scope,
            reader.read(),
            () => void reader.cancel().catch(() => {}),
          );
        } catch (error) {
          throw this.downloadFailure(error, scope, caller);
        }
        // Cancelling a stalled read can also surface as `done`; never let that
        // pass for a complete body, which would hand back a truncated archive.
        if (scope.aborted) throw this.downloadFailure(undefined, scope, caller);
        if (next.done) break;
        size += next.value.length;
        if (size > MAX_BYTES) throw new Error('PACKAGE_TOO_LARGE');
        chunks.push(Buffer.from(next.value));
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    return Buffer.concat(chunks);
  }
  /** Only an explicit caller abort is `CANCELED`; an expired budget is a real failure. */
  private downloadFailure(error: unknown, scope: AbortSignal, caller: AbortSignal): unknown {
    if (caller.aborted) return new PluginDownloadCanceledError();
    if (scope.aborted) return new Error('DOWNLOAD_TIMEOUT');
    return error;
  }
  /** Download, verify and extract to staging; the caller owns commit or discard. */
  async stage(
    source: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<StagedPluginPackage> {
    // One budget for the whole phase: metadata, package and extraction. A
    // Profile that closed cancels it at once; a stalled peer expires it.
    const scope = AbortSignal.any([signal, AbortSignal.timeout(this.downloadTimeoutMs)]);
    const parsed = parsePluginSource(source);
    const api = `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/releases/${parsed.tag ? 'tags/' + encodeURIComponent(parsed.tag) : 'latest'}`;
    let release: {
      tag_name: string;
      assets: Array<{ name: string; browser_download_url: string }>;
    };
    try {
      release = JSON.parse((await this.download(api, scope, signal)).toString('utf8'));
    } catch (error) {
      // A canceled Profile must never fall back to a second download, and a
      // real failure only falls back for an explicitly pinned tag.
      if (error instanceof PluginDownloadCanceledError || !parsed.tag) throw error;
      release = { tag_name: parsed.tag, assets: [] };
    }
    const tag = parsed.tag ?? release.tag_name;
    if (!tag || release.tag_name !== tag) throw new Error('VERSION_MISMATCH');
    const asset = release.assets.find((item) => /(?:\.tar\.gz|\.tgz)$/.test(item.name));
    if (release.assets.length && !asset) throw new Error('UNSUPPORTED_PACKAGE_FORMAT');
    const url =
      asset?.browser_download_url ??
      `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/tarball/${encodeURIComponent(tag)}`;
    if (!/^https:\/\/(?:github\.com|api\.github\.com)\//.test(url))
      throw new Error('INVALID_SOURCE');
    const files = unpackPluginArchive(await this.download(url, scope, signal));
    if (scope.aborted) throw this.downloadFailure(undefined, scope, signal);
    const manifest = validatePluginPackage(files, tag);
    return this.stageFiles(files, manifest, parsed.repository, tag, signal);
  }

  /** Move verified staging to its final directory once the caller approved it. */
  async commit(staged: StagedPluginPackage): Promise<InstalledPluginPackage> {
    const destination = join(resolve(this.codeRoot), staged.manifest.id, staged.manifest.version);
    await fs.mkdir(dirname(destination), { recursive: true });
    // Clear an orphan left by a crashed or failed earlier publish; renaming
    // onto a non-empty directory would fail ENOTEMPTY forever.
    await fs.rm(destination, { recursive: true, force: true });
    await fs.rename(staged.stagingDirectory, destination);
    return {
      manifest: staged.manifest,
      repository: staged.repository,
      tag: staged.tag,
      codeDirectory: destination,
    };
  }

  /** Drop a staged package that was rejected or is no longer needed. */
  async discard(staged: StagedPluginPackage): Promise<void> {
    await fs.rm(staged.stagingDirectory, { recursive: true, force: true });
  }

  /** Explicit development-only package upgrade; never expands the installed contract. */
  async stageDevelopmentUpdate(
    archive: string,
    current: PluginManifest,
    repository: string,
    signal: AbortSignal = new AbortController().signal,
  ) {
    if (signal.aborted) canceled();
    const stat = await fs.stat(archive);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('INVALID_LOCAL_PACKAGE');
    const files = unpackPluginArchive(await fs.readFile(archive));
    const raw = PluginManifestSchema.parse(
      JSON.parse(files.get('manifest.json')!.toString('utf8')),
    );
    const manifest = validatePluginPackage(files, raw.version);
    const { version: _oldVersion, artifacts: _oldArtifacts, ...oldContract } = current;
    const { version: _version, artifacts: _artifacts, ...contract } = manifest;
    // Local development updates may add strictly owner-UI-only exports. No
    // additional host imports, network access, MCP tools or context scopes.
    const oldExports = oldContract.capabilities.exports;
    const newExports = contract.capabilities.exports;
    const additiveUiOnly =
      oldExports.every((name) => newExports.includes(name)) &&
      newExports
        .filter((name) => !oldExports.includes(name))
        .every((name) => isUiOnlyPluginCapability(current.id, name));
    const comparable = {
      ...contract,
      capabilities: { ...contract.capabilities, exports: oldExports },
    };
    if (!additiveUiOnly || !isDeepStrictEqual(oldContract, comparable))
      throw new Error('LOCAL_PACKAGE_CONTRACT_CHANGED');
    if (manifest.version === current.version) return undefined;
    if (!/-dev\./.test(manifest.version) || !gt(manifest.version, current.version))
      throw new Error('INVALID_LOCAL_PACKAGE_VERSION');
    return this.stageFiles(files, manifest, repository, manifest.version, signal);
  }

  private async stageFiles(
    files: ReadonlyMap<string, Buffer>,
    manifest: PluginManifest,
    repository: string,
    tag: string,
    signal: AbortSignal,
  ): Promise<StagedPluginPackage> {
    // A Profile that stopped waiting must not create staging it will never own.
    if (signal.aborted) canceled();
    const stagingDirectory = join(resolve(this.codeRoot), '.staging-' + randomUUID());
    await fs.mkdir(stagingDirectory, { recursive: true });
    try {
      const binaries = new Set(Object.values(manifest.sidecar?.binaries ?? {}));
      for (const [path, bytes] of files) {
        if (signal.aborted) canceled();
        const target = join(stagingDirectory, path);
        await fs.mkdir(dirname(target), { recursive: true });
        await fs.writeFile(target, bytes, { flag: 'wx', mode: binaries.has(path) ? 0o755 : 0o644 });
      }
    } catch (error) {
      // Cancellation included: staging never outlives a stopped stage.
      await fs.rm(stagingDirectory, { recursive: true, force: true });
      throw error;
    }
    return { manifest, repository, tag, stagingDirectory };
  }
}
