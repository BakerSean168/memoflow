import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  PLUGIN_PLATFORMS,
  type PluginManifest,
  type PluginPlatform,
} from '@memoflow/plugin-contracts';
import type { PluginInstallation } from './plugin-registry';
import type { PluginLocalToolProvider } from './plugin-local-tool-provider';
import type { PluginTool } from './plugin-tool-registry';

type SidecarDeclaration = NonNullable<PluginManifest['sidecar']>;

/**
 * Host-side half of §5 step 4: start a package-local Go kernel as an MCP stdio
 * sidecar, hand its tools to the existing `PluginToolRegistry`, and reclaim the
 * process tree on disable/uninstall. The real kernel and its tools are plugin
 * payload and stay outside this slice.
 *
 * Failures stay on a closed set of codes; child stderr and protocol text never
 * reach the caller.
 */
export const SIDECAR_ERRORS = {
  unexpectedPlatform: 'SIDECAR_UNSUPPORTED_PLATFORM',
  invalidPath: 'SIDECAR_INVALID_PATH',
  startFailed: 'SIDECAR_START_FAILED',
  handshakeTimeout: 'SIDECAR_HANDSHAKE_TIMEOUT',
  handshakeFailed: 'SIDECAR_HANDSHAKE_FAILED',
  unhealthy: 'SIDECAR_UNHEALTHY',
  protocol: 'SIDECAR_PROTOCOL_ERROR',
  toolFailed: 'SIDECAR_TOOL_FAILED',
  unavailable: 'SIDECAR_UNAVAILABLE',
} as const;

const MCP_PROTOCOL_VERSION = '2024-11-05';
const KILL_GRACE_MS = 2_000;
/** Bounded in-place restart: at most three attempts, each with its own backoff. */
const MAX_RESTART_ATTEMPTS = 3;
const RESTART_BACKOFF_MS = [500, 1_000, 2_000] as const;

interface McpToolDescriptor {
  readonly name?: unknown;
  readonly description?: unknown;
  readonly inputSchema?: unknown;
  readonly annotations?: {
    readonly readOnlyHint?: unknown;
    readonly destructiveHint?: unknown;
    readonly idempotentHint?: unknown;
  };
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(code: string): void;
  readonly errorCode: string;
}

function platformKey(platform: NodeJS.Platform): PluginPlatform | undefined {
  return (PLUGIN_PLATFORMS as readonly string[]).includes(platform)
    ? (platform as PluginPlatform)
    : undefined;
}

/** Package-relative only: resolve under the installed code root, never outside it. */
function resolveBinary(
  installation: Readonly<PluginInstallation>,
  declaration: SidecarDeclaration,
  platform: NodeJS.Platform,
): string {
  const key = platformKey(platform);
  const relative = key ? declaration.binaries[key] : undefined;
  if (!relative) throw new Error(SIDECAR_ERRORS.unexpectedPlatform);
  // Schema already rejects these; a tampered in-memory manifest still cannot escape.
  if (/^[A-Za-z]:/.test(relative)) throw new Error(SIDECAR_ERRORS.invalidPath);
  const root = resolve(installation.codeDirectory);
  const target = resolve(root, relative);
  if (target === root || !target.startsWith(root + sep))
    throw new Error(SIDECAR_ERRORS.invalidPath);
  return target;
}

/** Absolute profile-private directories the kernel receives through the environment. */
interface SidecarDirectories {
  readonly dataDir: string;
  readonly assetsDir: string;
}

/**
 * Derives the two directories from the profile data root. `pluginDataRoot` is
 * already profile-scoped (`<profile>/storage/plugins`), so one plugin owns
 * `<root>/<pluginId>` and mirrors its package `assets/` subtree into
 * `<root>/<pluginId>/assets`.
 */
function resolveSidecarDirectories(pluginDataRoot: string, pluginId: string): SidecarDirectories {
  const root = resolve(pluginDataRoot);
  const dataDir = resolve(root, pluginId);
  // Schema-valid ids cannot escape; a tampered in-memory manifest still cannot.
  if (dataDir === root || !dataDir.startsWith(root + sep))
    throw new Error(SIDECAR_ERRORS.invalidPath);
  return { dataDir, assetsDir: join(dataDir, 'assets') };
}

/** Copy only when the bytes differ, so a restart does not re-copy unchanged assets. */
async function copyAssetIfChanged(source: string, target: string): Promise<void> {
  const [sourceBytes, targetBytes] = await Promise.all([
    fs.readFile(source),
    fs.readFile(target).catch(() => undefined),
  ]);
  if (targetBytes?.equals(sourceBytes)) return;
  await fs.writeFile(target, sourceBytes);
}

