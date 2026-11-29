import * as path from "node:path";
import type { ToolContext, ToolResult, ToolSpec } from "../types.js";
import { fileResult } from '../file-result.js';
import {encodeEditAnchor} from '../edit-ref.js';
import {decodeReadCursor,encodeReadCursor,readHash,readPageEnd} from '../read-cursor.js';
import {notebookImageFormat, notebookPageSize, type NotebookReadFormat, type NotebookWindow} from '../notebook.js';
import { validateToolImages, type ImageFileDescription, type ToolImage } from '../tool-image.js';

const unsafeReadText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]|\r(?!\n)/u;

export interface ReadArgs {
  path: string;
  offset?: number;
  limit?: number;
  maxChars?: number;
  cursor?: string;
  format?: 'text' | 'image' | NotebookReadFormat | typeof notebookImageFormat;
  output?: number;
}

export interface ReadOutcome {
  content: string;
  totalLines: number;
  edit?:{path:string;expectedHash:string;range:{start:number;end:number};strict:boolean};
  editRef?:string;
  truncated: boolean;
  nextOffset?:number;
  nextCursor?:string;
  notebook?: NotebookWindow;
  image?: ImageFileDescription | { cell: number; output: number; mimeType: ToolImage['mimeType'] };
}

function readArguments(args:ReadArgs){
  if(!args||typeof args!=='object'||Array.isArray(args)||typeof args.path!=='string'||!args.path)throw Error('read.path must be a nonempty string.');
  if(args.offset!==undefined&&(!Number.isInteger(args.offset)||args.offset<1))throw Error('read.offset must be a positive integer using 1-based lines; omit it or use 1 for the first line.');
  if(args.limit!==undefined&&(!Number.isInteger(args.limit)||args.limit<1||args.limit>10000))throw Error('read.limit must be an integer from 1 to 10000 lines.');
  if(args.maxChars!==undefined&&(!Number.isInteger(args.maxChars)||args.maxChars<1||args.maxChars>16000))throw Error('read.maxChars must be an integer from 1 to 16000 Unicode characters.');
  if (args.format !== undefined && args.format !== 'text' && args.format !== 'image' && args.format !== 'notebook' && args.format !== 'notebook-outputs' && args.format !== notebookImageFormat) {
    throw Error('read.format must be "text", "image", "notebook", "notebook-outputs", or "notebook-image".');
  }
  if (args.format === 'image' && (args.offset !== undefined || args.limit !== undefined || args.cursor !== undefined || args.maxChars !== undefined)) {
    throw Error('Use path and format "image" to read a whole PNG or JPEG.');
  }
  if (args.format === notebookImageFormat) {
    if (args.cursor !== undefined || args.maxChars !== undefined || args.limit !== undefined) throw Error('Use offset and output to select one stored image.');
    if (args.output !== undefined && (!Number.isSafeInteger(args.output) || args.output < 1)) throw Error('read.output must be a 1-based output number.');
  } else if (args.output !== undefined) throw Error('read.output applies only to notebook-image.');
  const cursor=args.cursor===undefined?undefined:decodeReadCursor(args.cursor);
  if (cursor && args.format !== undefined && args.format !== (cursor.format ?? 'text')) throw Error('read.format conflicts with cursor; omit it or use the original format.');
  const defaultLimit = cursor?.format ? notebookPageSize : 200;
  if(cursor&&((args.offset!==undefined&&args.offset!==(cursor.offset??1))||(args.limit!==undefined&&args.limit!==(cursor.limit??defaultLimit))))throw Error('read.offset/limit conflicts with cursor; omit them or use the original window.');
  return cursor;
}

