import type {
  AIChatPermissionMode,
  LocalAgentModelOptions,
  LocalAgentRequest,
} from '@memoflow/ai-contracts';
import type { NativeAgentAttachment } from './native-attachments';
import type { NativeAgentAdditionalContext } from './native-context';
import type { McpProviderSessionTools } from '../mcp/mcp-session';

/**
 * Public contract boundary for normalized native Agent events.
 *
 * These types were previously hosted by the Codex driver. They are shared by
 * the Codex, Claude, Pi and ACP adapters and by the platform runtime, so they
 * live here rather than inside any one provider. Moving them must not change
 * their shape: the runtime and UI contracts depend on the exact vocabulary.
 *
 * Native item identity. Providers that carry enough protocol information
 * preserve item order and phase; these are projected onto the public
 * `AssistantRuntimeItemView` by the runtime.
 */
export type NativeItemKind =
  | 'assistant_text'
  | 'reasoning_summary'
  | 'web_search'
  | 'mcp_tool'
  | 'command'
  | 'file_change'
  | 'tool'
  | 'unknown';
export type NativeItemPhase = 'commentary' | 'partial_answer' | 'final_answer' | 'unknown';
export type NativeItemStatus = 'running' | 'completed' | 'failed' | 'cancelled';
/** Bounded, sanitized detail; never provider arguments or result bodies. */
export type NativeItemDetail =
  | { kind: 'search'; query?: string; resultCount?: number; truncated?: boolean }
  | { kind: 'tool'; name: string; truncated?: boolean }
  | { kind: 'command'; command: string; truncated?: boolean }
  | { kind: 'file'; changeCount?: number; truncated?: boolean };
export interface NativeAgentItem {
  itemId: string;
  kind: NativeItemKind;
  phase: NativeItemPhase;
  status: NativeItemStatus;
  ordinal: number;
  turnId?: string;
  detail?: NativeItemDetail;
  /** Authoritative text at completion (agent message text or public reasoning summary). */
  text?: string;
}
export type NativeAgentEvent =
  | { type: 'session'; nativeSessionId: string; accountFingerprint: string }
  /** Legacy anonymous delta, still emitted by Claude/Pi/ACP drivers. */
  | { type: 'delta'; content: string }
  | { type: 'item.started'; item: NativeAgentItem }
  | {
      type: 'item.delta';
      itemId: string;
      kind: NativeItemKind;
      phase: NativeItemPhase;
      ordinal: number;
      delta: string;
      /** Distinguishes public reasoning summaries from reply text. */
      channel: 'text' | 'reasoning';
    }
  | { type: 'item.completed'; item: NativeAgentItem }
  | {
      type: 'activity';
      toolCallId: string;
      label: string;
      state: 'running' | 'completed' | 'failed' | 'denied';
      kind?: NativeItemKind;
      phase?: NativeItemPhase;
      ordinal?: number;
      detail?: NativeItemDetail;
    }
  | { type: 'request'; request: LocalAgentRequest }
  | {
      type: 'request_resolved';
      requestId: string;
      resolution: 'answered' | 'cancelled';
    }
  | { type: 'completed' }
  | { type: 'cancelled' };
export interface NativeAgentRunInput {
  runtimeMode?: AIChatPermissionMode;
  nativeSessionId?: string | null;
  accountFingerprint?: string | null;
  modelId: string;
  modelOptions?: LocalAgentModelOptions;
  content: string;
  /** Keyed provider context; Codex keeps it out of the user message and history. */
  additionalContext?: NativeAgentAdditionalContext;
  /** Host-only guard after native session setup, immediately before submitting a prompt. */
  beforePrompt?: () => Promise<void>;
  attachments?: readonly NativeAgentAttachment[];
  mcp?: { url: string; token: string; toolNames?: readonly string[] };
  sessionTools?: McpProviderSessionTools;
  signal?: AbortSignal;
}
