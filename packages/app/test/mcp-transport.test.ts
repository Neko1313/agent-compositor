import {afterEach, expect, it} from 'vitest';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {createServer, type IncomingHttpHeaders, type ServerResponse} from 'node:http';
import {once} from 'node:events';
import {mcpCallTool, dispose} from '../../../plugins/mcp/tools.js';

const roots: string[] = [];
afterEach(async () => {
 for (const root of roots.splice(0)) {
  const pid = Number(await readFile(join(root, 'pid'), 'utf8').catch(() => ''));
  if (pid > 0) try {if (process.platform !== 'win32') process.kill(-pid, 'SIGKILL'); else process.kill(pid, 'SIGKILL');} catch {}
  await rm(root, {recursive: true, force: true});
 }
});
const unicode = 'Привет 👻 中文';
async function run(mode: string) {
 const root = await mkdtemp(join(tmpdir(), 'mcp-transport-'));roots.push(root);
 const server = join(root, 'server.cjs'), log = join(root, 'messages.jsonl');
 await writeFile(server, `const {createInterface}=require('node:readline'),fs=require('node:fs');
const mode=${JSON.stringify(mode)};let init,peerId;
fs.writeFileSync(${JSON.stringify(join(root, 'pid'))},String(process.pid));setInterval(()=>{},1000);
const send=value=>process.stdout.write(JSON.stringify(value)+'\\n');
const initialized=q=>send({jsonrpc:'2.0',id:q.id,result:{protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}});
createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line);fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(q)+'\\n');
 if(q.method===undefined){
  if(init&&q.id===peerId&&((mode.startsWith('ping')&&q.result)||(mode==='unsupported'&&q.error?.code===-32601))){const request=init;init=undefined;initialized(request);}
  return;
 }
 if(q.method==='initialize'){
  if(mode.startsWith('ping')||mode==='unsupported'){init=q;peerId=mode==='ping-string'?'server-ping':q.id;send({jsonrpc:'2.0',id:peerId,method:mode.startsWith('ping')?'ping':'sampling/createMessage',params:{}});return;}
  const bad={null:null,array:[],primitive:42,version:{jsonrpc:'1.0',id:q.id,result:{}},missing:{jsonrpc:'2.0',id:q.id},both:{jsonrpc:'2.0',id:q.id,result:{},error:{code:-32000,message:'ambiguous'}},error:{jsonrpc:'2.0',id:q.id,error:'invalid error'}};
  if(Object.hasOwn(bad,mode)){send(bad[mode]);initialized(q);return;}
  if(mode==='interleaved'){process.stdout.write('legacy server log\\n');send({jsonrpc:'2.0',method:'notifications/message',params:{level:'info',data:'fixture'}});send({jsonrpc:'2.0',id:999,result:{ignored:true}});}
  initialized(q);return;
 }
 if(q.method==='tools/call'){
  if((mode.startsWith('ping')||mode==='unsupported')&&init){send({jsonrpc:'2.0',id:q.id,error:{code:-32000,message:'Server request not answered'}});return;}
  if(mode==='eof'){process.stdout.end();return;}
  if(mode==='oversize'){process.stdout.write('x'.repeat(2000001));return;}
  const result={content:[{type:'text',text:${JSON.stringify(unicode)}}]};
  const response={jsonrpc:'2.0',id:q.id,result};
  if(mode==='utf8'){
   const bytes=Buffer.from(JSON.stringify(response)+'\\n'),point=bytes.indexOf(Buffer.from('👻'))+1;
   process.stdout.write(bytes.subarray(0,point));setTimeout(()=>process.stdout.write(bytes.subarray(point)),50);return;
  }
  send(response);
 }
});`);
 const owner = join(root, 'owner.mjs');
 await writeFile(owner, `import{mcpCallTool,dispose}from ${JSON.stringify(pathToFileURL(resolve('plugins/mcp/tools.ts')).href)};
try{const result=await mcpCallTool.execute({cwd:${JSON.stringify(root)},settings:async()=>({mcpServers:{fixture:{command:process.execPath,args:[${JSON.stringify(server)}],timeoutMs:2000}}})},{action:'call',server:'fixture',tool:'probe'});console.log(JSON.stringify(result));}finally{dispose();}`);
 const {stdout} = await promisify(execFile)(process.execPath, ['--import', 'tsx', owner], {
  cwd: process.cwd(), timeout: 10000,
  env: {PATH: process.env.PATH, HOME: root, ...(process.env.SYSTEMROOT ? {SYSTEMROOT: process.env.SYSTEMROOT} : {})},
 });
 const messages = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
 return {result: JSON.parse(stdout.trim()), messages};
}

