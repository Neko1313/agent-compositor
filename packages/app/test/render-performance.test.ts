import {it,expect,vi} from 'vitest';
import {AgentCore} from '@agent-compositor/core';
import {hello,type WireMessage} from '@agent-compositor/protocol';
import {AppUI} from '../src/ui.js';
import {appearanceFrom, PaintedSurfaceRows, viewRows, type Row} from '../src/presentation.js';

it('coalesces streamed text without losing deltas and flushes the final screen before the turn settles',async()=>{
 const chunks=Array.from({length:240},(_,i)=>`word${i} `);
 const provider={name:'burst-fixture',async *complete(){for(const text of chunks)yield{type:'text_delta' as const,text};yield{type:'finish' as const,reason:'stop' as const};}};
 const messages:WireMessage[]=[],ui=new AppUI(approve=>new AgentCore({cwd:process.cwd(),provider,onApproval:approve}));
 ui.connect(message=>messages.push(message));ui.receive(hello('renderer',{surfaces:['terminal'],sites:[],elements:['Text','Layout'],encodings:['jsonl']}));
 try{
  await ui.core.submit('Stream a burst');await ui.settled();
  expect(ui.core.getMessages().at(-1)?.content).toBe(chunks.join(''));
  const frames=messages.filter(m=>m.type==='render'&&m.surface==='session');
  expect(frames.length).toBeLessThan(chunks.length/2);
  const frame=frames.at(-1)!;expect(frame.type==='render'&&frame.grid?.map(row=>row.map(c=>c.ch).join('')).join('\n')).toContain('word239');
 }finally{ui.close();await ui.core.close();}
});

it('reserves the same native image rectangle while avoiding portable RGBA decoding',()=>{
 const view={lines:[{text:'Caption'}],raster:{width:8,height:8,rgba:Buffer.alloc(8*8*4,255).toString('base64'),alt:'Picture'}};
 const portable=viewRows(view,12,8),decode=vi.spyOn(Buffer,'from');
 try{
  const native=viewRows(view,12,8,true);
  expect(native).toHaveLength(portable.length);expect(native.at(-1)).toEqual(portable.at(-1));
  expect(native.slice(0,-1).every(row=>row.text===''&&!row.cells)).toBe(true);
  expect(decode).not.toHaveBeenCalled();
 }finally{decode.mockRestore();}
});

it('repaints changed cells and reuses stable rows at the same width and theme', () => {
 const paint = new PaintedSurfaceRows();
 const theme = appearanceFrom([]);
 const markdown: Row = {text:'Styled', cells:[{ch:'S', bold:true}]};
 const first = paint.paint([{text:'Title', bold:true}, markdown, {text:'Streaming'}], theme, 16, false);
 const second = paint.paint([{text:'Title', bold:true}, markdown, {text:'Streaming text'}], theme, 16, false);
 expect(second[0]).toBe(first[0]);
 expect(second[1]).toBe(first[1]);
 expect(second[2]).not.toBe(first[2]);
 expect(paint.paint([{text:'Title', bold:true}, markdown, {text:'Streaming text'}], theme, 16, false)).toBe(second);
 const scrolled = paint.paint([markdown, {text:'Streaming text'}, {text:'New'}], theme, 16, false);
 expect(scrolled[0]).toBe(second[1]);
 expect(scrolled[1]).toBe(second[2]);
 expect(Object.isFrozen(scrolled[0])).toBe(true);
 expect(Object.isFrozen(markdown.cells![0])).toBe(false);
 const resized = paint.paint([{text:'Title', bold:true}, markdown], theme, 3, false);
 expect(resized).toHaveLength(2);
 expect(resized[0].map(cell => cell.ch).join('')).toBe('Tit');
 const light = appearanceFrom([], true);
 const recolored = paint.paint([{text:'Title', bold:true}, markdown], light, 3, false);
 expect(recolored[0][0].fg).toBe(light.colors.text);
 const selectable: Row = {...markdown, selected:true};
 const selected = paint.paint([selectable], light, 3, false);
 expect(selected[0][0]).toMatchObject({bold:true, bg:light.colors.selectionBackground});
});

it('skips identical viewport payloads and sends full grids when a renderer reconnects', async () => {
 const provider = {name:'fixture', async *complete() { yield {type:'finish' as const, reason:'stop' as const}; }};
 const ui = new AppUI(approve => new AgentCore({cwd:process.cwd(), provider, onApproval:approve}));
 const greeting = hello('renderer',{surfaces:['terminal'],sites:[],elements:['Text','Layout'],encodings:['jsonl']});
 const first: WireMessage[] = [];
 const second: WireMessage[] = [];
 const sessionFrames = (messages: WireMessage[]) => messages.filter(message => message.type === 'render' && message.surface === 'session');
 try {
  ui.connect(message => first.push(message));
  ui.receive(greeting);
  ui.resize(100, 30);
  await ui.settled();
  const sent = sessionFrames(first).length;
  expect(sent).toBeGreaterThan(0);
  ui.resize(100, 30);
  await ui.settled();
  expect(sessionFrames(first)).toHaveLength(sent);

  ui.connect(message => second.push(message));
  ui.receive(greeting);
  await ui.settled();
  expect(sessionFrames(second)[0]).toMatchObject({mode:'full'});
 } finally {
  ui.close();
  await ui.core.close();
 }
});
