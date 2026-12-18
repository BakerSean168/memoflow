// Ported from pingdotgg/t3code (MIT) at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5; upstream path recorded in THIRD_PARTY_NOTICES.md.
import type { LocalAgentRequestResponse, LocalAgentStatus } from '@memoflow/ai-contracts';
import type { NativeAgentEvent, NativeAgentRunInput } from '../native-events';

/** The one driver surface `LocalAgentRuntime` probes and drives. */
export interface Driver {
  probe(): Promise<LocalAgentStatus>;
  run(input: NativeAgentRunInput): AsyncIterable<NativeAgentEvent>;
  respond(requestId: string, response: LocalAgentRequestResponse['response']): boolean;
  cancel(): void;
  close(): Promise<void>;
}
