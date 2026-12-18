/**
 * Authorization-capable EventSource substitute (issue #1687, M1-A).
 *
 * The native `EventSource` cannot attach an `Authorization` header, so the
 * bundled client reads the notification SSE stream with `fetch` + a stream
 * reader and hands the bytes to the existing invalidation source through an
 * EventSource-shaped class. The Bearer token therefore never appears in the URL.
 */
import type { WebRuntime } from './runtime';

interface SseEventLike {
  data: string;
  lastEventId: string | null;
}

type NotificationListener = (event: SseEventLike) => void;

const RECONNECT_BASE_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Build an `EventSource`-compatible constructor bound to the current runtime so
 * `createNotificationSseInvalidationSource` can consume it unchanged.
 */
export function createAuthorizedEventSource(runtime: WebRuntime): new (url: string) => EventSource {
  class AuthorizedEventSource {
    private readonly listeners = new Set<NotificationListener>();
    private readonly controller = new AbortController();
    private closed = false;
    private attempt = 0;

    constructor(private readonly url: string) {
      void this.connect();
    }

    addEventListener(type: string, callback: NotificationListener): void {
      if (type === 'notification') this.listeners.add(callback);
    }

    removeEventListener(type: string, callback: NotificationListener): void {
      if (type === 'notification') this.listeners.delete(callback);
    }

    close(): void {
      this.closed = true;
      this.controller.abort();
      this.listeners.clear();
    }

    private emit(event: SseEventLike): void {
      for (const listener of this.listeners) listener(event);
    }

    private async connect(): Promise<void> {
      while (!this.closed) {
        try {
          const token = runtime.getToken();
          const response = await fetch(this.url, {
            method: 'GET',
            headers: {
              accept: 'text/event-stream',
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            credentials: 'omit',
            signal: this.controller.signal,
          });
          if (!response.ok || !response.body) {
            throw new Error(`SSE HTTP ${response.status}`);
          }
          this.attempt = 0;
          await this.pump(response.body);
        } catch {
          if (this.closed) return;
        }
        if (this.closed) return;
        this.attempt += 1;
        await delay(Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.attempt));
      }
    }

    private async pump(body: ReadableStream<Uint8Array>): Promise<void> {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        while (!this.closed) {
          const { done, value } = await reader.read();
          if (value) buffer += decoder.decode(value, { stream: !done });
          let boundary = buffer.search(/\r?\n\r?\n/);
          while (boundary !== -1) {
            const rawEvent = buffer.slice(0, boundary);
            const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)?.[0] ?? '\n\n';
            buffer = buffer.slice(boundary + separator.length);
            this.dispatchFrame(rawEvent);
            boundary = buffer.search(/\r?\n\r?\n/);
          }
          if (done) break;
        }
      } finally {
        reader.releaseLock();
      }
    }

    private dispatchFrame(rawEvent: string): void {
      let eventName = 'message';
      let lastEventId: string | null = null;
      const dataLines: string[] = [];
      for (const line of rawEvent.split(/\r?\n/)) {
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /, ''));
        } else if (line.startsWith('id:')) {
          lastEventId = line.slice(3).trim() || null;
        }
      }
      if (eventName !== 'notification') return;
      this.emit({ data: dataLines.join('\n'), lastEventId });
    }
  }

  return AuthorizedEventSource as unknown as new (url: string) => EventSource;
}