it('preserves a multibyte character split across stdout chunks', async () => {
 const {result} = await run('utf8');
 expect(result).toMatchObject({ok: true, data: {content: [{text: unicode}]}});
}, 15000);

it.each(['null', 'array', 'primitive', 'version', 'missing', 'both', 'error'])('turns invalid %s RPC envelopes into error values without crashing the owner', async mode => {
 const {result} = await run(mode);
 expect(result).toMatchObject({ok: false, error: expect.stringMatching(/MCP.*(invalid|malformed)/i)});
}, 15000);

it.each(['ping', 'ping-string', 'unsupported'])('answers a server %s request separately from pending client requests', async mode => {
 const {result, messages} = await run(mode);
 expect(result).toMatchObject({ok: true, data: {content: [{text: unicode}]}});
 expect(messages).toContainEqual(mode !== 'unsupported' ? {jsonrpc: '2.0', id: mode === 'ping-string' ? 'server-ping' : 1, result: {}} : {jsonrpc: '2.0', id: 1, error: {code: -32601, message: 'Method not found'}});
}, 15000);

it('keeps valid notifications and unmatched responses separate from pending calls', async () => {
 expect((await run('interleaved')).result).toMatchObject({ok: true, data: {content: [{text: unicode}]}});
}, 15000);

it('fails a closed stdout pipe without waiting for the live server request timeout', async () => {
 const {result} = await run('eof');
 expect(result).toMatchObject({ok: false, error: expect.stringMatching(/MCP.*(output|stdout).*closed/i)});
}, 15000);

it('retains the existing message bound for an oversized unterminated stdout line', async () => {
 expect((await run('oversize')).result).toMatchObject({ok: false, error: 'MCP message exceeds limit'});
}, 15000);

interface HttpRequest {
 path?: string;
 method?: string;
 headers: IncomingHttpHeaders;
 message?: {id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown};
}

async function httpFixture(handle: (request: HttpRequest, response: ServerResponse) => void, transport: 'http' | 'sse' = 'http', configuredRoots?: {path: string; name?: string}[]) {
 const cwd = await mkdtemp(join(tmpdir(), 'mcp-http-')); roots.push(cwd);
 const requests: HttpRequest[] = [];
 const faults: unknown[] = [];
 const server = createServer(async (request, response) => {
  try {
   const chunks: Buffer[] = [];
   for await (const chunk of request) chunks.push(chunk);
   const message = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
   const received = {method: request.method, path: request.url, headers: request.headers, message};
   requests.push(received);
   handle(received, response);
  } catch (error) {
   faults.push(error);
   if (!response.headersSent) response.writeHead(500);
   response.end();
  }
 });
 server.listen(0, '127.0.0.1'); await once(server, 'listening');
 const {port} = server.address() as {port: number};
 return {
  cwd,
  requests,
  call(signal?: AbortSignal, reportProgress?: (event: unknown) => void) {
   return mcpCallTool.execute({cwd, signal, reportProgress, settings: async () => ({mcpServers: {
    fixture: {type: transport, url: `http://127.0.0.1:${port}/mcp`,
     headers: {Authorization: 'Bearer fixture-only'}, ...(configuredRoots === undefined ? {} : {roots: configuredRoots})},
   }})}, {action: 'call', server: 'fixture', tool: 'probe'});
  },
  async close() {
   await dispose();
   const closed = once(server, 'close');
   server.close(); server.closeAllConnections();
   await closed;
   expect(faults).toEqual([]);
  },
 };
}