/**
 * Mirrors the package's read-only `assets/` subtree into the profile-private
 * assets directory. A package without assets stages nothing and never blocks
 * startup; the code directory is only ever read.
 */
async function stagePackageAssets(codeDirectory: string, assetsDir: string): Promise<void> {
  const sourceRoot = join(codeDirectory, 'assets');
  const stat = await fs.stat(sourceRoot).catch(() => undefined);
  if (!stat?.isDirectory()) return;
  const walk = async (from: string, to: string): Promise<void> => {
    await fs.mkdir(to, { recursive: true, mode: 0o700 });
    for (const entry of await fs.readdir(from, { withFileTypes: true })) {
      const source = join(from, entry.name);
      if (entry.isDirectory()) await walk(source, join(to, entry.name));
      // Only regular package files are staged; links are never followed.
      else if (entry.isFile()) await copyAssetIfChanged(source, join(to, entry.name));
    }
  };
  await walk(sourceRoot, assetsDir);
}

/**
 * Environment allowlist for package-local sidecars that expose context-source
 * or memory contributions. The process still runs with the user's OS
 * privileges (this is not a sandbox); the allowlist only prevents unrelated
 * host credentials from being inherited implicitly. Existing non-memory
 * sidecars keep the legacy inherited environment.
 */
const MEMORY_SIDECAR_ENV_ALLOWLIST = [
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'WINDIR',
  'SystemDrive',
  'ComSpec',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
] as const;

function isRestrictedMemorySidecar(installation: Readonly<PluginInstallation>): boolean {
  const contributions = installation.manifest.contributes;
  return (contributions?.memory.length ?? 0) > 0 || (contributions?.contextSources.length ?? 0) > 0;
}

/** One env construction shared by the first start and every in-place restart. */
function sidecarEnvironment(
  directories: SidecarDirectories,
  restricted = false,
): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {};
  if (restricted) {
    for (const key of MEMORY_SIDECAR_ENV_ALLOWLIST) {
      const value = process.env[key];
      if (value !== undefined) base[key] = value;
    }
  } else {
    // Legacy package-local kernels inherit the host environment as before.
    Object.assign(base, process.env);
  }
  return {
    ...base,
    MEMOFLOW_PLUGIN_DATA_DIR: directories.dataDir,
    MEMOFLOW_PLUGIN_ASSETS_DIR: directories.assetsDir,
  };
}

/** MCP exposes JSON Schema; reuse the host's Zod parse when it can, else stay permissive. */
function inputSchemaFrom(schema: unknown): z.ZodType {
  if (schema && typeof schema === 'object') {
    try {
      return z.fromJSONSchema(schema as never) as z.ZodType;
    } catch {
      // Unsupported JSON Schema keyword: fall back to an object-shaped input.
    }
  }
  return z.record(z.string(), z.unknown());
}

function resultValue(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  const record = result as { structuredContent?: unknown; content?: unknown };
  if (record.structuredContent !== undefined) return record.structuredContent;
  const content = record.content;
  if (Array.isArray(content)) {
    const block = content.find(
      (item) => item && typeof item === 'object' && (item as { type?: unknown }).type === 'text',
    ) as { text?: unknown } | undefined;
    if (typeof block?.text === 'string') {
      try {
        return JSON.parse(block.text);
      } catch {
        return block.text;
      }
    }
  }
  return result;
}

/**
 * Kernel tool name -> declared capability id, read from the package's own
 * `mcp/adapter.json` (`tools` is a capability-id map). The registry still
 * enforces that every mapped id is a declared export; an absent or malformed
 * adapter leaves the previous `plugin.<pluginId>.<kernelName>` fallback.
 */
async function readAdapterToolNames(codeDirectory: string): Promise<ReadonlyMap<string, string>> {
  try {
    const parsed = JSON.parse(
      await fs.readFile(join(codeDirectory, 'mcp', 'adapter.json'), 'utf8'),
    ) as { tools?: unknown };
    if (!parsed?.tools || typeof parsed.tools !== 'object' || Array.isArray(parsed.tools))
      return new Map();
    const names = new Map<string, string>();
    for (const [capability, kernel] of Object.entries(parsed.tools)) {
      if (typeof kernel === 'string' && kernel.length > 0) names.set(kernel, capability);
    }
    return names;
  } catch {
    return new Map();
  }
}

