// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import type {
  LocalAgentConnection,
  LocalAgentRequestResponse,
  LocalAgentStatus,
} from '@memoflow/ai-contracts';
import type { NativeAgentEvent, NativeAgentRunInput } from '../native-events';
import { AcpRegistryDriver } from '../provider-acp-registry/driver';
import { acpRegistryAdapter } from '../provider-acp-registry/adapter';
import { createClaudeDriver } from './claude/driver';
import { createCodexDriver } from './codex/driver';
import { createPiDriver } from './pi/driver';
import { customAcpLaunch } from './custom-acp/launch';

/**
 * The one place a driver is built from a saved connection.
 *
 * Port of T3 `apps/server/src/provider/builtInDrivers.ts`: each entry is a
 * `ProviderDriver` with `driverKind` and `create`, and the registry
 * (`provider-core/provider-registry.ts`) names which kinds a build ships. The
 * previous switch statement lived inside `LocalAgentRuntime.driver()`; keeping
 * it here lets the provider registry own the routing without the runtime
 * importing every driver.
 *
 * `custom-acp` is the user-added ACP Agent kind: its launch arguments and its
 * credential environment variable come from the saved connection, so one kind
 * serves any ACP Agent the user configures (T3's `acpRegistry` driver).
 */
/**
 * The one driver surface `LocalAgentRuntime` drives.
 *
 * Wider than the registry's `Driver` port (which only needs run/respond/close)
 * because discovery and cancellation are per-turn host concerns: `probe` reads a
 * catalog without sending a prompt, and `cancel` stops a live native turn.
 */
export interface LocalAgentDriverRuntime {
  probe(): Promise<LocalAgentStatus>;
  run(input: NativeAgentRunInput): AsyncIterable<NativeAgentEvent>;
  respond(requestId: string, response: LocalAgentRequestResponse['response']): boolean;
  cancel(): void;
  close(): Promise<void>;
}

export interface AgentDriverCreateInput {
  readonly connection: LocalAgentConnection;
  readonly cwd: string;
  /** Resolve a vault handle to a value only at the spawn edge; never persisted. */
  readonly resolveCredential?: (credentialRef: string) => Promise<string | null>;
  /** Test seam for the ACP transport. */
  readonly openStream?: import('../provider-acp/session-runtime').AcpStreamOpener;
}

export function createAgentDriver(
  input: AgentDriverCreateInput,
): LocalAgentDriverRuntime | undefined {
  const { connection, cwd, openStream } = input;
  switch (connection.driver) {
    case 'codex':
      return createCodexDriver(connection, cwd);
    case 'claude':
      return createClaudeDriver(connection, cwd);
    case 'pi':
      return createPiDriver(connection, cwd);
    case 'dsh':
    case 'antigravity':
      return new AcpRegistryDriver(connection, cwd, openStream);
    case 'custom-acp':
      return new AcpRegistryDriver(
        connection,
        cwd,
        openStream,
        customAcpLaunch(connection, input.resolveCredential),
      );
    default: {
      // Validated generic ACP providers (Gemini, OpenCode, Goose) keep their
      // registry metadata; an unlisted kind is unavailable rather than guessed.
      const adapter = acpRegistryAdapter(connection.driver);
      if (!adapter) return undefined;
      return new AcpRegistryDriver(connection, cwd, openStream);
    }
  }
}

/**
 * Build a driver or fail with the public unavailable failure.
 *
 * `resolveCredential` is intentionally optional: a host without a secret vault
 * still builds every driver, and only a custom Agent that declares a credential
 * environment variable needs one at spawn time.
 */
export function requireAgentDriver(input: AgentDriverCreateInput): LocalAgentDriverRuntime {
  const driver = createAgentDriver(input);
  if (!driver) {
    const error = new Error('The local Agent is unavailable. Check its native configuration.');
    error.name = 'LocalAgentError';
    throw error;
  }
  return driver;
}