it('offers only configured directories during an authorized MCP operation', async () => {
 let idle: ServerResponse | undefined;
 let finish: (() => void) | undefined;
 const f = await httpFixture(({method, message}, response) => {
  if (method === 'GET') {
   idle = response;
   response.writeHead(200, {'content-type': 'text/event-stream'}).flushHeaders();
   return;
  }
  if (method === 'DELETE') { response.writeHead(204).end(); return; }
  if (message?.method === 'initialize') {
   expect(message.params?.capabilities).toEqual({roots: {listChanged: false}});
   initialize(response, message.id, 'roots-session');
   return;
  }
  if (message?.method === 'tools/call') {
   response.writeHead(200, {'content-type': 'text/event-stream'});
   response.write('data: ' + JSON.stringify({jsonrpc: '2.0', id: message.id, method: 'roots/list'}) + '\n\n');
   finish = () => response.end('data: ' + JSON.stringify({jsonrpc: '2.0', id: message.id, result: {content: [{text: 'Ready'}]}}) + '\n\n');
   return;
  }
  response.writeHead(202).end();
  if (typeof message?.id === 'number') finish?.();
 }, 'http', [{path: './source # β', name: 'Source'}, {path: 'source # β'}, {path: 'unavailable'}, {path: 'plain-file'}]);
 try {
  await mkdir(join(f.cwd, 'source # β'));
  await writeFile(join(f.cwd, 'plain-file'), 'Not a directory');
  expect(await f.call()).toMatchObject({ok: true, data: {content: [{text: 'Ready'}]}});
  const call = f.requests.find(request => request.message?.method === 'tools/call');
  const reply = f.requests.find(request => request.message?.method === undefined && typeof request.message?.id === 'number');
  expect(reply?.message).toMatchObject({id: call?.message?.id,
   result: {roots: [{uri: pathToFileURL(join(f.cwd, 'source # β')).href, name: 'Source'}]}});
  await expect.poll(() => Boolean(idle)).toBe(true);
  idle!.write('data: {"jsonrpc":"2.0","id":"idle-roots","method":"roots/list"}\n\n');
  await expect.poll(() => f.requests.find(request => request.message?.id === 'idle-roots')?.message).toMatchObject({
   error: {code: -32000, message: 'MCP roots are available during an authorized operation'},
  });
 } finally { await f.close(); }
});

it('rejects project-relative roots outside the project before opening a connection', async () => {
 const f = await httpFixture(() => { throw Error('MCP server must not be contacted'); }, 'http', [{path: '../private'}]);
 try {
  expect(await f.call()).toEqual({ok: false, error: 'MCP roots outside the project require an absolute path'});
  expect(f.requests).toHaveLength(0);
 } finally { await f.close(); }
});

it('keeps HTTP MCP sessions separate for host fetchers using identical server settings', async () => {
 const cwd = await mkdtemp(join(tmpdir(), 'mcp-http-hosts-')); roots.push(cwd);
 const methods: Record<string, string[]> = {first: [], second: []};
 const hostFetch = (host: string): typeof fetch => async (url, options) => {
  expect(url).toBe('http://127.0.0.1:1/mcp');
  expect(options?.redirect).toBe('manual');
  const {id, method} = JSON.parse(String(options?.body));
  methods[host].push(method);
  if (method === 'notifications/initialized') return new Response(null, {status: 202});
  const result = method === 'initialize'
   ? {protocolVersion: '2025-06-18', capabilities: {tools: {}}, serverInfo: {name: host, version: '1'}}
   : {content: [{type: 'text', text: host}]};
  return Response.json({jsonrpc: '2.0', id, result});
 };
 const settings = async () => ({mcpServers: {shared: {type: 'http', url: 'http://127.0.0.1:1/mcp'}}});
 const call = (fetch: typeof globalThis.fetch) => mcpCallTool.execute({cwd, fetch, settings}, {action: 'call', server: 'shared', tool: 'probe'});
 try {
  const first = hostFetch('first'), second = hostFetch('second');
  expect(await call(first)).toMatchObject({ok: true, data: {content: [{text: 'first'}]}});
  expect(await call(second)).toMatchObject({ok: true, data: {content: [{text: 'second'}]}});
  expect(await call(first)).toMatchObject({ok: true, data: {content: [{text: 'first'}]}});
  expect(methods).toEqual({first: ['initialize', 'notifications/initialized', 'tools/call', 'tools/call'],
   second: ['initialize', 'notifications/initialized', 'tools/call']});
 } finally { await dispose(); }
});

