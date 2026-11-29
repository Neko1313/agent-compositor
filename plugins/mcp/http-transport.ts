import { setTimeout as delay } from 'node:timers/promises';

const maxMessageBytes = 2_000_000;
const maxResumeAttempts = 3;
const resumeDelayMs = 100;
const maxResumeDelayMs = 1_000;
const cleanupDeadlineMs = 1_000;
const acceptedResponses = 'application/json, text/event-stream';
type Message = Record<string, unknown>;
type Receive = (message: unknown, requestId: number | undefined) => boolean;
interface StreamCursor { id?: string; retryMs?: number }

const mediaType = (response: Response) => response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();

function parseMessage(text: string): unknown {
  try { return JSON.parse(text); }
  catch { throw Error('MCP HTTP returned invalid JSON'); }
}

async function consumeBody(
  response: Response, receive: (message: unknown) => boolean, cursor: StreamCursor, endpoint?: (value: string) => void,
): Promise<boolean> {
  const type = mediaType(response);
  if (!response.body || (type !== 'application/json' && type !== 'text/event-stream')) {
    throw Error('MCP HTTP expected JSON or an event stream');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lines: string[] = [];
  let size = 0;
  let eventId: string | undefined;
  let eventType = '';
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try { chunk = await reader.read(); }
      catch {
        if (type === 'text/event-stream') return false;
        throw Error('MCP HTTP response interrupted');
      }
      const { value, done } = chunk;
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (type === 'application/json') {
        size += value?.byteLength ?? 0;
        if (size > maxMessageBytes) throw Error('MCP HTTP message exceeds limit');
        if (done) return receive(parseMessage(buffer));
        continue;
      }
      let end: number;
      while ((end = buffer.search(/[\r\n]/)) >= 0) {
        if (!done && buffer[end] === '\r' && end === buffer.length - 1) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + (buffer.startsWith('\r\n', end) ? 2 : 1));
        if (line.length > maxMessageBytes) throw Error('MCP HTTP event exceeds limit');
        if (line === '') {
          const repeated = eventId !== undefined && eventId !== '' && eventId === cursor.id;
          const data = lines.join('\n');
          if (eventType === 'endpoint' && endpoint) endpoint(data);
          if (!repeated && data && (!eventType || eventType === 'message') && receive(parseMessage(data))) return true;
          if (eventId !== undefined) cursor.id = eventId || undefined;
          eventId = undefined;
          eventType = '';
          lines = [];
          size = 0;
        } else {
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'id' && /^[\x21-\x7e]{0,1024}$/.test(value)) eventId = value;
          if (field === 'event') eventType = value;
          if (field === 'retry' && /^[0-9]+$/.test(value)) {
            cursor.retryMs = Math.max(resumeDelayMs, Math.min(maxResumeDelayMs, Number(value)));
          }
          if (field === 'data') {
            size += value.length + 1;
            if (size > maxMessageBytes) throw Error('MCP HTTP event exceeds limit');
            lines.push(value);
          }
        }
      }
      if (buffer.length > maxMessageBytes) throw Error('MCP HTTP event exceeds limit');
      if (done) return false;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export class McpHttpTransport {
  readonly mode: 'http' | 'sse';
  private readonly controller = new AbortController();
  private readonly requests = new Set<number>();
  private readonly endpoint: string;
  private readonly customHeaders?: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly fetcher: typeof fetch;
  private session?: string;
  private protocolVersion?: string;
  private legacyEndpoint?: string;
  private legacyReady?: Promise<void>;
  private readonly onDisconnect: (reason: string) => void;

  constructor(mode: 'http' | 'sse', endpoint: string, timeoutMs: number, onDisconnect: (reason: string) => void,
    customHeaders?: Record<string, string>, fetcher: typeof fetch = globalThis.fetch) {
    this.mode = mode;
    this.endpoint = endpoint;
    this.customHeaders = customHeaders;
    this.timeoutMs = timeoutMs;
    this.onDisconnect = onDisconnect;
    this.fetcher = fetcher;
  }

  private async fetch(method: string, signal: AbortSignal, message?: Message, lastEventId?: string): Promise<Response> {
    const headers = new Headers(this.customHeaders);
    headers.set('accept', method === 'GET' ? 'text/event-stream' : acceptedResponses);
    if (message) headers.set('content-type', 'application/json');
    if (this.session) headers.set('mcp-session-id', this.session);
    if (this.protocolVersion) headers.set('mcp-protocol-version', this.protocolVersion);
    if (lastEventId) headers.set('last-event-id', lastEventId);
    const destination = method === 'POST' && this.mode === 'sse' ? this.legacyEndpoint! : this.endpoint;
    try {
      return await this.fetcher(destination, {
        method, headers, signal, redirect: 'manual', credentials: 'omit', cache: 'no-store',
        ...(message ? { body: JSON.stringify(message) } : {}),
      });
    } catch { throw Error('MCP HTTP connection failed'); }
  }

  private openLegacy(receive: Receive): Promise<void> {
    return new Promise((resolve, reject) => {
      const publishEndpoint = (value: string) => {
        if (this.legacyEndpoint) throw Error('MCP SSE sent more than one POST endpoint');
        let destination: URL | undefined;
        if (value && value.length <= 8192 && !/[\p{Cc}\s]/u.test(value)) {
          try { destination = new URL(value, this.endpoint); } catch { /* Invalid target. */ }
        }
        const source = new URL(this.endpoint);
        if (!destination || destination.origin !== source.origin || destination.protocol !== source.protocol ||
            destination.username || destination.password || destination.hash) {
          throw Error('MCP SSE supplied an invalid or cross-origin POST endpoint');
        }
        this.legacyEndpoint = destination.href;
        resolve();
      };
      const listen = async () => {
        const response = await this.fetch('GET', this.controller.signal);
        try {
          if (!response.ok) throw Error(this.statusError(response.status));
          if (mediaType(response) !== 'text/event-stream') throw Error('MCP SSE expected an event stream');
          await consumeBody(response, message => {
            if (!this.legacyEndpoint) throw Error('MCP SSE sent a message before its POST endpoint');
            receive(message, undefined);
            return false;
          }, {}, publishEndpoint);
          throw Error(this.legacyEndpoint ? 'MCP SSE event stream closed' : 'MCP SSE closed before sending a POST endpoint');
        } finally { void response.body?.cancel().catch(() => {}); }
      };
      void listen().catch(error => {
        reject(error);
        if (this.legacyEndpoint && !this.controller.signal.aborted) this.onDisconnect(error.message);
      });
    });
  }

  private async resume(cursor: StreamCursor, receive: (message: unknown) => boolean): Promise<boolean> {
    const signal = this.controller.signal;
    for (let attempt = 0; cursor.id && attempt < maxResumeAttempts; attempt++) {
      await delay(cursor.retryMs ?? resumeDelayMs * 2 ** attempt, undefined, { signal });
      const response = await this.fetch('GET', signal, undefined, cursor.id).catch(error => {
        signal.throwIfAborted();
        if (error.message === 'MCP HTTP connection failed') return undefined;
        throw error;
      });
      if (!response) continue;
      try {
        if (response.status >= 500) continue;
        if (!response.ok) throw Error(this.statusError(response.status));
        if (mediaType(response) !== 'text/event-stream') throw Error('MCP HTTP resume expected an event stream');
        if (await consumeBody(response, receive, cursor)) return true;
      } finally { void response.body?.cancel().catch(() => {}); }
    }
    return false;
  }

  async post(message: Message, requestId: number | undefined, receive: Receive): Promise<void> {
    if (this.mode === 'sse') {
      await (this.legacyReady ??= this.openLegacy(receive));
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(this.timeoutMs)]);
      const response = await this.fetch('POST', signal, message);
      void response.body?.cancel().catch(() => {});
      if (!response.ok) throw Error(this.statusError(response.status));
      return;
    }
    const initializing = message.method === 'initialize';
    if (requestId !== undefined && !initializing) this.requests.add(requestId);
    let response: Response | undefined;
    let settled = false;
    try {
      const signal = requestId === undefined
        ? AbortSignal.any([this.controller.signal, AbortSignal.timeout(this.timeoutMs)]) : this.controller.signal;
      response = await this.fetch('POST', signal, message);
      if (!response.ok) throw Error(this.statusError(response.status));
      if (initializing) {
        const session = response.headers.get('mcp-session-id');
        if (session !== null && !/^[\x21-\x7e]{1,4096}$/.test(session)) throw Error('MCP HTTP returned an invalid session ID');
        this.session = session ?? undefined;
      }
      if (requestId === undefined) {
        if (response.status !== 202 && response.status !== 204) throw Error('MCP HTTP expected an empty acknowledgment');
        return;
      }
      const cursor: StreamCursor = {};
      const accept = (message: unknown) => receive(message, requestId);
      settled = await consumeBody(response, accept, cursor) || await this.resume(cursor, accept);
      if (!settled) throw Error('MCP HTTP closed without the expected JSON-RPC response');
    } finally {
      if (requestId !== undefined && settled) this.requests.delete(requestId);
      void response?.body?.cancel().catch(() => {});
    }
  }

  configure(protocolVersion: unknown): void {
    if (this.mode === 'sse') {
      if (protocolVersion !== '2024-11-05') throw Error('MCP SSE server negotiated an unsupported protocol version');
      return;
    }
    if (protocolVersion !== '2025-03-26' && protocolVersion !== '2025-06-18' && protocolVersion !== '2025-11-25') {
      throw Error('MCP HTTP server negotiated an unsupported protocol version');
    }
    this.protocolVersion = protocolVersion;
  }

  async listen(receive: Receive, expire: (reason: string) => void): Promise<void> {
    if (!this.session) return;
    let response: Response | undefined;
    try {
      response = await this.fetch('GET', this.controller.signal);
      if (response.status === 404) expire(this.statusError(404));
      if (!response.ok || mediaType(response) !== 'text/event-stream') return;
      const cursor: StreamCursor = {};
      const accept = (message: unknown) => receive(message, undefined);
      await consumeBody(response, accept, cursor);
      await this.resume(cursor, accept);
    } catch (error) {
      if (error instanceof Error && error.message.includes('session expired')) expire(error.message);
      // Listening is optional. Request-specific streams still work.
    }
    finally { void response?.body?.cancel().catch(() => {}); }
  }

  private statusError(status: number): string {
    return status === 404 && this.session ? 'MCP HTTP session expired; retry with a new call' : `MCP HTTP request failed (${status})`;
  }

  async close(remote: boolean): Promise<void> {
    if (this.controller.signal.aborted) return;
    const requests = [...this.requests];
    this.requests.clear();
    this.controller.abort();
    if (!remote || this.mode === 'sse') return;
    const signal = AbortSignal.timeout(cleanupDeadlineMs);
    const cleanup = async (method: string, message?: Message) => {
      try {
        const response = await this.fetch(method, signal, message);
        void response.body?.cancel().catch(() => {});
      } catch { /* The endpoint can go away before cleanup. */ }
    };
    await Promise.all(requests.map(requestId => cleanup('POST', {
      jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId, reason: 'MCP client closed' },
    })));
    if (this.session) await cleanup('DELETE');
  }
}
