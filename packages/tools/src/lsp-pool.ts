import type { LspConnection } from './lsp-transport.js';

const maxProcesses = 4;
const maxPendingPerServer = 16;
const idleMs = 60_000;

interface ServerSlot {
  connection?: LspConnection;
  capabilities?: Record<string, unknown>;
  version: number;
  crashes: number;
  tail: Promise<void>;
  users: number;
  timer?: ReturnType<typeof setTimeout>;
  dispose(): void;
}

function waitForTurn(previous: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void previous.then(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    });
  });
}

/** Cache one connection per server and workspace, owned by the calling Core. */
export class LspPool {
  private readonly byScope = new WeakMap<AbortSignal, Map<string, ServerSlot>>();
  private readonly resident = new Set<ServerSlot>();

  async acquire(scope: AbortSignal | undefined, key: string, signal: AbortSignal) {
    signal.throwIfAborted();
    scope?.throwIfAborted();
    let entries = scope && this.byScope.get(scope);
    if (scope && !entries) {
      entries = new Map();
      this.byScope.set(scope, entries);
    }
    let slot = entries?.get(key);
    if (!slot) {
      if (this.resident.size >= maxProcesses) {
        const idle = [...this.resident].find(entry => entry.users === 0);
        if (!idle) throw Error('All language server slots are busy.');
        idle.dispose();
      }
      const created: ServerSlot = {
        version: 0, crashes: 0, tail: Promise.resolve(), users: 0,
        dispose: () => {
          if (!this.resident.delete(created)) return;
          clearTimeout(created.timer);
          scope?.removeEventListener('abort', created.dispose);
          entries?.delete(key);
          created.connection?.close();
        },
      };
      scope?.addEventListener('abort', created.dispose, { once: true });
      this.resident.add(created);
      entries?.set(key, created);
      slot = created;
    }
    if (slot.users >= maxPendingPerServer) throw Error('Too many requests for this language server.');
    clearTimeout(slot.timer);
    slot.users++;
    const previous = slot.tail;
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    slot.tail = previous.then(() => done);
    const acquired = slot;
    const release = () => {
      finish();
      if (--acquired.users || !this.resident.has(acquired)) return;
      if (!scope) acquired.dispose();
      else acquired.timer = setTimeout(acquired.dispose, idleMs).unref();
    };
    try {
      await waitForTurn(previous, signal);
      signal.throwIfAborted();
      scope?.throwIfAborted();
      return { slot: acquired, release };
    } catch (error) {
      release();
      throw error;
    }
  }
}