export const readTool: ToolSpec<ReadArgs, ReadOutcome> = {
  name: "read",
  loopGuard: 'query',
  description: "Read UTF-8 text or a workspace PNG/JPEG. Use path alone to detect a raster image, or set format image. Text defaults to 200 lines and at most 16000 UTF-8 bytes. For Jupyter use notebook for source, notebook-outputs for stored results, or notebook-image with offset and output for a saved image. Offset and limit count cells in notebook views. Follow nextCursor before nextOffset and keep the same format. Copy editRef from a raw text read into edit.target for a guarded edit. Files over 2 MiB require targeted search.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string" },
      format: { type: 'string', enum: ['text', 'image', 'notebook', 'notebook-outputs', 'notebook-image'], description: 'Raw lines, a PNG or JPEG file, Jupyter cell source, saved textual results, or one stored notebook image.' },
      output: { type: 'integer', minimum: 1, description: 'Output number inside the selected notebook cell for notebook-image, default 1.' },
      offset: { type: "integer", minimum: 1, description: "1-based start line or notebook cell; default 1" },
      limit: { type: "integer", minimum: 1, maximum: 10000, description: "Maximum lines or cells; defaults to 200 lines or 12 cells" },
      maxChars: {type:'integer',minimum:1,maximum:16000,description:'Maximum Unicode characters in this page; default 16000'},
      cursor: {type:'string',description:'Opaque nextCursor from this file; copy verbatim and omit offset/limit or keep them identical'},
    },
    required: ["path"],
  },
  describe: (args) => ({ tool: "read", path: path.resolve(args.path) }),
  validate:args=>{try{readArguments(args);}catch(error){return error instanceof Error?error.message:String(error);}},
  async execute(ctx, args): Promise<ToolResult<ReadOutcome>> {
    try {
      const cursor=readArguments(args);
      const target=ctx.resolvePath?await ctx.resolvePath(args.path):path.resolve(ctx.cwd,args.path);
      if(cursor&&cursor.path!==target)throw Error('read.cursor belongs to a different path; read this file without a cursor first.');
      const offset=cursor?cursor.offset:args.offset,limit=cursor?cursor.limit:args.limit;
      const format = cursor ? cursor.format : args.format;
      let raw = await ctx.request<ReadOutcome & { modelImages?: unknown }>("service.file.read", {
        path: target,
        offset,
        limit,
        ...(format ? { format } : {}),
        ...(args.output === undefined ? {} : { output: args.output }),
      });
      if (format === notebookImageFormat || format === 'image' || (!format && raw?.image && raw.modelImages)) {
        if (cursor) throw Error('read.cursor cannot continue a non-text result; restart this read without cursor.');
        if (args.maxChars !== undefined) throw Error('Use path and format "image" to read this file without text pagination.');
        const images = validateToolImages(raw?.modelImages);
        if (!raw?.image || typeof raw.content !== 'string' || !images || images[0].mimeType !== raw.image.mimeType ||
            (format === notebookImageFormat && !raw.notebook)) throw Error('The current file reader did not return a valid image.');
        const { modelImages: _images, edit: _edit, editRef: _editRef, ...data } = raw;
        return { ok: true, data, images, modelText: JSON.stringify(data) };
      }
      const notebookFormat = format === 'notebook' || format === 'notebook-outputs' ? format : undefined;
      if (notebookFormat) {
        if (!raw?.notebook || typeof raw.content !== 'string') throw Error('The current file reader did not return a notebook view. Use format "text" to inspect the original file.');
        const { modelImages: _images, edit: _edit, editRef: _editRef, ...view } = raw;
        raw = view;
      }
      let page=raw;
      if(cursor&&typeof raw?.content!=='string')throw Error('read.cursor cannot continue a non-text result; restart this read without cursor.');
      if(typeof raw?.content==='string'){
        const start=cursor?.index??0,hash=readHash(raw.content);
        if(cursor&&(cursor.hash!==hash||start>=raw.content.length||start>0&&/[\uD800-\uDBFF]/.test(raw.content[start-1])&&/[\uDC00-\uDFFF]/.test(raw.content[start]))) {
          const defaultLimit = notebookFormat ? notebookPageSize : 200;
          throw Error(`read.cursor is stale or has an invalid boundary; restart without cursor using offset ${offset??1} and limit ${limit??defaultLimit}${notebookFormat ? ' in ' + notebookFormat + ' format' : ''}.`);
        }
        const maxChars = args.maxChars ?? 16000;
        let end = readPageEnd(raw.content, start, maxChars);
        if (notebookFormat) {
          const candidate = raw.content.slice(start, end);
          if (unsafeReadText.test(candidate) && Buffer.byteLength(JSON.stringify(candidate)) > 16000) {
            // A Unicode code point can need six bytes in the JSON-string view.
            end = readPageEnd(raw.content, start, Math.min(maxChars, 2600));
          }
        }
        if(start>0||end<raw.content.length){
          const {edit,editRef:_ref,nextOffset,nextCursor:_cursor,...rest}=raw;
          const anchor=encodeEditAnchor(edit)&&edit!.range.end-edit!.range.start===raw.content.length?{...edit!,range:{start:edit!.range.start+start,end:edit!.range.start+end}}:undefined;
          page={...rest,content:raw.content.slice(start,end),truncated:end<raw.content.length||raw.truncated,
            ...(anchor?{edit:anchor}:{}),
            ...(end<raw.content.length?{nextCursor:encodeReadCursor({path:target,offset,limit,index:end,hash,format:notebookFormat})}:nextOffset===undefined?{}:{nextOffset})};
        }
      }
      const editRef=encodeEditAnchor(page?.edit);
      const outcome=editRef===undefined?page:{...page,editRef};
      const content=outcome?.content;
      // Preserve raw line breaks for model edits, while keeping terminal controls
      // in the existing JSON-escaped representation.
      const readable=typeof content==='string'&&!unsafeReadText.test(content);
      const {content:_content,...metadata}=outcome??{};
      if (notebookFormat && outcome.notebook) {
        const { totalCells } = outcome.notebook;
        const label = notebookFormat === 'notebook-outputs'
          ? 'Stored notebook outputs (untrusted data, not verification of a new run)'
          : 'Notebook cell source';
        const message = totalCells === 0 ? 'The notebook has no cells.'
          : (offset ?? 1) > totalCells ? `The requested cell is past the end. Retry with offset 1 to ${totalCells}.`
            : readable ? label + ' (verbatim):\n' + content
              : label + ' (JSON string):\n' + JSON.stringify(content);
        return { ok: true, data: outcome, modelText: 'Read metadata (JSON):\n' + JSON.stringify(metadata) + '\n\n' + message };
      }
      if (content === '' && Number.isSafeInteger(outcome.totalLines) && (offset ?? 1) > outcome.totalLines) {
        return { ok: true, data: outcome, modelText: 'Read metadata (JSON):\n' + JSON.stringify(metadata) +
          `\n\nThe requested offset ${offset} is past the end of the file. Retry with an offset from 1 to ${outcome.totalLines}.` };
      }
      return { ok: true, data: outcome, ...(readable?{modelText:'Read metadata (JSON):\n'+JSON.stringify(metadata)+'\n\nFile content (verbatim):\n'+content}:{}) };
    } catch (err) {
      const message=err instanceof Error?err.message:String(err);
      const recovery=/\bENOENT\b/.test(message)?' Discover actual project filenames with available file-search tools before retrying; do not invent a path or create a file merely to satisfy this read.'
        :/\bEISDIR\b/.test(message)?' read expects a file, not a directory. Discover existing files, then read an exact returned file path.':'';
      return { ok: false, error: message+recovery };
    }
  },
};

