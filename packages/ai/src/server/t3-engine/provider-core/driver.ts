import type { LocalAgentRequestResponse } from '@memoflow/ai-contracts';
import type { NativeAgentEvent, NativeAgentRunInput } from '../native-events';

/** Slice 1 boundary: instance and bridge authorization remain with their existing owners.
 * No factory, routing, persistence or model loop belongs here.
 */
export type DriverEvent = NativeAgentEvent;
export interface Driver {
  run(input: NativeAgentRunInput): AsyncIterable<DriverEvent>;
  respond(requestId: string, response: LocalAgentRequestResponse['response']): boolean;
  close(): Promise<void>;
}

/** Project the existing normalized event stream without another execution path. */
export async function* driverEvents(
  events: AsyncIterable<NativeAgentEvent>,
): AsyncIterable<DriverEvent> {
  for await (const event of events) yield event;
}
