import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { LocalAgentConnection } from '@memoflow/ai-contracts';
import type { NativeAgentRunInput } from '../native-events';
import { NativeRpcTransport, type NativeProcessOptions } from '../native-rpc-transport';
import { LocalAgentError } from '../../../shared/local-agent-error';
import { nativeIdentity } from '../native-identity';
import { piMcpInjection } from './mcp-injection';
import {
  PI_MCP_EXTENSION_FILENAME,
  PI_MCP_EXTENSION_SOURCE,
} from './mcp-extension-source';
import { piModelsSchema, type PiModel } from './model-capabilities';

/**
 * Port of T3 `packages/provider-pi/src/server/rpc.ts` onto MemoFlow's public
 * process transport.
 *
 * Pi is launched in `--mode rpc` with extensions disabled, then receives one
 * temporary extension for the session-scoped bridge and an optional `--no-session`
 * probe. The JSONL session itself stays owned by Pi; MemoFlow only holds the
 * process, the request ids and the temporary directory it must clean up.
 */
export const piStateSchema = z.object({ sessionId: z.string().min(1).max(512) });

export type PiTransportFactory = (options: NativeProcessOptions) => NativeRpcTransport;

export interface PiConnectionState {
  state: z.infer<typeof piStateSchema>;
  models: PiModel[];
  fingerprint: string;
}

export interface PiRpcHandlers {
  onFailure?: (error: LocalAgentError) => void;
  onNotification?: (type: string, value: unknown) => void;
}

export class PiRpcSession {
  private transport?: NativeRpcTransport;
  private extensionDirectory?: string;

  constructor(
    private readonly connection: LocalAgentConnection,
    private readonly cwd: string,
    private readonly makeTransport: PiTransportFactory = (options) =>
      new NativeRpcTransport(options),
  ) {}

  async connect(
    input?: NativeAgentRunInput,
    handlers?: PiRpcHandlers,
  ): Promise<PiConnectionState> {
    const fingerprint = await nativeIdentity('pi', this.connection.homePath);
    if (input?.accountFingerprint && input.accountFingerprint !== fingerprint)
      throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
    const args = ['--mode', 'rpc', '--no-extensions', '--no-skills', '--no-prompt-templates'];
    const env: Record<string, string | undefined> = {
      ...process.env,
      ...(this.connection.homePath ? { PI_CODING_AGENT_DIR: this.connection.homePath } : {}),
    };
    if (input) {
      if (input.nativeSessionId) args.push('--session', input.nativeSessionId);
      this.extensionDirectory = await mkdtemp(join(this.cwd, 'memoflow-pi-extension-'));
      const extension = join(this.extensionDirectory, PI_MCP_EXTENSION_FILENAME);
      await writeFile(extension, PI_MCP_EXTENSION_SOURCE, { mode: 0o600 });
      args.push('--extension', extension);
      Object.assign(env, { MEMOFLOW_RUNTIME_MODE: input.runtimeMode ?? 'approval-required' });
      const injection = piMcpInjection(input.mcp);
      args.push(...injection.args);
      Object.assign(env, injection.env);
    } else args.push('--no-session');
    this.transport = this.makeTransport({
      protocol: 'pi',
      executable: this.connection.executablePath,
      args,
      cwd: this.cwd,
      env,
    });
    this.transport.onFailure = handlers?.onFailure;
    this.transport.onNotification = handlers?.onNotification;
    const state = piStateSchema.parse(await this.transport.request('get_state', {}));
    if (input?.nativeSessionId && input.nativeSessionId !== state.sessionId)
      throw new LocalAgentError('LOCAL_AGENT_SESSION_UNAVAILABLE');
    const models = piModelsSchema.parse(
      await this.transport.request('get_available_models', {}),
    ).models;
    return { state, models, fingerprint };
  }

  setFailureHandler(handler: (error: LocalAgentError) => void): void {
    if (this.transport) this.transport.onFailure = handler;
  }

  setNotificationHandler(handler: (type: string, value: unknown) => void): void {
    if (this.transport) this.transport.onNotification = handler;
  }

  request(method: string, params: unknown): Promise<unknown> {    return this.transport!.request(method, params);
  }

  notify(method: string, value: unknown): void {
    this.transport?.notify(method, value);
  }

  async close(): Promise<void> {
    await this.transport?.close();
    if (this.extensionDirectory) {
      await rm(this.extensionDirectory, { recursive: true, force: true });
      this.extensionDirectory = undefined;
    }
  }
}
