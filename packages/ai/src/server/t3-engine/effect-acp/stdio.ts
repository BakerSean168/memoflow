/**
 * Ported from pingdotgg/t3code at baseline 41f850fdd9ecfa85bd321955c8bf7ffa20e204c5:
 * packages/effect-acp/src/_internal/stdio.ts and packages/effect-acp/src/rpc.ts.
 *
 * MemoFlow's engine domain does not embed the Effect runtime or @effect/platform-node
 * (see THIRD_PARTY_NOTICES.md). The bounded stdio framing semantics are preserved
 * using Node streams and the official ACP SDK ndJsonStream codec.
 */
import { Readable, Writable } from 'node:stream';
import { ndJsonStream, type Stream } from '@agentclientprotocol/sdk';

/** Frame a JSONL byte stream pair as an ACP SDK stream. */
export function acpStdioStream(
  input: Readable,
  output: Writable,
): Stream {
  return ndJsonStream(
    Writable.toWeb(output) as WritableStream<Uint8Array>,
    Readable.toWeb(input) as ReadableStream<Uint8Array>,
  );
}

/** In-memory bidirectional ACP stream pair for deterministic tests. */
export function acpMemoryStreamPair(): { client: Stream; agent: Stream } {
  const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
  const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
  return {
    client: ndJsonStream(clientToAgent.writable, agentToClient.readable),
    agent: ndJsonStream(agentToClient.writable, clientToAgent.readable),
  };
}