function replyJson(response: ServerResponse, id: unknown, result: unknown, headers = {}) {
 response.writeHead(200, {'content-type': 'application/json', ...headers});
 response.end(JSON.stringify({jsonrpc: '2.0', id, result}));
}

function initialize(response: ServerResponse, id: unknown, session: string) {
 replyJson(response, id, {protocolVersion: '2025-06-18', capabilities: {tools: {}}, serverInfo: {name: 'fixture', version: '1'}},
  {'mcp-session-id': session});
}

it('supports Streamable HTTP JSON and fragmented SSE, using the negotiated session and request identity', async () => {
 let finish: (() => void) | undefined;
 const f = await httpFixture(({method, message}, response) => {
  if (method === 'GET' || method === 'DELETE') { response.writeHead(405).end(); return; }
  switch (message?.method) {
   case 'initialize': initialize(response, message.id, 'fixture-session'); return;
   case 'notifications/initialized': response.writeHead(202).end(); return;
   case 'tools/call': {
    response.writeHead(200, {'content-type': 'text/event-stream; charset=utf-8'});
    const frame = (fields: Record<string, unknown>) => 'data: ' + JSON.stringify({jsonrpc: '2.0', ...fields}) + '\r\n\r\n';
    finish = () => {
     const data = Buffer.from(frame({id: message.id, result: {content: [{text: unicode}]}}));
     const split = data.indexOf(Buffer.from('👻')) + 1;
     response.write(data.subarray(0, split));
     setTimeout(() => response.end(data.subarray(split)), 10);
    };
    response.write(frame({id: 999, result: {ignored: true}}));
    response.write(frame({method: 'notifications/progress', params: {progressToken: message.id, progress: 1, total: 2}}));
    response.write(frame({id: 'peer-ping', method: 'ping'}));
    return;
   }
   default:
    expect(message).toEqual({jsonrpc: '2.0', id: 'peer-ping', result: {}});
    response.writeHead(202).end();
    finish?.();
  }
 });
 const progress: unknown[] = [];
 try {
  expect(await f.call(undefined, event => progress.push(event))).toMatchObject({ok: true, data: {content: [{text: unicode}]}});
  expect(progress).toEqual([{progress: 1, total: 2}]);
 } finally { await f.close(); }
 expect(f.requests[0].headers).toMatchObject({accept: 'application/json, text/event-stream', authorization: 'Bearer fixture-only'});
 expect(f.requests[0].headers['mcp-session-id']).toBeUndefined();
 expect(f.requests.slice(1).every(request => request.headers['mcp-session-id'] === 'fixture-session' &&
  request.headers['mcp-protocol-version'] === '2025-06-18')).toBe(true);
 expect(f.requests.at(-1)?.method).toBe('DELETE');
});

it('starts a fresh session on the next operation after expiration without replaying a call', async () => {
 let sessions = 0;
 const f = await httpFixture(({method, message, headers}, response) => {
  if (method !== 'POST') { response.writeHead(405).end(); return; }
  if (message?.method === 'initialize') { initialize(response, message.id, `session-${++sessions}`); return; }
  if (message?.method === 'notifications/initialized') { response.writeHead(202).end(); return; }
  if (headers['mcp-session-id'] === 'session-1') { response.writeHead(404).end(); return; }
  replyJson(response, message?.id, {content: []});
 });
 try {
  expect(await f.call()).toMatchObject({ok: false, error: expect.stringContaining('session expired')});
  expect(sessions).toBe(1);
  expect(await f.call()).toMatchObject({ok: true});
  expect(sessions).toBe(2);
  expect(f.requests.filter(request => request.message?.method === 'tools/call')).toHaveLength(2);
 } finally { await f.close(); }
});