/** One spawned kernel. Owns framing, request correlation and tree teardown. */
class SidecarProcess {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly exitPromise: Promise<void>;
  private resolveExit: () => void = () => {};
  private nextId = 1;
  private buffer = '';
  private dead = false;
  private stopping = false;

  constructor(
    binary: string,
    cwd: string,
    directories: SidecarDirectories,
    private readonly platform: NodeJS.Platform,
    private readonly onTerminated?: (intentional: boolean) => void,
    private readonly restrictedEnv = false,
  ) {
    this.exitPromise = new Promise<void>((resolvePromise) => {
      this.resolveExit = resolvePromise;
    });
    try {
      this.child = spawn(binary, [], {
        cwd,
        env: sidecarEnvironment(directories, this.restrictedEnv),
        stdio: ['pipe', 'pipe', 'pipe'],
        // A POSIX process group lets dispose reclaim the sidecar's own children.
        detached: platform !== 'win32',
        windowsHide: true,
      });
    } catch {
      throw new Error(SIDECAR_ERRORS.startFailed);
    }
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (chunk: string) => this.onData(chunk));
    // Drain stderr so a chatty kernel cannot block; never surface its text.
    this.child.stderr?.resume();
    this.child.stdin?.on('error', () => undefined);
    this.child.on('error', () => this.markDead());
    this.child.on('exit', () => this.markDead());
  }

  get exited() {
    return this.dead;
  }

  private markDead() {
    if (this.dead) return;
    this.dead = true;
    for (const entry of [...this.pending.values()]) entry.reject(SIDECAR_ERRORS.unavailable);
    this.pending.clear();
    this.resolveExit();
    this.onTerminated?.(this.stopping);
  }

  private onData(chunk: string) {
    this.buffer += chunk;
    for (let index = this.buffer.indexOf('\n'); index >= 0; index = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.onLine(line);
    }
  }

  private onLine(line: string) {
    let message: { id?: unknown; result?: unknown; error?: unknown };
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof message?.id !== 'number') return;
    const entry = this.pending.get(message.id);
    if (!entry) return;
    if (message.error) entry.reject(entry.errorCode);
    else entry.resolve(message.result);
  }

  private request(
    method: string,
    params: unknown,
    timeoutMs: number,
    options: { onTimeout?: string; onError?: string; signal?: AbortSignal } = {},
  ): Promise<unknown> {
    if (this.dead) return Promise.reject(new Error(SIDECAR_ERRORS.unavailable));
    const id = this.nextId++;
    return new Promise<unknown>((resolvePromise, rejectPromise) => {
      const finish = (settle: () => void) => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        settle();
      };
      const timer = setTimeout(
        () => finish(() => rejectPromise(new Error(options.onTimeout ?? SIDECAR_ERRORS.protocol))),
        timeoutMs,
      );
      const onAbort = () => finish(() => rejectPromise(new Error(SIDECAR_ERRORS.unavailable)));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => finish(() => resolvePromise(value)),
        reject: (code) => finish(() => rejectPromise(new Error(code))),
        errorCode: options.onError ?? SIDECAR_ERRORS.protocol,
      });
      try {
        this.child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch {
        finish(() => rejectPromise(new Error(SIDECAR_ERRORS.unavailable)));
      }
    });
  }

  private notify(method: string, params: unknown) {
    if (this.dead) return;
    try {
      this.child.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {
      // A dead pipe is observed through `exit`; a notification has no reply.
    }
  }

  async handshake(timeoutMs: number) {
    await this.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'memoflow-plugin-host', version: '1.0.0' },
      },
      timeoutMs,
      {
        onTimeout: SIDECAR_ERRORS.handshakeTimeout,
        onError: SIDECAR_ERRORS.handshakeFailed,
      },
    );
    this.notify('notifications/initialized', {});
    // Health check: a kernel that cannot answer ping is not enabled.
    await this.request('ping', {}, timeoutMs, {
      onTimeout: SIDECAR_ERRORS.unhealthy,
      onError: SIDECAR_ERRORS.unhealthy,
    });
  }

  async listTools(timeoutMs: number): Promise<readonly McpToolDescriptor[]> {
    const result = await this.request('tools/list', {}, timeoutMs, {
      onTimeout: SIDECAR_ERRORS.unhealthy,
    });
    const tools = (result as { tools?: unknown } | undefined)?.tools;
    if (!Array.isArray(tools)) throw new Error(SIDECAR_ERRORS.protocol);
    return tools as readonly McpToolDescriptor[];
  }

  async call(
    name: string,
    input: unknown,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (this.dead) throw new Error(SIDECAR_ERRORS.unavailable);
    const result = await this.request('tools/call', { name, arguments: input ?? {} }, timeoutMs, {
      onTimeout: SIDECAR_ERRORS.unavailable,
      onError: SIDECAR_ERRORS.toolFailed,
      signal,
    });
    if ((result as { isError?: unknown } | undefined)?.isError === true)
      throw new Error(SIDECAR_ERRORS.toolFailed);
    return resultValue(result);
  }

  private waitForExit(ms: number): Promise<boolean> {
    if (this.dead) return Promise.resolve(true);
    return new Promise<boolean>((resolvePromise) => {
      const onExit = () => {
        clearTimeout(timer);
        resolvePromise(true);
      };
      const timer = setTimeout(() => {
        this.child.off('exit', onExit);
        resolvePromise(false);
      }, ms);
      this.child.once('exit', onExit);
    });
  }

  private async signalTree(signal: NodeJS.Signals) {
    const pid = this.child.pid;
    if (!pid) return;
    if (this.platform === 'win32') {
      const args =
        signal === 'SIGKILL' ? ['/pid', String(pid), '/T', '/F'] : ['/pid', String(pid), '/T'];
      await new Promise<void>((resolvePromise) => {
        execFile('taskkill', args, () => resolvePromise());
      });
      return;
    }
    try {
      process.kill(-pid, signal);
    } catch {
      // Already gone (or not a group leader); waiting below handles both.
    }
  }

  async kill(): Promise<void> {
    this.stopping = true;
    if (this.dead) {
      await this.exitPromise;
      return;
    }
    await this.signalTree('SIGTERM');
    if (await this.waitForExit(KILL_GRACE_MS)) return;
    await this.signalTree('SIGKILL');
    await this.waitForExit(KILL_GRACE_MS);
  }
}

