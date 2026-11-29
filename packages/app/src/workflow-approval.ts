import { literalCellText } from '@agent-compositor/protocol';
import stringWidth from 'string-width';
import type { Row } from './presentation.js';

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const encode = (value: string) => value.replace(/[\s\S]/g, char =>
  '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));

/** Wrap literal review text without losing whitespace or interpreting terminal controls. */
export function literalApprovalRows(source: string, columns: number): Row[] {
  const rows: Row[] = [];
  const width = Math.max(1, columns);
  let text = '';
  let used = 0;
  const append = (segment: string, size: number) => {
    if (used + size > width) {
      rows.push({ text });
      text = '';
      used = 0;
    }
    text += segment;
    used += size;
  };
  for (const line of source.split(/\r?\n/)) {
    const visible = line.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, encode);
    for (const { segment } of graphemes.segment(visible)) {
      const displayWidth = stringWidth(segment);
      // The grid and terminal independently bound their scalar count and cell width.
      const size = Math.max(Array.from(segment).length, displayWidth);
      if (size <= width && displayWidth > 0) {
        append(segment, size);
      } else {
        for (const char of encode(segment)) append(char, 1);
      }
    }
    rows.push({ text });
    text = '';
    used = 0;
  }
  return rows;
}

export function workflowApprovalArguments(input: unknown, columns: number): Row[] {
  return literalApprovalRows('Arguments: ' + JSON.stringify(input), columns);
}

export function workflowApprovalPreview(tool: string, input: unknown): { label: string; value: string }[] {
  if (!input || typeof input !== 'object') return [];
  const background = tool === 'workflow_run' && 'action' in input && input.action === 'start';
  if ((tool === 'workflow' || background) && 'language' in input && input.language === 'javascript' &&
    'code' in input && typeof input.code === 'string') {
    const title = 'title' in input && typeof input.title === 'string' ? literalCellText(input.title.slice(0, 120)) : undefined;
    const dependencies = 'dependencies' in input && Array.isArray(input.dependencies) ? input.dependencies.length : 0;
    return [
      ...(title ? [{ label: 'Run', value: title }] : []),
      ...('resumeFromRunId' in input && typeof input.resumeFromRunId === 'string' ?
        [{ label: 'Source run', value: literalCellText(input.resumeFromRunId.slice(0, 64)) }] : []),
      { label: 'JavaScript workflow', value: `${input.code.length} characters · ${background ? 'background' : 'isolated script'}` },
      ...(dependencies ? [{ label: 'Dependencies', value: String(dependencies) }] : []),
    ];
  }
  if (tool !== 'workflow_run' || !('action' in input) || input.action !== 'start') return [];
  if ('script' in input && typeof input.script === 'string') {
    return [{ label: 'Workflow script', value: `${input.script.length} characters · literal stage declarations` }];
  }
  if (!('stages' in input) || !Array.isArray(input.stages)) return [];

  const phases = new Map<string, number>();
  let discoveryStages = 0;
  for (const stage of input.stages) {
    if (!stage || typeof stage !== 'object') continue;
    if (typeof stage.phase === 'string' && stage.phase.trim() && stage.phase.length <= 64) {
      phases.set(stage.phase, (phases.get(stage.phase) ?? 0) + 1);
    }
    if (stage.expand === true) discoveryStages++;
  }
  const groups = Array.from(phases, ([name, count]) => `${literalCellText(name)} (${count})`);
  return [
    ...(('title' in input && typeof input.title === 'string') ? [{ label: 'Run', value: literalCellText(input.title.slice(0, 120)) }] : []),
    { label: 'Planned stages', value: `${input.stages.length}${discoveryStages ? ` · ${discoveryStages} can add workers` : ''}` },
    ...(groups.length ? [{ label: 'Phases', value: groups.slice(0, 8).join(' · ') + (groups.length > 8 ? ` · +${groups.length - 8} more` : '') }] : []),
  ];
}