it.each(['eof', 'disconnect'])('resumes a tool response after %s with the last complete SSE event ID', async mode => {
 let operationId: string | number | undefined;
 let original: ServerResponse | undefined;
 const progress: unknown[] = [];
 const progressFrame = 'id: accepted\r\ndata: ';
 const f = await httpFixture(({method, headers, message}, response) => {
  if (method === 'DELETE') { response.writeHead(204).end(); return; }
  if (message?.method === 'initialize') { initialize(response, message.id, 'resumed-session'); return; }
  if (message?.method === 'notifications/initialized') { response.writeHead(202).end(); return; }
  if (method === 'GET') {
   if (!headers['last-event-id']) { response.writeHead(405).end(); return; }
   expect(headers).toMatchObject({'last-event-id': 'accepted', 'mcp-session-id': 'resumed-session', accept: 'text/event-stream'});
   response.writeHead(200, {'content-type': 'text/event-stream'});
   response.write('event: server-note\ndata: status only\n\n');
   // An inclusive replay repeats the last acknowledged event. It must be ignored.
   response.write(progressFrame + JSON.stringify({jsonrpc: '2.0', method: 'notifications/progress',
    params: {progressToken: operationId, progress: 99}}) + '\r\n\r\n');
   response.write('id: next\ndata: ' + JSON.stringify({jsonrpc: '2.0', method: 'notifications/progress',
    params: {progressToken: operationId, progress: 2}}) + '\n\n');
   response.write('data: {"jsonrpc":"2.0","id":999,"result":{"ignored":true}}\n\n');
   response.end('id: done\ndata: ' + JSON.stringify({jsonrpc: '2.0', id: operationId, result: {content: [{text: 'Recovered result'}]}}) + '\n\n');
   return;
  }
  expect(message?.method).toBe('tools/call');
  operationId = message?.id;
  original = response;
  response.writeHead(200, {'content-type': 'text/event-stream'});
  response.write(progressFrame + JSON.stringify({jsonrpc: '2.0', method: 'notifications/progress',
   params: {progressToken: operationId, progress: 1}}) + '\r\n\r\n');
  if (mode === 'eof') response.end('id: partial\ndata: {"unfinished":');
 });
 try {
  const result = await f.call(undefined, event => {
   progress.push(event);
   if (mode === 'disconnect' && progress.length === 1) original?.destroy();
  });
  expect(result).toMatchObject({ok: true, data: {content: [{text: 'Recovered result'}]}});
  expect(progress).toEqual([{progress: 1}, {progress: 2}]);
  expect(f.requests.filter(request => request.message?.method === 'tools/call')).toHaveLength(1);
  expect(f.requests.filter(request => request.headers['last-event-id'])).toHaveLength(1);
 } finally { await f.close(); }
});

it('stops reconnecting and cancels the original MCP operation when interrupted during the resumed GET', async () => {
 let sawResume!: () => void;
 const resumed = new Promise<void>(resolve => { sawResume = resolve; });
 const f = await httpFixture(({method, headers, message}, response) => {
  if (message?.method === 'initialize') { initialize(response, message.id, 'interrupt-resume'); return; }
  if (method === 'GET') {
   if (!headers['last-event-id']) { response.writeHead(405).end(); return; }
   response.writeHead(200, {'content-type': 'text/event-stream'}).flushHeaders();
   sawResume();
   return;
  }
  if (message?.method !== 'tools/call') { response.writeHead(202).end(); return; }
  response.writeHead(200, {'content-type': 'text/event-stream'}).end('id: resume-here\n\n');
 });
 try {
  const controller = new AbortController();
  const running = f.call(controller.signal);
  await resumed;
  controller.abort();
  expect(await running).toEqual({ok: false, error: 'MCP operation cancelled'});
  await expect.poll(() => f.requests.find(request => request.message?.method === 'notifications/cancelled')?.message?.params)
   .toMatchObject({requestId: f.requests.find(request => request.message?.method === 'tools/call')?.message?.id});
  expect(f.requests.filter(request => request.headers['last-event-id'] === 'resume-here')).toHaveLength(1);
 } finally { await f.close(); }
});

