import type {
  CaptureSummary,
  Draft,
  GroupPayload,
  GroupPreview,
  PageDraft,
  UrlNotice,
} from './capture.js';

export interface ErrorReply {
  kind: 'error';
  requestId: string;
  code: string;
  hint: string;
  retryable: boolean;
  phase?: string;
}
export interface ReceiptReply {
  kind: 'receipt';
  requestId: string;
  key: string;
  data: Record<string, unknown> | null;
  link: string | null;
}
export type Reply =
  | { kind: 'ticket'; requestId: string; ticket: string }
  | { kind: 'session'; requestId: string; session: string }
  | {
      kind: 'index';
      requestId: string;
      items: CaptureSummary[];
      knowledge: string[];
    }
  | ReceiptReply
  | { kind: 'disconnected'; requestId: string }
  | ErrorReply;
export interface ExtensionRequest {
  client: string;
  requestId: string;
  version: number;
  profile: string;
  method: string;
  session?: string;
  ticket?: string;
  key?: string;
  data?: Record<string, unknown>;
  fault?: string;
}
export interface PreviewState {
  connection:
    | 'idle'
    | 'connected'
    | 'locked'
    | 'denied'
    | 'stopped'
    | 'incompatible'
    | 'interrupted';
  busy: boolean;
  notice: string;
  error: ErrorReply | null;
  targetProfile: string;
  draft: Draft | null;
  urlNotice: UrlNotice | null;
  fields: Array<{ key: string; label: string; value: string | string[] }>;
  items: CaptureSummary[];
  knowledge: string[];
  submitted: {
    key: string;
    data: Record<string, unknown>;
    status: string;
    link?: string | null;
  } | null;
  needsReconfirm: boolean;
  canceled: boolean;
  restrictedReason: string;
  groupSubmitted: { key: string; data: GroupPayload; status: string; link?: string | null } | null;
  groupReceipt: { key: string; data: GroupPayload; link: string | null } | null;
  groupError: ErrorReply | null;
}
export interface PreviewController {
  state: PreviewState;
  connect(): Promise<boolean>;
  refresh(): Promise<boolean>;
  setProfile(profile: string): Promise<boolean>;
  updateDraft(patch: Partial<Draft>): boolean;
  clearAttempt(): boolean;
  save(): Promise<boolean>;
  retry(): Promise<boolean>;
  disconnect(): Promise<boolean>;
  cancel(): boolean;
  simulateFault(fault: 'locked' | 'denied'): Promise<boolean>;
  getCapture(key: string): Promise<{
    ok: boolean;
    data?: Record<string, unknown>;
    link?: string | null;
    error?: ErrorReply | null;
  }>;
  saveGroup(groupDraft: { name: string; project: string; pages: PageDraft[] }): Promise<boolean>;
  retryGroup(): Promise<boolean>;
  isConnected(): boolean;
}
export const faults: Record<string, string>;
export function failure(requestId: string, code: string, hint?: string): ErrorReply;
export function isReply(value: unknown, requestId: string): value is Reply;
export function createTransport(options?: { fetchImpl?: typeof fetch; timeoutMs?: number }): {
  send(request: ExtensionRequest): Promise<Reply>;
};
export function sameData(left: unknown, right: unknown): boolean;
export function createPreviewController(options: {
  send(request: ExtensionRequest): Promise<Reply>;
  initialDraft?: Draft | null;
  restrictedReason?: string;
  targetProfile?: string;
  clientId?: string;
  onChange?: (state: PreviewState) => void;
}): PreviewController;
export type { GroupPreview };
