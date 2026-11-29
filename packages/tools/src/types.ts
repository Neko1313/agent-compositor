import type { ToolCallDescriptor } from "@agent-compositor/permissions";

export interface ToolProgress {
  progress: number;
  total?: number;
  message?: string;
}

/** The $ API handle every tool receives. Wired by the loop to the hooks
 *  dispatcher: plugins see these as service.* events and can intercept. */
export interface ToolContext {
  homeDir?:string;
  workspaceRoots?:()=>import("./workspace.js").WorkspaceEntry[];
  resolvePath?:(value:string,options?:{missing?:boolean;directory?:boolean})=>Promise<string>;
  settings?: (name: string) => Promise<any>;
  stateDir?: string;
  sessionId?: string;
  /** Host lifetime for reusable workspace resources. Revoked when the Core closes or invalidates its workspace composition. */
  workspaceLifetime?: AbortSignal;
  /** Present for a model tool call in its active turn. */
  modelTurnId?: string;
  /** Transient progress for this active model tool call. */
  reportProgress?(progress: ToolProgress): void;
  env?: Record<string, string>;
  fetch?: typeof fetch;
  request<T = unknown>(service: string, payload: unknown): Promise<T>;
  /** session-scoped undo log; resolvers for fs ops append inverse entries */
  undo: UndoStore;
  cwd: string;
  signal: AbortSignal;
}

export interface UndoEntry {
  tool: string;
  path: string;
  /** inverse operation payload, consumed by tools.applyUndo */
  inverse: unknown;
  at: number;
}

export class UndoStore {
  private entries: UndoEntry[] = [];
  push(entry: Omit<UndoEntry, "at">, now: () => number = Date.now): void {
    this.entries.push({ ...entry, at: now() });
  }
  pop(): UndoEntry | undefined {
    return this.entries.pop();
  }
  get size(): number {
    return this.entries.length;
  }
}

/** Exact private review presented before a tool is allowed to execute. */
export interface ToolApprovalReview {
  summary: string;
  document: string;
}

export interface ToolSpec<Args = unknown, Result = unknown> {
  name: string;
  description: string;
  /** Withhold this tool from agents delegated by the current Core. */
  mainOnly?: true;
  /** On-demand guidance, not part of the repeated model schema. */
  usage?: import("./guidance.js").ToolUsage;
  /** Opt in finite, read-only observations to repeated-result recovery. Omit for polling or effects. */
  loopGuard?: 'query';
  /** JSON-schema-ish shape for the model; loose by design (renderers display it) */
  parameters: Record<string, unknown>;
  /** Pure synchronous argument check, before descriptor/policy/execution. No effects or mutation. */
  validate?(args: Args): string | undefined;
  /** Require direct, one-time human approval while preserving a policy deny. */
  requiresManualApproval?(args: Args): boolean;
  /** Build a private document from effective arguments. Always requires one-time human approval. */
  approvalReview?(args: Args): ToolApprovalReview;
  /** reduce a call to what permission rules match on */
  describe(args: Args): ToolCallDescriptor;
  execute(ctx: ToolContext, args: Args): Promise<ToolResult<Result>>;
}

/** Discriminated tool results — errors are VALUES (fail-operational loop).
 * Optional modelText presents successful data to the model; data remains the
 * structured result for callers/UI. Core bounds and journals the presentation.
 */
export type ToolResult<T> =
  | { ok: true; data: T; modelText?: string; images?: import('./tool-image.js').ToolImage[] }
  | { ok: false; error: string; denied?: boolean };
