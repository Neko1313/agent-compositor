import type { DeclareMessage, WireMessage } from "./messages.js";
import { SurfaceGrid } from "./grid.js";

export type SurfaceDecl = DeclareMessage["surfaces"][number];
type Layout = Extract<WireMessage, { type: 'layout' }>;
type Chrome = Layout['frames'][number]['chrome'];

function equalChrome(a: Chrome, b: Chrome): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.border === b.border && a.accent === b.accent && a.text === b.text &&
    a.muted === b.muted && a.titleBackground === b.titleBackground && a.warning === b.warning &&
    a.borderStyle === b.borderStyle && a.controls === b.controls;
}

function equalLayout(a: Layout | undefined, b: Layout): boolean {
  if (a === b) return true;
  if (!a || a.width !== b.width || a.height !== b.height || a.frames.length !== b.frames.length) return false;
  for (let i = 0; i < a.frames.length; i++) {
    const x = a.frames[i], y = b.frames[i];
    if (x.surface !== y.surface || x.x !== y.x || x.y !== y.y || x.width !== y.width || x.height !== y.height ||
        x.controls !== y.controls || x.hovered !== y.hovered || x.drop !== y.drop || !equalChrome(x.chrome, y.chrome)) return false;
  }
  return true;
}

function equalDeclaration(a: SurfaceDecl | undefined, b: SurfaceDecl): boolean {
  return a === b || !!a && a.id === b.id && a.kind === b.kind && a.site === b.site && a.title === b.title && a.placement === b.placement;
}

/**
 * Renderer-side visual state: declared surfaces, their grids, focus.
 * Pure — no Ink, no I/O. The view subscribes; input is routed by whoever
 * owns the state. The acceptance test from the design docs applies:
 * this state machine plus any other renderer on the same event log must
 * produce identical user-visible output.
 */
export class RendererState {
  constructor(public nativeImages = false) {}
  /** Dirty channels let pixel clients animate without repainting text. */
  textChanged=false;
  rasterChanged=false;
  readonly rasters = new Map<string, NonNullable<Extract<WireMessage, { type: "render" }>["raster"]>>();
  readonly surfaces = new Map<string, SurfaceDecl>();
  readonly grids = new Map<string, SurfaceGrid>();
  focused: string | undefined;
  layout?: Layout;

  /** Apply one wire message. Returns true when the visual state changed. */
  apply(msg: WireMessage): boolean {
    this.textChanged=false;this.rasterChanged=false;
    switch (msg.type) {
      case "layout": {
        if (equalLayout(this.layout, msg)) return false;
        this.layout = msg;
        return this.textChanged = true;
      }
      case "declare": {
        let changed=false;
        for (const decl of msg.surfaces) {
          if (!equalDeclaration(this.surfaces.get(decl.id), decl)) { this.surfaces.set(decl.id, decl); changed = true; }
          if (!this.grids.has(decl.id)) this.grids.set(decl.id, new SurfaceGrid());
        }
        if (!this.focused && msg.surfaces.length > 0) this.focused = msg.surfaces[0].id;
        return this.textChanged=changed;
      }
      case "render": {
        const grid = this.grids.get(msg.surface) ?? this.createImplicit(msg.surface);
        if (msg.mode === "full" && msg.grid) {
          const previous = this.rasters.get(msg.surface);
          const next = this.nativeImages ? msg.raster : undefined;
          if (next) this.rasters.set(msg.surface, next);
          else this.rasters.delete(msg.surface);
          const changed=grid.applyFull(msg.grid, next)||(msg.focused===true&&this.focused!==msg.surface);
          if(msg.focused)this.focused=msg.surface;
          this.rasterChanged=previous!==next&&(!previous||!next||previous.width!==next.width||previous.height!==next.height||previous.rgba!==next.rgba||previous.column!==next.column||previous.row!==next.row||previous.columns!==next.columns||previous.rows!==next.rows||previous.alt!==next.alt);
          this.textChanged=changed;
          return changed||this.rasterChanged;
        }
        if (msg.mode === "diff" && msg.ops) {
          grid.applyOps(msg.ops);
          if (msg.focused) this.focused = msg.surface;
          return this.textChanged=msg.flush; // batch: repaint only on flush
        }
        return false;
      }
      case "focus":
        if (this.focused!==msg.surface&&(this.surfaces.has(msg.surface) || this.grids.has(msg.surface))) {
          this.focused = msg.surface;
          return this.textChanged=true;
        }
        return false;
      case "invalidate":
        return false; // we repaint panes wholesale; regions are a hint we ignore
      default:
        return false; // hello/hello-ack/input/bye: protocol flow, not visual state
    }
  }

  /** Rendering to an undeclared surface creates an implicit pane (lenient). */
  private createImplicit(id: string): SurfaceGrid {
    this.surfaces.set(id, { id, kind: "pane", title: id });
    const grid = new SurfaceGrid();
    this.grids.set(id, grid);
    return grid;
  }

  /** Declared order — the layout order. */
  surfaceList(): SurfaceDecl[] {
    return [...this.surfaces.values()];
  }

  grid(id: string): SurfaceGrid | undefined {
    return this.grids.get(id);
  }
}
