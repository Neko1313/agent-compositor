import type { AgentCoreOptions } from "@agent-compositor/core";
import type { WireMessage } from "@agent-compositor/protocol";
import { textRows, type Row } from "./presentation.js";
import { literalApprovalRows, workflowApprovalArguments, workflowApprovalPreview } from "./workflow-approval.js";
type Request = Parameters<NonNullable<AgentCoreOptions["onApproval"]>>[0];
type Input = Extract<WireMessage, { type: "input" }>["data"];
export interface ApprovalChoice {
  allow: boolean;
  scope: "once" | "session" | "project";
}
const choices = [
  { key: "y", label: "Y allow once", allow: true, scope: "once" },
  { key: "a", label: "A allow for session", allow: true, scope: "session" },
  { key: "p", label: "P allow for project", allow: true, scope: "project" },
  { key: "n", label: "N deny · Esc", allow: false, scope: "once" },
] as const;
/** Keep identity and permission scopes visible while the full action scrolls. */
export class ApprovalDialog {
  scroll = 0;
  focus: number;
  private readonly choices: readonly (typeof choices)[number][];
  private hits = new Map<number, number>();
  private reviewedBody?: { columns: number; rows: Row[] };
  constructor(readonly request: Request, private readonly showArguments = false) {
    this.choices = request.onceOnly ? [choices[0], choices[3]] : choices;
    this.focus = this.choices.length - 1;
  }
  private details(columns: number): Row[] {
    if (this.reviewedBody?.columns === columns) return this.reviewedBody.rows;
    let lines: Row[] = [];
    if (Array.from(this.request.tool).length + 6 > columns)
      lines.push(
        ...textRows(`Tool name: ${this.request.tool}`, columns, "warning"),
      );
    if (this.request.review) {
      lines.push(
        ...literalApprovalRows(this.request.review.summary, columns),
        { text: "" },
        ...literalApprovalRows(this.request.review.document, columns),
      );
      this.reviewedBody = { columns, rows: lines };
      return lines;
    }
    const workflow = workflowApprovalPreview(this.request.tool, this.request.input);
    for (const { label, value } of workflow) lines.push(...textRows(`${label}: ${value}`, columns));
    for (const [name, value] of Object.entries(this.request.descriptor)) {
      if (name === "tool" || value === undefined) continue;
      lines.push(
        ...textRows(
          `${name}: ${typeof value === "string" ? value : name === "command" && Array.isArray(value) ? value.join(" ") : JSON.stringify(value)}`,
          columns,
        ),
      );
    }
    if (this.request.reason)
      lines.push(
        { text: "" },
        ...textRows(this.request.reason, columns, "warning"),
      );
    if (workflow.length) lines.push(...workflowApprovalArguments(this.request.input, columns));
    else if (this.showArguments && this.request.input !== undefined)
      lines = lines.concat(literalApprovalRows(`Arguments: ${JSON.stringify(this.request.input, null, 2)}`, columns));
    const rows = lines.length
      ? lines
      : [{ text: "No additional action details.", tone: "muted" as const }];
    if (workflow.length || this.showArguments) this.reviewedBody = { columns, rows };
    return rows;
  }
  rows(columns: number): Row[] {
    return [
      { text: `Tool: ${this.request.tool}`, bold: true, tone: "warning" },
      ...this.details(columns),
      ...this.choices.map((c) => ({ text: `[ ${c.label} ]` })),
    ];
  }
  interactiveRow(row: number) {
    return this.hits.has(row);
  }
  visible(columns: number, height: number): Row[] {
    const footer = this.choices.map((choice, index) => ({
      text: `${index === this.focus ? "›" : " "} [ ${choice.label} ]`,
      selected: index === this.focus,
      tone: choice.allow ? ("text" as const) : ("warning" as const),
    }));
    const body = this.details(columns);
    const room = Math.max(1, height - footer.length - 1);
    this.scroll = Math.max(
      0,
      Math.min(this.scroll, Math.max(0, body.length - room)),
    );
    const header: Row = {
      text: `Tool: ${this.request.tool}${body.length > room ? ` · ${this.scroll + 1}-${Math.min(body.length, this.scroll + room)}/${body.length}` : ""}`,
      bold: true,
      tone: "warning",
    };
    const result = [
      header,
      ...body.slice(this.scroll, this.scroll + room),
      ...footer,
    ];
    this.hits.clear();
    footer.forEach((_r, index) =>
      this.hits.set(1 + Math.min(body.length, room) + index, index),
    );
    return result.slice(0, height);
  }
  handle(input: Input): ApprovalChoice | undefined {
    if (input.kind === "mouse") {
      if (input.button === "wheel-up" || input.button === "wheel-down") {
        this.scroll += input.button === "wheel-up" ? -3 : 3;
        return;
      }
      if (input.action === "press" && input.button === "left") {
        const index = this.hits.get(input.row);
        if (index !== undefined) {
          this.focus = index;
          return this.choose(index);
        }
      }
      return;
    }
    if (input.kind === "text") {
      const index = this.choices.findIndex(
        (c) => c.key === input.text.toLowerCase(),
      );
      if (index >= 0) return this.choose(index);
      if (input.text === " ") return this.choose(this.focus);
      return;
    }
    if (input.kind !== "key") return;
    if (input.key === "escape") return this.choose(this.choices.length - 1);
    const index = this.choices.findIndex((c) => c.key === input.key.toLowerCase());
    if (index >= 0) return this.choose(index);
    if (input.key === "pageup" || input.key === "pagedown") {
      this.scroll += input.key === "pageup" ? -5 : 5;
      return;
    }
    if (input.key === "home") {
      this.scroll = 0;
      return;
    }
    if (input.key === "end") {
      this.scroll = Number.MAX_SAFE_INTEGER;
      return;
    }
    if (["up", "down", "tab"].includes(input.key)) {
      this.focus =
        (this.focus +
          (input.key === "up" || input.modifiers?.includes("shift") ? -1 : 1) +
          this.choices.length) %
        this.choices.length;
      return;
    }
    if (input.key === "enter" || input.key === "space")
      return this.choose(this.focus);
  }
  private choose(index: number): ApprovalChoice {
    const c = this.choices[index];
    return { allow: c.allow, scope: c.scope };
  }
}
