import React, { memo, useEffect, useReducer } from "react";
import { Box, Text, useInput, usePaste, useStdin, useApp, useIsScreenReaderEnabled } from "ink";
import chalk, { foregroundColorNames, type BackgroundColorName, type ForegroundColorName } from "chalk";
import { literalCellText } from "@agent-compositor/protocol";
import type { InputData } from "./keys.js";
import { mapInputs } from "./keys.js";
import type { RendererStore } from "./run.js";
import type { Segment, SurfaceGrid } from "./grid.js";
import type { StyledCell } from "./cell.js";
import type { SurfaceDecl } from "./state.js";

/** Ink Text props from a segment style. `inverse` is renderer-local (cursor). */
function blackInAnsi16(color:string|undefined):boolean {
  if(color==='black')return true;
  return !!color&&/^#[0-9a-f]{6}$/i.test(color)&&[1,3,5].every(i=>parseInt(color.slice(i,i+2),16)<128);
}
function styleProps(style: Omit<StyledCell, "ch">,lowColorLight:boolean) {
  const underlineBold=!!style.bold&&lowColorLight&&blackInAnsi16(style.fg);
  return {
    ...(style.fg ? { color: style.fg } : {}),
    ...(style.bg ? { backgroundColor: style.bg } : {}),
    ...(style.bold && !underlineBold ? { bold: true } : {}),
    ...(style.dim ? { dimColor: true } : {}),
    ...(style.italic ? { italic: true } : {}),
    ...(style.underline || underlineBold ? { underline: true } : {}),
    ...(style.inverse ? { inverse: true } : {}),
  };
}

const namedColors = new Set<string>(foregroundColorNames);

function paintColor(text: string, color: string, background: boolean): string {
  if (namedColors.has(color)) {
    if (!background) return chalk[color as ForegroundColorName](text);
    const key = `bg${color[0].toUpperCase()}${color.slice(1)}` as BackgroundColorName;
    return chalk[key](text);
  }
  if (color.startsWith("#")) return (background ? chalk.bgHex(color) : chalk.hex(color))(text);
  const rgb = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(color);
  if (rgb) {
    const [red, green, blue] = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
    return (background ? chalk.bgRgb(red, green, blue) : chalk.rgb(red, green, blue))(text);
  }
  const indexed = /^ansi256\(\s?(\d+)\s?\)$/.exec(color);
  if (!indexed) return text;
  const index = Number(indexed[1]);
  return (background ? chalk.bgAnsi256(index) : chalk.ansi256(index))(text);
}

function paintSegment({text, style}: Segment, lowColorLight: boolean, screenReader: boolean): string {
  let result = literalCellText(text);
  if (screenReader || chalk.level === 0) return result;
  const props = styleProps(style, lowColorLight);
  if (props.dimColor) result = chalk.dim(result);
  if (props.color) result = paintColor(result, props.color, false);
  if (props.backgroundColor) result = paintColor(result, props.backgroundColor, true);
  if (props.bold) result = chalk.bold(result);
  if (props.italic) result = chalk.italic(result);
  if (props.underline) result = chalk.underline(result);
  if (props.inverse) result = chalk.inverse(result);
  return result;
}

// The grid retains immutable segment arrays when rows move during scrolling.
// Key on the content so a row can reuse ANSI text at any screen coordinate.
const paintedRows = new WeakMap<readonly Segment[], { appearance: number; text: string }>();

const SegmentRow = memo(function SegmentRow({ segments, width, lowColorLight }: {
  segments: readonly Segment[]; width?: number; lowColorLight: boolean;
}) {
  const screenReader = useIsScreenReaderEnabled();
  const appearance = screenReader ? 0 : chalk.level * 2 + Number(lowColorLight);
  let row = paintedRows.get(segments);
  if (row?.appearance !== appearance) {
    row = { appearance, text: segments.map(segment => paintSegment(segment, lowColorLight, screenReader)).join("") };
    paintedRows.set(segments, row);
  }
  return (
    <Box height={1} width={width}>
      <Text wrap="truncate-end">{row.text}</Text>
    </Box>
  );
});

// The revision invalidates the body when protocol ops mutate the same grid instance.
const SurfaceRows = memo(function SurfaceRows({ grid, width, visibleRows, padding, lowColorLight }: {
  grid: SurfaceGrid; revision: number; width?: number; visibleRows: number; padding: number; lowColorLight: boolean;
}) {
  return <Box flexDirection="column" paddingX={padding}>
    {Array.from({ length: visibleRows }, (_, row) => (
      <SegmentRow key={row} segments={grid.renderSegments(row, grid.cursor)} width={width} lowColorLight={lowColorLight} />
    ))}
  </Box>;
});