interface SidecarSession {
  readonly pluginId: string;
  readonly generation: number;
  readonly installation: Readonly<PluginInstallation>;
  readonly declaration: SidecarDeclaration;
  readonly restrictedEnv: boolean;
  tools: readonly PluginTool[];
  process?: SidecarProcess;
  restartProcess?: SidecarProcess;
  restartTimer?: ReturnType<typeof setTimeout>;
  restartAttempts: number;
  restarting: boolean;
  disposed: boolean;
}

export interface SidecarToolProviderOptions {
  /** Live generation oracle, matched against the enable that spawned the kernel. */
  readonly currentGeneration: (pluginId: string) => number;
  /** Profile-private plugin root; per-installation directories derive from it. */
  readonly pluginDataRoot: string;
  readonly platform?: NodeJS.Platform;
}

/**
 * Per-installation provider. `toolsFor` spawns on enable. An unexpected exit
 * (see `SidecarProcess.kill`) is retried in place, at most three times with
 * 500ms/1s/2s backoff; the tool objects stay the same and route to whichever
 * process is current, so the registry contract does not change. Calls made
 * while a restart is pending fail on the closed `SIDECAR_UNAVAILABLE` code
 * instead of waiting, replaying, or returning a stale result. When the budget
 * is spent the session stays dead until the next enable replaces it.
 *
 * Every tool call checks both the live generation and the process liveness;
 * `dispose()` cancels a pending restart, so stop/uninstall never revives a
 * process and never leaves an orphan.
 */
class SidecarToolProvider implements PluginLocalToolProvider {
  private session?: SidecarSession;
  /** The process still completing its handshake; owned so dispose can reap it. */
  private starting?: SidecarProcess;
  /**
   * Bumped by every `dispose()`. A start that was already awaiting the
   * handshake compares its epoch before publishing, so a disable/uninstall
   * during startup kills that connection instead of resurrecting a session the
   * owner already retired (a late connection must never outlive its generation).
   */
  private startEpoch = 0;
  private readonly platform: NodeJS.Platform;

  constructor(private readonly options: SidecarToolProviderOptions) {
    this.platform = options.platform ?? process.platform;
  }