it('bounds resume attempts after a cursor-only event while retaining the request ID', async () => {
 const f = await httpFixture(({method, headers, message}, response) => {
  if (message?.method === 'initialize') { initialize(response, message.id, 'retry-session'); return; }
  if (method === 'GET') { response.writeHead(headers['last-event-id'] ? 503 : 405).end(); return; }
  if (message?.method !== 'tools/call') { response.writeHead(202).end(); return; }
  response.writeHead(200, {'content-type': 'text/event-stream'}).end('id: primed\ndata:\n\n');
 });
 try {
  expect(await f.call()).toMatchObject({ok: false, error: 'MCP HTTP closed without the expected JSON-RPC response'});
  const original = f.requests.filter(request => request.message?.method === 'tools/call');
  expect(original).toHaveLength(1);
  expect(f.requests.filter(request => request.headers['last-event-id'] === 'primed')).toHaveLength(3);
  await expect.poll(() => f.requests.find(request => request.message?.method === 'notifications/cancelled')?.message?.params)
   .toMatchObject({requestId: original[0].message?.id});
 } finally { await f.close(); }
});

it('answers server requests on the optional session event stream without using it for tool results', async () => {
 const f = await httpFixture(({method, message}, response) => {
  if (method === 'GET') {
   response.writeHead(200, {'content-type': 'text/event-stream'});
   response.write('data: {"jsonrpc":"2.0","method":"ping","id":"session-ping"}\n\n');
   return;
  }
  if (method === 'DELETE' || message?.method === 'notifications/initialized') { response.writeHead(202).end(); return; }
  if (message?.method === 'initialize') { initialize(response, message.id, 'events-session'); return; }
  if (message?.id === 'session-ping') {
   expect(message.result).toEqual({});
   response.writeHead(202).end();
   return;
  }
  replyJson(response, message?.id, {content: [{text: 'POST result'}]});
 });
 try {
  expect(await f.call()).toMatchObject({ok: true, data: {content: [{text: 'POST result'}]}});
  await expect.poll(() => f.requests.some(request => request.message?.id === 'session-ping'), {timeout: 2000}).toBe(true);
  expect(f.requests.find(request => request.method === 'GET')?.headers).toMatchObject({
   accept: 'text/event-stream', 'mcp-session-id': 'events-session',
  });
 } finally { await f.close(); }
});

it('does not follow an HTTP redirect or disclose its destination or configured header', async () => {
 const f = await httpFixture(({path}, response) => {
  expect(path).toBe('/mcp');
  response.writeHead(307, {location: '/redirect-target?token=private-location'}).end();
 });
 try {
  expect(await f.call()).toEqual({ok: false, error: 'MCP HTTP request failed (307)'});
  expect(f.requests).toHaveLength(1);
 } finally { await f.close(); }
});

it('cancels the active HTTP request and terminates the session when the turn is interrupted', async () => {
 let observeStart!: (id: number | string | undefined) => void;
 let observeEnd!: () => void;
 const started = new Promise<number | string | undefined>(resolve => { observeStart = resolve; });
 const ended = new Promise<void>(resolve => { observeEnd = resolve; });
 const f = await httpFixture(({method, message}, response) => {
  if (method === 'GET') { response.writeHead(405).end(); return; }
  if (method === 'DELETE') { response.writeHead(204).end(); observeEnd(); return; }
  if (message?.method === 'initialize') { initialize(response, message.id, 'cancel-session'); return; }
  if (message?.method === 'tools/call') {
   response.writeHead(200, {'content-type': 'text/event-stream'}).flushHeaders();
   observeStart(message.id);
   return;
  }
  response.writeHead(202).end();
 });
 try {
  const controller = new AbortController();
  const result = f.call(controller.signal);
  const requestId = await started;
  controller.abort();
  expect(await result).toMatchObject({ok: false, error: 'MCP operation cancelled'});
  await ended;
  expect(f.requests.find(request => request.message?.method === 'notifications/cancelled')?.message?.params)
   .toMatchObject({requestId});
  expect(f.requests.at(-1)).toMatchObject({method: 'DELETE', headers: {'mcp-session-id': 'cancel-session'}});
 } finally { await f.close(); }
});