function SurfaceView({
  decl,
  store,
  focused,
  width, height, drop, controls, chrome, hovered,
}: {
  decl: SurfaceDecl;
  store: RendererStore;
  focused: boolean;
  width?: number; height?: number; drop?: string; controls?: boolean; hovered?: boolean;
  chrome?: NonNullable<RendererStore["state"]["layout"]>["frames"][number]["chrome"];
}) {
  const grid = store.state.grid(decl.id);
  if (!grid) return null;
  const isBar = decl.kind === "status-bar";
  const showTitle = !isBar && Boolean(decl.title);
  const padding = isBar || decl.id === 'plugin-placement' ? 0 : 1;
  const rowWidth = width ? Math.max(1, width - (isBar ? 0 : 2 + padding * 2)) : undefined;
  // Keep clipped rows in the grid so a larger frame can reveal them without another message.
  const bodyHeight = height === undefined ? grid.height : Math.max(0, height - (isBar ? 0 : 2) - (showTitle ? 1 : 0));
  const visibleRows = Math.min(grid.height, bodyHeight);
  return (
    <Box
      flexDirection="column" width={width} height={height} overflow="hidden"
      borderStyle={isBar ? undefined : chrome?.borderStyle ?? "single"}
      borderColor={drop ? chrome?.warning ?? "yellow" : focused || hovered ? chrome?.accent ?? "cyan" : chrome?.border ?? "gray"}
    >
      {showTitle ? <Box height={1} flexDirection="row">
        <Box flexGrow={1} flexShrink={1} overflow="hidden"><Text {...styleProps({fg:focused || hovered ? chrome?.accent : chrome?.muted,bold:focused||hovered},store.lowColorLight)}
          backgroundColor={chrome?.titleBackground} wrap="truncate">{literalCellText(` ${drop ? `Drop ${drop === "center" ? "to swap" : drop} · ${decl.title}` : decl.title}`).padEnd(Math.max(0, (width ?? 0) - (controls ? 8 : 2)))}</Text></Box>
        {controls && (width ?? 0) >= 14 ? <Text color={focused ? chrome?.accent ?? "cyan" : chrome?.muted ?? "gray"}
          backgroundColor={chrome?.titleBackground}>{focused || hovered || chrome?.controls !== "focus" ? "[F][x]" : "      "}</Text> : null}
      </Box> : null}
      <SurfaceRows grid={grid} revision={grid.revision} width={rowWidth} visibleRows={visibleRows} padding={padding} lowColorLight={store.lowColorLight} />
    </Box>
  );
}

/**
 * The Ink application: subscribes to the store, draws all declared surfaces,
 * turns keystrokes into input data for the focused surface.
 */
export function RendererApp({
  store,
  onKey,
}: {
  store: RendererStore;
  onKey: (surface: string, data: InputData) => void;
}) {
  const [, bump] = useReducer((x: number) => x + 1, 0);
  const { suspendTerminal } = useApp();
  useEffect(() => { store.suspend = suspendTerminal; return () => { store.suspend = undefined; }; }, [store, suspendTerminal]);
  useEffect(() => store.subscribe(bump), [store]);

  const { isRawModeSupported } = useStdin();
  if (isRawModeSupported) {
    // conditional: useInput throws when stdin has no raw mode (pipes, CI)
    useInput((input, key) => {
      for(const data of mapInputs(input,key)){const surface=store.state.focused;if(surface)onKey(surface,data);}
    });
    usePaste(text=>{const surface=store.state.focused;if(surface)onKey(surface,{kind:"text",text,paste:true});});
  }

  const surfaces = store.state.surfaceList();
  const layout = store.state.layout;
  if (layout) return <Box position="relative" width={layout.width} height={layout.height}>
    {layout.frames.map(frame => {
      const decl = store.state.surfaces.get(frame.surface);
      return decl ? <Box key={frame.surface} position="absolute" marginLeft={frame.x} marginTop={frame.y} width={frame.width} height={frame.height}>
        <SurfaceView decl={decl} store={store} focused={store.state.focused === frame.surface} width={frame.width} height={frame.height} drop={frame.drop} controls={frame.controls} chrome={frame.chrome} hovered={frame.hovered} />
      </Box> : null;
    })}
  </Box>;
  return (
    <>
      {surfaces.map((decl) => (
        <SurfaceView
          key={decl.id}
          decl={decl}
          store={store}
          focused={store.state.focused === decl.id}
        />
      ))}
      {surfaces.length === 0 ? <Text dimColor>waiting for surfaces…</Text> : null}
    </>
  );
}