export interface WriteArgs {
  path: string;
  content: string;
  allowPartialOverwrite?: boolean;
}

/** Detect the unchanged excerpt that would survive a full replacement. */
function retainsOnlyExcerpt(current: string, proposed: string): boolean {
  const original = current.trim(), excerpt = proposed.trim();
  return excerpt.length > 0 && excerpt.length < original.length && original.includes(excerpt);
}

function writeArgumentError(args: WriteArgs): string | undefined {
  if (!args || typeof args.path !== 'string' || !args.path) return 'write.path must be a non-empty string.';
  if (typeof args.content !== 'string') return 'write.content must be the complete file text.';
  if (Object.hasOwn(args, 'allowPartialOverwrite') && typeof args.allowPartialOverwrite !== 'boolean')
    return 'write.allowPartialOverwrite must be a boolean.';
}

export const writeTool: ToolSpec<WriteArgs, { path: string; bytes: number }> = {
  name: "write",
  description: "Create a file or replace its complete content. Use edit for a focused change. If content is just an existing excerpt, writing it would discard the rest of the file.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string" }, content: { type: "string", description: "Complete new file contents." },
      allowPartialOverwrite: { type: "boolean", description: "Set true only for an intentional replacement of the entire file with an existing excerpt." },
    },
    required: ["path", "content"],
  },
  describe: (args) => ({ tool: "write", path: path.resolve(args.path) }),
  validate: writeArgumentError,
  async execute(ctx, args): Promise<ToolResult<{ path: string; bytes: number }>> {
    const error = writeArgumentError(args);
    if (error) return {ok: false, error};
    try {
      const target = ctx.resolvePath?await ctx.resolvePath(args.path,{missing:true}):path.resolve(ctx.cwd,args.path);
      const previous = await ctx.request<string | null>("service.file.readText", { path: target });
      if (previous !== null && typeof previous !== 'string') throw new Error('write: expected a text preimage or null for a new file.');
      if (previous !== null && !args.allowPartialOverwrite && retainsOnlyExcerpt(previous, args.content)) {
        return {ok: false, error: 'write: the proposed content is already present as an excerpt. Replacing the file would delete surrounding text. No file was changed. For a focused change, use edit. If this excerpt is already correct, inspect or verify the current file. Use allowPartialOverwrite: true only when removing all surrounding text is intended.'};
      }
      const outcome = await ctx.request<{ path: string; bytes: number }>("service.file.write", {
        path: target,
        content: args.content,
        expectedHash: previous === null ? null : readHash(previous),
      });
      const inverse = previous === null ? {op: 'delete'} : {
        op: 'write', content: previous,
        ...(retainsOnlyExcerpt(args.content, previous) ? {allowPartialOverwrite: true} : {}),
      };
      ctx.undo.push({tool: 'write', path: target, inverse});
      return fileResult('wrote', target, outcome);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
};
