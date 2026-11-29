import {afterEach,expect,it} from 'vitest';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import {AgentCore,ScriptedProvider} from '../src/index.js';
const roots:string[]=[],cores:AgentCore[]=[];
afterEach(async()=>{for(const core of cores.splice(0))await core.close();for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture(text='a'.repeat(40000)){const cwd=await mkdtemp(join(tmpdir(),'core-read-cursor-'));roots.push(cwd);await writeFile(join(cwd,'data.txt'),text);await writeFile(join(cwd,'denied.txt'),'secret');return cwd;}
function create(cwd:string,extra:Partial<ConstructorParameters<typeof AgentCore>[0]>={}){const core=new AgentCore({cwd,provider:new ScriptedProvider([]),...extra});cores.push(core);return core;}
it('reuses a read cursor in a new core without granting access to another file',async()=>{
 const cwd=await fixture(),first=create(cwd),r=await first.invokeTool('read',{path:'data.txt'});
 expect(r.ok).toBe(true);const cursor=(r.output as any).nextCursor;expect(cursor).toEqual(expect.any(String));
 const second=create(cwd,{rules:[{tool:'read',path:join(cwd,'denied.txt'),decision:'deny'}]});
 expect(await second.invokeTool('read',{path:'data.txt',cursor})).toMatchObject({ok:true,output:{content:'a'.repeat(16000),edit:{range:{start:16000,end:32000}}}});
 expect(await second.invokeTool('read',{path:'denied.txt',cursor})).toMatchObject({ok:false,error:expect.stringContaining('denied')});
});
it('detects a workspace PNG by signature and puts its bytes only on the model tool result', async () => {
 const cwd = await fixture();
 const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/X1sAAAAASUVORK5CYII=';
 const bytes = Buffer.from(data, 'base64');
 const path = 'plot';
 await writeFile(join(cwd, path), bytes);
 const provider = new ScriptedProvider([{ toolCalls: [{ name: 'read', args: { path } }] }, { text: 'Received the plot.' }]);
 const core = create(cwd, { provider });
 await core.submit('Inspect the saved plot.');
 const message = provider.requests[1].messages.find(item => item.role === 'tool');
 expect(message?.images).toEqual([{ mimeType: 'image/png', data }]);
 expect(message?.content).not.toContain(data);
 expect(JSON.parse(message!.content)).toMatchObject({
  image: { mimeType: 'image/png', width: 1, height: 1, bytes: bytes.length, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
  totalLines: 0, truncated: false,
 });
 expect(JSON.parse(message!.content)).not.toHaveProperty('editRef');
 expect(await core.invokeTool('read', { path, format: 'image' })).toMatchObject({ ok: true, output: { image: { width: 1 } } });
 expect(await core.invokeTool('read', { path, format: 'text' })).toMatchObject({ ok: false, error: expect.stringContaining('not UTF-8 text') });
 expect(await core.invokeTool('read', { path: 'data.txt', format: 'image' })).toMatchObject({ ok: false, error: expect.stringContaining('supports PNG and JPEG') });
 const denied = create(cwd, { rules: [{ tool: 'read', path: join(cwd, path), decision: 'deny' }] });
 expect(await denied.invokeTool('read', { path, format: 'image' })).toMatchObject({ ok: false, error: expect.stringContaining('denied') });
});
it('reads a notebook cell window through the ordinary file policy and resumes its source in a fresh core', async () => {
 const cwd = await fixture();
 const filename = 'analysis.ipynb';
 const raw = JSON.stringify({
  nbformat: 4, nbformat_minor: 5, cells: [
   { id: 'code-1', cell_type: 'code', source: ['line 1\n', '😀'.repeat(5000)], outputs: [{ text: 'stored output' }] },
   { id: 'notes', cell_type: 'markdown', source: 'Heading', attachments: { name: 'stored attachment' } },
  ],
 });
 await writeFile(join(cwd, filename), raw);
 const core = create(cwd);
 const first = await core.invokeTool('read', { path: filename, format: 'notebook', limit: 1 });
 expect(first).toMatchObject({ ok: true, output: {
  notebook: { totalCells: 2, offset: 1, returnedCells: 1 }, nextCursor: expect.any(String),
 } });
 const start = first.output as { content: string; nextCursor: string };
 expect(Buffer.byteLength(start.content)).toBeLessThanOrEqual(16000);
 expect(start).not.toHaveProperty('editRef');
 expect(start).not.toHaveProperty('nextOffset');

 const fresh = create(cwd);
 const next = await fresh.invokeTool('read', { path: filename, cursor: start.nextCursor });
 expect(next).toMatchObject({ ok: true, output: { nextOffset: 2 } });
 expect(start.content + (next.output as { content: string }).content).toBe('Cell 1 (code id=code-1)\nline 1\n' + '😀'.repeat(5000));
 expect(await fresh.invokeTool('read', { path: filename, cursor: start.nextCursor, format: 'text' })).toMatchObject({ ok: false });
 expect(await fresh.invokeTool('read', { path: filename, format: 'notebook', offset: 2 })).toMatchObject({
  ok: true, output: { content: 'Cell 2 (markdown id=notes)\nHeading', truncated: false },
 });
 expect(await fresh.invokeTool('read', { path: filename })).toMatchObject({ ok: true, output: { editRef: expect.any(String) } });

 const denied = create(cwd, { rules: [{ tool: 'read', path: join(cwd, filename), decision: 'deny' }] });
 expect(await denied.invokeTool('read', { path: filename, format: 'notebook' })).toMatchObject({ ok: false, error: expect.stringContaining('denied') });
 await writeFile(join(cwd, filename), raw.replace('line 1', 'edited'));
 expect(await fresh.invokeTool('read', { path: filename, cursor: start.nextCursor })).toMatchObject({ ok: false, error: expect.stringContaining('in notebook format') });
 await writeFile(join(cwd, filename), '{"nbformat":4,"cells":[]}');
 expect(await fresh.invokeTool('read', { path: filename, format: 'notebook' })).toMatchObject({
  ok: true, output: { content: '', notebook: { totalCells: 0, returnedCells: 0 }, truncated: false },
 });
 await writeFile(join(cwd, filename), '{broken');
 expect(await fresh.invokeTool('read', { path: filename, format: 'notebook' })).toMatchObject({
  ok: false, error: expect.stringContaining('invalid notebook JSON'),
 });
 expect(await fresh.invokeTool('read', { path: filename })).toMatchObject({ ok: true, output: { content: '{broken' } });
});
it('pages saved notebook outputs separately from source and lists rich media without returning their bytes', async () => {
 const cwd = await fixture();
 const path = 'results.ipynb';
 const stream = '😀'.repeat(4300);
 await writeFile(join(cwd, path), JSON.stringify({ nbformat: 4, cells: [
  { id: 'stats', cell_type: 'code', execution_count: 3, source: 'HIDDEN_SOURCE', outputs: [
   { output_type: 'stream', name: 'stderr', text: ['Warning\n', stream] },
   { output_type: 'execute_result', data: { 'text/plain': ['42'], 'image/png': 'HIDDEN_IMAGE' } },
   { output_type: 'display_data', data: { 'text/html': 'HIDDEN_HTML' } },
   { output_type: 'error', ename: 'ValueError', evalue: 'bad value', traceback: ['first frame', 'second frame'] },
   { output_type: 'future', data: 'HIDDEN_UNKNOWN' },
  ] },
  { cell_type: 'markdown', source: 'HIDDEN_NOTES', attachments: { sample: 'HIDDEN_ATTACHMENT' } },
 ] }));
 const core = create(cwd);
 const first = await core.invokeTool('read', { path, format: 'notebook-outputs', limit: 1 });
 expect(first).toMatchObject({ ok: true, output: { notebook: { totalCells: 2 }, nextCursor: expect.any(String) } });
 const head = first.output as { content: string; nextCursor: string };
 expect(Buffer.byteLength(head.content)).toBeLessThanOrEqual(16000);
 expect(head).not.toHaveProperty('editRef');
 expect(head).not.toHaveProperty('nextOffset');
 const fresh = create(cwd);
 expect(await fresh.invokeTool('read', { path, format: 'notebook', cursor: head.nextCursor })).toMatchObject({ ok: false });
 const next = await fresh.invokeTool('read', { path, cursor: head.nextCursor });
 expect(next).toMatchObject({ ok: true, output: { nextOffset: 2 } });
 const content = head.content + (next.output as { content: string }).content;
 for (const stored of ['execution_count=3', 'Output 1 (stderr)\nWarning\n' + stream, 'Output 2 (execute_result)\n42',
   'image/png', 'text/html', 'ValueError: bad value\nfirst frame\nsecond frame', 'Unsupported stored outputs omitted: 1.']) {
  expect(content).toContain(stored);
 }
 expect(content).not.toContain('HIDDEN_');
 expect(await fresh.invokeTool('read', { path, format: 'notebook-outputs', offset: 2 })).toMatchObject({
  ok: true, output: { content: 'Cell 2 (markdown)\n(No stored outputs.)', truncated: false },
 });
});
it.each(['a','👻'])('keeps a dense %s page below the model presentation cap with a visible continuation',async character=>{
 const cwd=await fixture(character.repeat(40000)),provider=new ScriptedProvider([{toolCalls:[{name:'read',args:{path:'data.txt'}}]},{text:'Read the first bounded page.'}]);
 const core=create(cwd,{provider});await core.submit('Inspect the dense file.');expect(core.failure).toBeUndefined();
 const message=provider.requests[1].messages.filter(m=>m.role==='tool').at(-1)!.content;
 expect(message).toContain('nextCursor');expect(message).toContain('File content (verbatim):');
 expect(message).not.toContain('Tool result exceeded');expect(Buffer.byteLength(message,'utf8')).toBeLessThan(20000);
});
it('continues the same snapshot in a fresh process without a shared cursor cache',async()=>{
 const cwd=await fixture('abcdef'),core=create(cwd),first=await core.invokeTool('read',{path:'data.txt',maxChars:2});
 const cursor=(first.output as any).nextCursor;expect(cursor).toEqual(expect.any(String));
 const script=join(cwd,'continue.mjs');
 await writeFile(script,`import{AgentCore,ScriptedProvider}from ${JSON.stringify(pathToFileURL(resolve('packages/core/src/index.ts')).href)};
const core=new AgentCore({cwd:${JSON.stringify(cwd)},provider:new ScriptedProvider([])});
try{console.log(JSON.stringify(await core.invokeTool('read',{path:'data.txt',cursor:${JSON.stringify(cursor)},maxChars:2})));}finally{await core.close();}`);
 const result=await promisify(execFile)(process.execPath,['--import','tsx',script],{cwd:process.cwd(),timeout:10000,env:{PATH:process.env.PATH,HOME:cwd,...(process.env.SYSTEMROOT?{SYSTEMROOT:process.env.SYSTEMROOT}:{})}});
 expect(JSON.parse(result.stdout)).toMatchObject({ok:true,output:{content:'cd',edit:{range:{start:2,end:4}}}});
},15000);