  async toolsFor(installation: Readonly<PluginInstallation>): Promise<readonly PluginTool[]> {
    const declaration = installation.manifest.sidecar;
    if (!declaration) return [];
    const pluginId = installation.manifest.id;
    const generation = installation.generation;
    const current = this.session;
    // Same generation keeps its tool objects and whatever restart state they
    // own; a new generation replaces the session after disposing the old one.
    if (current && current.pluginId === pluginId && current.generation === generation)
      return current.tools;

    await this.dispose();
    const epoch = this.startEpoch;

    const binary = resolveBinary(installation, declaration, this.platform);
    const stat = await fs.stat(binary).catch(() => undefined);
    if (!stat?.isFile()) throw new Error(SIDECAR_ERRORS.startFailed);
    const directories = await this.prepareDirectories(installation);
    const toolNames = await readAdapterToolNames(installation.codeDirectory);
    const restrictedEnv = isRestrictedMemorySidecar(installation);

    const session: SidecarSession = {
      pluginId,
      generation,
      installation,
      declaration,
      restrictedEnv,
      tools: [],
      restartAttempts: 0,
      restarting: false,
      disposed: false,
    };
    const sidecar = new SidecarProcess(
      binary,
      installation.codeDirectory,
      directories,
      this.platform,
      (intentional) => this.onTerminated(session, sidecar, intentional),
      restrictedEnv,
    );
    // A stop that lands mid-handshake retires this epoch; the connection is
    // killed rather than published, so the next enable starts from scratch.
    const retired = () =>
      epoch !== this.startEpoch ||
      session.disposed ||
      this.options.currentGeneration(pluginId) !== generation;
    this.starting = sidecar;
    // Until the session is published below, an early exit is an enable failure
    // and the catch block reaps it rather than scheduling a restart.
    try {
      await sidecar.handshake(declaration.handshakeTimeoutMs);
      const descriptors = await sidecar.listTools(declaration.handshakeTimeoutMs);
      if (sidecar.exited) throw new Error(SIDECAR_ERRORS.startFailed);
      if (retired()) throw new Error(SIDECAR_ERRORS.unavailable);
      const tools = descriptors.map((descriptor) => this.buildTool(session, descriptor, toolNames));
      session.process = sidecar;
      session.tools = tools;
      this.session = session;
      return tools;
    } catch (error) {
      // Handshake/health failures must not leave an orphan behind.
      await sidecar.kill();
      throw error;
    } finally {
      // Only clear the field this start owns; a later enable may have replaced it.
      if (this.starting === sidecar) this.starting = undefined;
    }
  }

  async dispose(): Promise<void> {
    // Retire every start that is still waiting on its handshake: the epoch
    // check above and the tracked `starting` process both observe this.
    this.startEpoch += 1;
    const starting = this.starting;
    this.starting = undefined;
    const session = this.session;
    this.session = undefined;
    if (!session) {
      await starting?.kill();
      return;
    }
    session.disposed = true;
    session.restarting = false;
    if (session.restartTimer) {
      clearTimeout(session.restartTimer);
      session.restartTimer = undefined;
    }
    const processes = [session.process, session.restartProcess, starting].filter(
      (process): process is SidecarProcess => process !== undefined,
    );
    await Promise.all(processes.map((process) => process.kill()));
  }

