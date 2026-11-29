import type { AgentCore, AgentCoreOptions, CoreHumanRequestContext } from '@agent-compositor/core';

interface TaskRequests {
  readonly id: string;
  readonly signal: AbortSignal;
  readonly pending: Set<() => void>;
}
type RequestKind = 'a question' | 'an approval' | 'a form';

/** Hold native dialogs until the user selects their task in the terminal. */
export class BackgroundTaskRequests {
  private readonly routes = new WeakMap<object, TaskRequests>();
  private readonly tasks = new Map<string, TaskRequests>();

  constructor(private readonly announce: (id: string, kind: RequestKind) => void) {}

  owner(core: AgentCore, lifetime: AbortSignal, context: CoreHumanRequestContext): ReturnType<NonNullable<AgentCoreOptions['onBackgroundHumanOwner']>> {
    if (context.root.host !== core.host || context.host !== core.host || context.backgroundHuman || context.signal.aborted) return;
    return ({ root, runId, kind, signal }) => {
      if (root !== context.root || kind !== 'task' || this.tasks.has(runId)) return;
      const controller = new AbortController();
      const routeSignal = AbortSignal.any([signal, root.signal, lifetime, controller.signal]);
      if (routeSignal.aborted) return;
      const route: TaskRequests = { id: runId, signal: routeSignal, pending: new Set() };
      const token = {};
      this.routes.set(token, route);
      this.tasks.set(runId, route);
      routeSignal.addEventListener('abort', () => {
        this.routes.delete(token);
        this.tasks.delete(runId);
      }, { once: true });
      return { token, close: () => controller.abort(Error('Background task ended')) };
    };
  }

  pending(id: string): number {
    return this.tasks.get(id)?.pending.size ?? 0;
  }

  review(id: string): boolean {
    const next = this.tasks.get(id)?.pending.values().next().value;
    if (!next) return false;
    next();
    return true;
  }

  async request<T>(context: CoreHumanRequestContext, kind: RequestKind, open: (signal: AbortSignal) => Promise<T>, cancelled: () => T): Promise<T> {
    const route = context.backgroundHuman && this.routes.get(context.backgroundHuman);
    if (!route || route.pending.size >= 32) return cancelled();
    const signal = AbortSignal.any([context.signal, route.signal]);
    if (signal.aborted) return cancelled();
    return new Promise<T>((resolve, reject) => {
      const remove = () => {
        route.pending.delete(start);
        signal.removeEventListener('abort', abort);
      };
      const abort = () => {
        remove();
        try { resolve(cancelled()); } catch (error) { reject(error); }
      };
      const start = () => {
        remove();
        // Once opened, the controller owns cancellation through the same signal.
        void (async () => open(signal))().then(resolve, reject);
      };
      route.pending.add(start);
      signal.addEventListener('abort', abort, { once: true });
      if (route.pending.size === 1) this.announce(route.id, kind);
    });
  }
}
