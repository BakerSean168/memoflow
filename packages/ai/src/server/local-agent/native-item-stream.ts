import { randomUUID } from 'node:crypto';
import type { NativeAgentEvent, NativeAgentItem } from './native-events';
import { NativeEventQueue } from './native-event-queue';

/** Adapt providers without message IDs using local, per-run segment identities.
 * Unknown phases stay unknown; raw provider thinking must never enter this adapter.
 */
export class NativeItemStream extends NativeEventQueue {
  private ordinal = 0;
  private text?: NativeAgentItem;
  private readonly tools = new Map<string, NativeAgentItem>();

  override async *[Symbol.asyncIterator](): AsyncGenerator<NativeAgentEvent> {
    try {
      yield* super[Symbol.asyncIterator]();
    } catch (error) {
      // Match upstream terminalizeRunningCommandItems: settle items before failure.
      // Yield directly so a full bounded transport queue cannot drop settlement.
      if (this.text) {
        yield { type: 'item.completed', item: { ...this.text, status: 'failed' } };
        this.text = undefined;
      }
      for (const item of this.tools.values()) {
        if (item.status !== 'running') continue;
        item.status = 'failed';
        yield { type: 'item.completed', item: { ...item } };
      }
      throw error;
    }
  }

  finishText(status: NativeAgentItem['status'] = 'completed') {
    if (!this.text) return;
    super.push({ type: 'item.completed', item: { ...this.text, status } });
    this.text = undefined;
  }

  append(content: string, reasoning = false) {
    const kind = reasoning ? 'reasoning_summary' : 'assistant_text';
    if (this.text?.kind !== kind) this.finishText();
    if (!this.text) {
      this.text = {
        itemId: randomUUID(),
        kind,
        phase: 'unknown',
        status: 'running',
        ordinal: this.ordinal++,
        text: '',
      };
      super.push({ type: 'item.started', item: { ...this.text } });
    }
    this.text.text = ((this.text.text ?? '') + content).slice(0, 200_000);
    super.push({
      type: 'item.delta',
      itemId: this.text.itemId,
      kind,
      phase: 'unknown',
      ordinal: this.text.ordinal,
      delta: content,
      channel: reasoning ? 'reasoning' : 'text',
    });
  }

  override push(event: NativeAgentEvent) {
    if (event.type === 'delta') return this.append(event.content);
    if (event.type === 'activity') {
      this.finishText();
      let item = this.tools.get(event.toolCallId);
      if (!item) {
        item = {
          itemId: event.toolCallId,
          kind: 'tool',
          detail: { kind: 'tool', name: event.label },
          phase: 'unknown',
          status: 'running',
          ordinal: this.ordinal++,
        };
        this.tools.set(event.toolCallId, item);
        super.push({ type: 'item.started', item: { ...item } });
      }
      super.push({ ...event, kind: item.kind, phase: item.phase, ordinal: item.ordinal });
      if (event.state !== 'running') {
        item.status = event.state === 'denied' ? 'cancelled' : event.state;
        super.push({ type: 'item.completed', item: { ...item } });
      }
      return;
    }
    if (event.type === 'completed' || event.type === 'cancelled') {
      const status = event.type === 'cancelled' ? 'cancelled' : 'completed';
      this.finishText(status);
      for (const item of this.tools.values())
        if (item.status === 'running') {
          item.status = status === 'cancelled' ? 'cancelled' : 'failed';
          super.push({ type: 'item.completed', item: { ...item } });
        }
    }
    super.push(event);
  }
}