  /**
   * Creates the profile-private directories and stages package assets before
   * every spawn, including restarts. Directory or copy failures are enable
   * failures, so the closed `SIDECAR_START_FAILED` code carries them.
   */
  private async prepareDirectories(
    installation: Readonly<PluginInstallation>,
  ): Promise<SidecarDirectories> {
    const directories = resolveSidecarDirectories(
      this.options.pluginDataRoot,
      installation.manifest.id,
    );
    try {
      await fs.mkdir(directories.dataDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(directories.assetsDir, { recursive: true, mode: 0o700 });
      await stagePackageAssets(installation.codeDirectory, directories.assetsDir);
    } catch {
      throw new Error(SIDECAR_ERRORS.startFailed);
    }
    return directories;
  }

  private onTerminated(
    session: SidecarSession,
    process: SidecarProcess,
    intentional: boolean,
  ): void {
    // A deliberate kill is teardown, not a crash. A stale or superseded
    // session must never restart, and generation drift wins over everything.
    if (intentional || session.disposed || this.session !== session) return;
    if (session.process !== process || session.restarting) return;
    if (this.options.currentGeneration(session.pluginId) !== session.generation) return;
    this.scheduleRestart(session);
  }

  private scheduleRestart(session: SidecarSession): void {
    if (session.disposed || session.restartAttempts >= MAX_RESTART_ATTEMPTS) return;
    const delay =
      RESTART_BACKOFF_MS[session.restartAttempts] ?? RESTART_BACKOFF_MS[MAX_RESTART_ATTEMPTS - 1];
    session.restartAttempts += 1;
    session.restarting = true;
    session.restartTimer = setTimeout(() => {
      session.restartTimer = undefined;
      void this.restart(session);
    }, delay);
  }

  private async restart(session: SidecarSession): Promise<void> {
    if (session.disposed || this.session !== session) return;
    if (this.options.currentGeneration(session.pluginId) !== session.generation) {
      session.restarting = false;
      return;
    }
    const { installation, declaration, restrictedEnv } = session;
    let sidecar: SidecarProcess | undefined;
    try {
      const binary = resolveBinary(installation, declaration, this.platform);
      const stat = await fs.stat(binary).catch(() => undefined);
      if (!stat?.isFile()) throw new Error(SIDECAR_ERRORS.startFailed);
      // Dispose or generation drift during the stat must not spawn a process.
      if (session.disposed || this.session !== session) return;
      if (this.options.currentGeneration(session.pluginId) !== session.generation) {
        session.restarting = false;
        return;
      }
      // Same preparation as the first start, so a restart never loses its
      // profile directories or a newly published package asset.
      const directories = await this.prepareDirectories(installation);
      const attempt = new SidecarProcess(
        binary,
        installation.codeDirectory,
        directories,
        this.platform,
        (intentional) => this.onTerminated(session, attempt, intentional),
        restrictedEnv,
      );
      sidecar = attempt;
      // Registered before the handshake so dispose can reap an in-flight attempt.
      session.restartProcess = attempt;
      await attempt.handshake(declaration.handshakeTimeoutMs);
      await attempt.listTools(declaration.handshakeTimeoutMs);
      if (attempt.exited) throw new Error(SIDECAR_ERRORS.startFailed);
      if (session.disposed || this.session !== session) {
        await attempt.kill();
        return;
      }
      if (this.options.currentGeneration(session.pluginId) !== session.generation) {
        await attempt.kill();
        session.restarting = false;
        return;
      }
      session.process = attempt;
      session.restartProcess = undefined;
      session.restarting = false;
    } catch {
      await sidecar?.kill();
      session.restartProcess = undefined;
      if (session.disposed) {
        session.restarting = false;
        return;
      }
      if (session.restartAttempts < MAX_RESTART_ATTEMPTS) this.scheduleRestart(session);
      else session.restarting = false;
    }
  }

  private buildTool(
    session: SidecarSession,
    descriptor: McpToolDescriptor,
    toolNames: ReadonlyMap<string, string>,
  ): PluginTool {
    const { pluginId, generation, declaration } = session;
    if (typeof descriptor.name !== 'string' || !descriptor.name)
      throw new Error(SIDECAR_ERRORS.protocol);
    const capability = toolNames.get(descriptor.name) ?? `plugin.${pluginId}.${descriptor.name}`;
    const annotations = descriptor.annotations;
    const readOnly = annotations?.readOnlyHint === true;
    const destructive = annotations?.destructiveHint === true;
    // Unknown or contradictory hints never become a read. A tool marked both
    // read-only and destructive stays `propose`, so memory read/write adapters
    // reject it instead of guessing.
    const effect =
      readOnly && destructive ? 'propose' : readOnly ? 'read' : destructive ? 'write' : 'propose';
    const requiredScope =
      effect === 'write' ? 'plugin:write' : effect === 'propose' ? 'plugin:propose' : 'plugin:read';
    return {
      name: capability,
      description: typeof descriptor.description === 'string' ? descriptor.description : '',
      inputSchema: inputSchemaFrom(descriptor.inputSchema),
      outputSchema: z.unknown(),
      effect,
      requiredScope,
      timeoutMs: declaration.callTimeoutMs,
      idempotency: annotations?.idempotentHint === true ? 'required' : 'none',
      execute: async (input, signal) => {
        if (this.options.currentGeneration(pluginId) !== generation)
          throw new Error(SIDECAR_ERRORS.unavailable);
        const process = session.process;
        // Restart window: fail now rather than queue or replay the call.
        if (!process || session.disposed || session.restarting || process.exited)
          throw new Error(SIDECAR_ERRORS.unavailable);
        return process.call(descriptor.name as string, input, declaration.callTimeoutMs, signal);
      },
    };
  }
}

export function createSidecarToolProvider(
  options: SidecarToolProviderOptions,
): PluginLocalToolProvider {
  return new SidecarToolProvider(options);
}