it('uses the announced same-origin POST endpoint and shares JSON-RPC responses over legacy SSE', async () => {
 let stream: ServerResponse | undefined;
 const f = await httpFixture(({method, path, headers, message}, response) => {
  expect(headers.authorization).toBe('Bearer fixture-only');
  if (method === 'GET') {
   expect(path).toBe('/mcp');
   expect(headers.accept).toBe('text/event-stream');
   stream = response;
   response.writeHead(200, {'content-type': 'text/event-stream'});
   response.write('event: endpoint\r\ndata: /messages?session=fixture\r\n\r\n');
   return;
  }
  expect({method, path}).toEqual({method: 'POST', path: '/messages?session=fixture'});
  response.writeHead(202).end();
  const send = (payload: Record<string, unknown>) => stream!.write('event: message\ndata: ' + JSON.stringify({jsonrpc: '2.0', ...payload}) + '\n\n');
  if (message?.method === 'initialize') {
   expect(message.params?.protocolVersion).toBe('2024-11-05');
   send({id: message.id, result: {protocolVersion: '2024-11-05', capabilities: {tools: {}}, serverInfo: {name: 'fixture', version: '1'}}});
  }
  if (message?.method === 'tools/call') {
   send({method: 'notifications/progress', params: {progressToken: message.id, progress: 1}});
   send({id: message.id, result: {content: [{text: unicode}]}});
  }
 }, 'sse');
 const progress: unknown[] = [];
 try {
  expect(await f.call(undefined, event => progress.push(event))).toMatchObject({ok: true, data: {content: [{text: unicode}]}});
  expect(await f.call()).toMatchObject({ok: true});
  expect(progress).toEqual([{progress: 1}]);
  await dispose();
  await expect.poll(() => stream?.destroyed).toBe(true);
 } finally { await f.close(); }
 expect(f.requests.filter(request => request.method === 'GET')).toHaveLength(1);
 expect(f.requests.map(request => request.message?.method)).toEqual([undefined, 'initialize', 'notifications/initialized', 'tools/call', 'tools/call']);
});

it.each(['//other.invalid/messages', 'http://fixture:secret@localhost/messages', '/messages#invalid'])('rejects a legacy SSE endpoint %s before sending credentials or messages to it', async endpoint => {
 const f = await httpFixture(({method}, response) => {
  expect(method).toBe('GET');
  response.writeHead(200, {'content-type': 'text/event-stream'}).end(`event: endpoint\ndata: ${endpoint}\n\n`);
 }, 'sse');
 try {
  expect(await f.call()).toEqual({ok: false, error: 'MCP SSE supplied an invalid or cross-origin POST endpoint'});
  expect(f.requests.map(request => request.method)).toEqual(['GET']);
 } finally { await f.close(); }
});

it('fails a pending legacy call on stream closure and opens a new connection on the next explicit call', async () => {
 let stream: ServerResponse;
 let calls = 0;
 const f = await httpFixture(({method, message}, response) => {
  if (method === 'GET') {
   stream = response;
   response.writeHead(200, {'content-type': 'text/event-stream'});
   response.write('event: endpoint\ndata: /messages\n\n');
   return;
  }
  response.writeHead(202).end();
  const send = (result: unknown) => stream.write('data: ' + JSON.stringify({jsonrpc: '2.0', id: message?.id, result}) + '\n\n');
  if (message?.method === 'initialize') send({protocolVersion: '2024-11-05', capabilities: {tools: {}}});
  if (message?.method === 'tools/call') {
   if (++calls === 1) stream.end();
   else send({content: [{text: 'Fresh connection'}]});
  }
 }, 'sse');
 try {
  expect(await f.call()).toEqual({ok: false, error: 'MCP SSE event stream closed'});
  expect(calls).toBe(1);
  expect(await f.call()).toMatchObject({ok: true, data: {content: [{text: 'Fresh connection'}]}});
  expect(calls).toBe(2);
  expect(f.requests.filter(request => request.method === 'GET')).toHaveLength(2);
 } finally { await f.close(); }
});
