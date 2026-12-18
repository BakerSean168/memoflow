// Synchronized under pingdotgg/t3code baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; listSessions shape adapted from T3 b17391fb (see THIRD_PARTY_NOTICES.md).
import { createHmac, randomBytes } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type {
  LocalAgentConnection,
  NativeSessionListing,
  NativeSessionSelection,
} from '@memoflow/ai-contracts';
import { LocalAgentError } from '../../../shared/local-agent-error';
import { nativeHome, nativeIdentity } from '../native-identity';
import { resolveWslTarget, wslHostFile } from '../native-wsl';
import { NativeRpcTransport, type NativeProcessOptions } from '../native-rpc-transport';
import { nativeExecutableSignature, resolveEffectiveExecutable } from '../snapshot-cheap-check';

import { acpClientCapabilities } from './client-policy';

// Session metadata does not require provider tokens, shell hooks, NODE_OPTIONS or MCP credentials.
function launchEnvironment(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { DSH_HOME: home };
  for (const key of [
    'PATH',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'SystemRoot',
    'PATHEXT',
    'TEMP',
    'TMP',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

const init = z.object({
  protocolVersion: z.literal(1),
  agentCapabilities: z.object({
    sessionCapabilities: z.object({ list: z.object({}).nullish() }).optional(),
  }),
});
const page = z.object({
  sessions: z
    .array(
      z.object({
        sessionId: z.string().min(1).max(512),
        cwd: z.string().max(4096),
        updatedAt: z.string().datetime({ offset: true }).nullish(),
      }),
    )
    .max(500),
  nextCursor: z.string().min(1).max(4096).nullish(),
});
type Scope = { owner: string; connection: LocalAgentConnection; cwd: string };

function unavailable() {
  return new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
}

/**
 * One explicit, read-only request. T3 b17391fb AcpSessionRuntime.listSessions
 * checks the initialized capability before session/list. Unlike a model probe
 * this must never create, load, resume, authenticate or prompt a session.
 */
export class DshSessionListing {
  private transport?: NativeRpcTransport;
  private cancelled = false;

  constructor(
    private readonly read: () => Promise<Scope>,
    private readonly spawn = (options: NativeProcessOptions) => new NativeRpcTransport(options),
  ) {}

  cancel() {
    this.cancelled = true;
    void this.close();
  }
  async close() {
    await this.transport?.close();
    this.transport = undefined;
  }

  private async binding(selection: NativeSessionSelection) {
    const { owner, connection, cwd } = await this.read();
    if (
      !owner ||
      !connection.enabled ||
      connection.id !== selection.connectionId ||
      connection.revision !== selection.revision ||
      connection.createdAt !== selection.createdAt
    )
      throw unavailable();
    if (connection.driver !== 'dsh') return null;
    const wsl = await resolveWslTarget(connection, cwd);
    // File proofs belong to the host filesystem; ACP workspace keys belong
    // to the selected runtime. Never launch a WSL connection as a native CLI.
    const home = wsl
      ? wslHostFile(wsl.distribution, wsl.home)
      : nativeHome('dsh', connection.homePath);
    const environment = { launchCwd: cwd };
    const executable = resolveEffectiveExecutable(connection, environment);
    const signature = nativeExecutableSignature(connection, environment);
    if (!signature || !isAbsolute(executable) || !isAbsolute(home) || !isAbsolute(cwd))
      throw unavailable();
    const proof = JSON.stringify([
      owner,
      connection.id,
      connection.driver,
      connection.revision,
      connection.createdAt,
      connection.executablePath,
      executable,
      signature,
      cwd,
      await realpath(cwd),
      connection.homePath,
      home,
      await realpath(home),
      wsl,
      await nativeIdentity('dsh', connection.homePath, null, wsl?.distribution),
    ]);
    if (this.cancelled) throw unavailable();
    // Windows must resolve its npm launcher via NativeRpcTransport, not spawn the SDK JS file.
    return {
      proof,
      home,
      cwd,
      wsl,
      executable: wsl || process.platform === 'win32' ? connection.executablePath : executable,
    };
  }

  async list(selection: NativeSessionSelection): Promise<NativeSessionListing> {
    try {
      const scope = await this.binding(selection);
      if (!scope) return { status: 'unsupported' };
      if (this.cancelled) throw unavailable();
      const transport = this.spawn({
        protocol: 'acp',
        driver: 'dsh',
        executable: scope.executable,
        args: ['--profile', 'acp'],
        cwd: scope.cwd,
        ...(scope.wsl ? { wsl: scope.wsl } : { env: launchEnvironment(scope.home) }),
        requestTimeoutMs: 15000,
      });
      this.transport = transport;
      const hello = init.parse(
        await transport.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: acpClientCapabilities(),
          clientInfo: { name: 'memoflow', title: 'MemoFlow', version: '1' },
        }),
      );
      if ((await this.binding(selection))?.proof !== scope.proof) throw unavailable();
      if (!hello.agentCapabilities.sessionCapabilities?.list) return { status: 'unsupported' };

      // Only the first bounded page. The cursor, arbitrary titles and native IDs
      // never leave this process; a key is for display, not resume authority.
      const cwd = scope.wsl?.cwd ?? scope.cwd;
      const result = page.parse(await transport.request('session/list', { cwd }));
      const secret = randomBytes(32);
      const seen = new Set<string>();
      const sessions = [];
      for (const row of result.sessions) {
        if (row.cwd !== cwd || seen.has(row.sessionId)) continue;
        seen.add(row.sessionId);
        sessions.push({
          key: createHmac('sha256', secret).update(row.sessionId).digest('hex'),
          updatedAt: row.updatedAt ? Date.parse(row.updatedAt) : null,
        });
      }
      await this.close();
      if ((await this.binding(selection))?.proof !== scope.proof) throw unavailable();
      return {
        status: 'available',
        sessions: sessions.slice(0, 50),
        hasMore: !!result.nextCursor || sessions.length > 50,
      };
    } catch {
      throw unavailable();
    } finally {
      await this.close();
    }
  }
}
