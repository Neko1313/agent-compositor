import {afterEach, expect, it} from 'vitest';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ScriptedProvider, type ScriptedStep} from '@agent-compositor/core';
import {buildApp, type BuiltApp} from '../src/build.js';
import {mcpCallTool} from '../../../plugins/mcp/tools.js';

const roots: string[] = [], apps: BuiltApp[] = [];
const savedConfig = process.env.AGENT_MCP_CONFIG;
afterEach(async () => {
 for (const app of apps.splice(0)) await app.close();
 for (const root of roots.splice(0)) await rm(root, {recursive: true, force: true});
 if (savedConfig === undefined) delete process.env.AGENT_MCP_CONFIG; else process.env.AGENT_MCP_CONFIG = savedConfig;
});
const cursor = 'opaque/page-2+==';
const definition = {
 name: 'lookup', title: 'Lookup a ticket', description: 'Read one ticket',
 inputSchema: {type: 'object', properties: {ticket: {type: 'string', pattern: '^PROJECT-[0-9]+$'}}, required: ['ticket'], additionalProperties: false},
 outputSchema: {type: 'object', properties: {title: {type: 'string'}}, required: ['title']},
 annotations: {readOnlyHint: true}, _meta: {fixture: 'preserved'},
};
interface ResourceFixture {
 pages: unknown[];
 templates: unknown;
 read: unknown;
}
interface ExtraFixtures {
 resources?: ResourceFixture;
 prompts?: {pages: unknown[]; get: unknown};
 approve?: boolean;
 progress?: boolean;
 completion?: {result: unknown; protocolVersion?: string; invalidate?: boolean};
}
async function fixture(pages: unknown[], callResult: unknown = {content: [{type: 'text', text: 'Ticket found'}], structuredContent: {title: 'Implement discovery'}}, steps: ScriptedStep[] = [], changeOn?: 'tools/list' | 'tools/call', extra: ExtraFixtures = {}) {
 delete process.env.AGENT_MCP_CONFIG;
 const cwd = await mkdtemp(join(tmpdir(), 'mcp-discovery-'));roots.push(cwd);
 const server = join(cwd, 'server.cjs'), log = join(cwd, 'requests.jsonl');
 await writeFile(server, `const {createInterface}=require('node:readline'),fs=require('node:fs');
const pages=${JSON.stringify(pages)},callResult=${JSON.stringify(callResult)};
const changeOn=${JSON.stringify(changeOn)};
const {resources:resourceFixture,prompts:promptFixture,progress,completion}=${JSON.stringify(extra)};
let changed=false;
createInterface({input:process.stdin}).on('line',line=>{
 const r=JSON.parse(line);if(r.id===undefined)return;
 fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({method:r.method,params:r.params})+'\\n');
 const page=(changed?2:0)+(r.params.cursor===${JSON.stringify(cursor)}?1:0);
 const capabilities={tools:changeOn||resourceFixture?{listChanged:true}:{},...(resourceFixture?{resources:{listChanged:true}}:{}),...(promptFixture?{prompts:{listChanged:true}}:{}),...(completion?{completions:{}}:{})};
 let result;
 switch(r.method){
  case 'initialize': result={protocolVersion:completion?.protocolVersion??r.params.protocolVersion,capabilities,serverInfo:{name:'fixture',version:'1'}};break;
  case 'completion/complete':
   result=completion?.result;
   if(completion?.invalidate)process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/prompts/list_changed'})+'\\n');
   break;
  case 'tools/list': result=pages[page];break;
  case 'resources/list': result=resourceFixture?.pages[page];break;
  case 'resources/templates/list': result=resourceFixture?.templates;break;
  case 'resources/read':
   result=resourceFixture?.read;
   if(resourceFixture)process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/resources/list_changed'})+'\\n');
   break;
  case 'prompts/list': result=promptFixture?.pages[page];break;
  case 'prompts/get':
   result=promptFixture?.get;
   if(promptFixture)process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/prompts/list_changed'})+'\\n');
   break;
  default: result=callResult;
 }
 const response=JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n';
 if(progress&&r.method==='tools/call'){
  const token=r.params._meta?.progressToken;
  const update=(progressToken,progress,total,message)=>JSON.stringify({jsonrpc:'2.0',method:'notifications/progress',params:{progressToken,progress,total,message}})+'\\n';
  process.stdout.write(update(token+1000,1,3,'wrong token')+
   update(token,0.5,3,'Reading\\x1b[2J')+update(token,2,3,'coalesced')+
   update(token,1,3,'regression')+update(token,2.5,'invalid','invalid total')+
   update(token,3,3,'Finished remote work')+response+update(token,4,4,'late'));
  return;
 }
 if(r.method===changeOn&&!changed){
  changed=true;
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/tools/list_changed'})+'\\n'+response);
 }else process.stdout.write(response);
});`);
 await mkdir(join(cwd, '.agent-compositor'));
 await writeFile(join(cwd, '.agent-compositor/mcp.json'), JSON.stringify({mcpServers: {
  catalog: {command: process.execPath, args: [server]},
  unrelated: {command: join(cwd, 'must-not-start')},
 }}));
 await writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({enabledPlugins: ['mcp'], agent: {projectContext: false, fileReferences: false, skills: false}}));
 const provider = new ScriptedProvider(steps);
 const app = await buildApp({cwd, env: {HOME: cwd}, provider, pluginDirs: [join(process.cwd(), 'plugins/mcp')], agentHub: false});apps.push(app);
 const core = app.createCore(async () => extra.approve ?? true);
 const requests = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
 return {core, provider, requests};
}

it('preserves complete discovered schemas and cursors without fetching later pages or unrelated servers', async () => {
 const f = await fixture([{tools: [definition], nextCursor: cursor}, {tools: [{name: 'second', inputSchema: {type: 'object'}}]}]);
 const first = await f.core.invokeTool('mcp_call', {action: 'list', server: 'catalog'});
 expect(first).toMatchObject({ok: true, output: {servers: [{name: 'catalog', tools: [definition], nextCursor: cursor}]}});
 expect((first.output as any).servers).toHaveLength(1);
 expect((await f.requests()).filter(r => r.method === 'tools/list')).toEqual([{method: 'tools/list', params: {}}]);
 const second = await f.core.invokeTool('mcp_call', {action: 'list', server: 'catalog', cursor});
 expect(second).toMatchObject({ok: true, output: {servers: [{name: 'catalog', tools: [{name: 'second', inputSchema: {type: 'object'}}]}]}});
 expect((second.output as any).servers[0]).not.toHaveProperty('nextCursor');
 expect((await f.requests()).filter(r => r.method === 'tools/list')).toHaveLength(2);
 expect((await f.requests()).at(-1)).toEqual({method: 'tools/list', params: {cursor}});
 expect(f.provider.requests).toHaveLength(0);
});

it('invalidates cursors and guarded calls after an advertised MCP catalog change', async () => {
 const f = await fixture([
  {tools: [definition], nextCursor: cursor}, {tools: [{name: 'old-extra'}]},
  {tools: [{name: 'current'}], nextCursor: cursor}, {tools: [{name: 'current-extra'}]},
 ], undefined, [], 'tools/call');
 const list = {action: 'list', server: 'catalog'};
 const call = {action: 'call', server: 'catalog', tool: 'lookup'};
 const first = await f.core.invokeTool('mcp_call', list);
 expect(first).toMatchObject({ok: true, output: {servers: [{tools: [definition], nextCursor: expect.any(String), catalogRevision: expect.any(String)}]}});
 const [old] = (first.output as {servers: {nextCursor: string; catalogRevision: string}[]}).servers;
 expect(old.nextCursor).not.toBe(cursor);
 expect(await f.core.invokeTool('mcp_call', {...list, cursor: old.nextCursor})).toMatchObject({
  ok: true, output: {servers: [{tools: [{name: 'old-extra'}], catalogRevision: old.catalogRevision}]},
 });
 expect(await f.core.invokeTool('mcp_call', {...call, catalogRevision: old.catalogRevision})).toMatchObject({ok: true});
 expect(await f.core.invokeTool('mcp_call', {...list, cursor: old.nextCursor})).toMatchObject({
  ok: true, output: {servers: [{error: expect.stringContaining('List this server again without a cursor')}]},
 });
 expect(await f.core.invokeTool('mcp_call', {...call, catalogRevision: old.catalogRevision})).toMatchObject({
  ok: false, error: expect.stringContaining('List this server again without a cursor'),
 });
 expect((await f.requests()).filter(r => ['tools/list', 'tools/call'].includes(r.method)).map(r => r.method))
  .toEqual(['tools/list', 'tools/list', 'tools/call']);
 const latest = await f.core.invokeTool('mcp_call', list);
 const [current] = (latest.output as {servers: {nextCursor: string; catalogRevision: string}[]}).servers;
 expect(latest).toMatchObject({ok: true, output: {servers: [{tools: [{name: 'current'}]}]}});
 expect(current.catalogRevision).not.toBe(old.catalogRevision);
 expect(current.nextCursor).not.toBe(old.nextCursor);
 expect(await f.core.invokeTool('mcp_call', {...list, cursor: current.nextCursor})).toMatchObject({
  ok: true, output: {servers: [{tools: [{name: 'current-extra'}], catalogRevision: current.catalogRevision}]},
 });
 expect((await f.requests()).filter(r => r.method === 'tools/list' && r.params.cursor)).toEqual([
  {method: 'tools/list', params: {cursor}}, {method: 'tools/list', params: {cursor}},
 ]);
});

it('discards a page when the MCP catalog changes while that page is in flight', async () => {
 const f = await fixture([{tools: [definition]}, {}, {tools: [{name: 'current'}]}], undefined, [], 'tools/list');
 const list = {action: 'list', server: 'catalog'};
 expect(await f.core.invokeTool('mcp_call', list)).toMatchObject({
  ok: true, output: {servers: [{error: expect.stringContaining('MCP tools catalog changed')}]},
 });
 expect(await f.core.invokeTool('mcp_call', list)).toMatchObject({
  ok: true, output: {servers: [{tools: [{name: 'current'}], catalogRevision: expect.any(String)}]},
 });
 expect((await f.requests()).filter(r => r.method === 'tools/list')).toHaveLength(2);
});

it('reports MCP execution errors as failures and retains structured diagnostics for correction', async () => {
 const result = {isError: true, content: [{type: 'text', text: 'Ticket does not exist'}], structuredContent: {field: 'ticket', code: 'NOT_FOUND'}};
 const f = await fixture([{tools: [definition]}], result);
 const response = await f.core.invokeTool('mcp_call', {action: 'call', server: 'catalog', tool: 'lookup', arguments: {ticket: 'PROJECT-42'}});
 expect(response).toMatchObject({ok: false, error: expect.stringContaining('NOT_FOUND')});
 expect(response.error).toContain('Ticket does not exist');
 expect(response.error).toContain('catalog');
});

it('keeps untargeted discovery compatible while isolating a failed server', async () => {
 const f = await fixture([{tools: [definition], nextCursor: cursor}]);
 const response = await f.core.invokeTool('mcp_call', {action: 'list'});
 expect(response).toMatchObject({ok: true, output: {servers: [
  {name: 'catalog', tools: [definition], nextCursor: cursor},
  {name: 'unrelated', error: expect.any(String)},
 ]}});
});

it.each([null, {tools: 'invalid'}, {tools: [{name: 4}]}, {tools: [], nextCursor: 42}])('reports malformed discovery data %j inline', async page => {
 const f = await fixture([page]);
 expect(await f.core.invokeTool('mcp_call', {action: 'list', server: 'catalog'})).toMatchObject({ok: true, output: {servers: [{name: 'catalog', error: expect.stringContaining('MCP tools/list')}]}});
});

it.each([
 null, [], {action: 'list', cursor}, {action: 'list', server: 'catalog', cursor: 42},
 {action: 'call', server: 'catalog', tool: 'lookup', cursor},
].map(args => ({args})))('rejects invalid gateway arguments $args before reading configuration', async ({args}) => {
 delete process.env.AGENT_MCP_CONFIG;
 let reads = 0;
 const result = await mcpCallTool.execute({cwd: '.', settings: async () => {reads++;return {mcpServers: {}};}}, args);
 expect(result).toMatchObject({ok: false});
 expect(reads).toBe(0);
});

it('delivers discovery schemas, an explicitly requested later page and structured results through the agent model contract', async () => {
 const value = {content: [{type: 'text', text: 'Ticket found'}], structuredContent: {title: 'Implement discovery'}, isError: false};
 const f = await fixture([{tools: [definition], nextCursor: cursor}, {tools: [{name: 'second', inputSchema: {type: 'object'}}]}], value, [
  {toolCalls: [{name: 'mcp_call', args: {action: 'list', server: 'catalog'}}]},
  {toolCalls: [{name: 'mcp_call', args: {action: 'list', server: 'catalog', cursor}}]},
  {toolCalls: [{name: 'mcp_call', args: {action: 'call', server: 'catalog', tool: 'lookup', arguments: {ticket: 'PROJECT-42'}}}]},
  {text: 'Found the ticket.'},
 ]);
 await f.core.submit('Find the ticket using the configured MCP server.');
 expect(f.core.failure).toBeUndefined();
 expect(f.provider.requests).toHaveLength(4);
 const toolData = (request: number) => JSON.parse(f.provider.requests[request].messages.filter(m => m.role === 'tool').at(-1)!.content);
 expect(toolData(1)).toEqual({servers: [{name: 'catalog', tools: [definition], nextCursor: cursor}]});
 expect(toolData(2)).toEqual({servers: [{name: 'catalog', tools: [{name: 'second', inputSchema: {type: 'object'}}]}]});
 expect(toolData(3)).toEqual(value);
 expect((await f.requests()).filter(r => r.method === 'tools/list')).toHaveLength(2);
 expect((await f.requests()).at(-1)).toEqual({method: 'tools/call', params: {name: 'lookup', arguments: {ticket: 'PROJECT-42'},
  _meta: {progressToken: expect.any(Number)}}});
});

it('publishes bounded progress for the active MCP call before its ordinary result', async () => {
 const f = await fixture([], undefined, [
  {toolCalls: [{name: 'mcp_call', args: {action: 'call', server: 'catalog', tool: 'lookup'}}]},
  {text: 'Done.'},
 ], undefined, {progress: true});
 const events: {event: string; input: Record<string, unknown>}[] = [];
 f.core.subscribe(event => {
  if (event.kind === 'catalog' && ['tool.call', 'tool.progress', 'tool.result'].includes(event.event)) events.push(event);
 });
 await f.core.submit('Read the ticket.');
 expect(events.map(event => event.event)).toEqual(['tool.call', 'tool.progress', 'tool.progress', 'tool.result']);
 const [call, first, last] = events;
 const owner = {tool: 'mcp_call', callId: call.input.callId, turnId: call.input.turnId};
 expect(first.input).toMatchObject({...owner, progress: 0.5, total: 3, message: 'Reading [2J'});
 expect(last.input).toMatchObject({...owner, progress: 3, total: 3, message: 'Finished remote work'});
 expect(JSON.stringify(f.provider.requests[1].messages)).not.toContain('Finished remote work');
});

it.each([null, 42, {isError: 'false'}])('rejects malformed call results %j', async result => {
 const f = await fixture([{tools: [definition]}], result);
 expect(await f.core.invokeTool('mcp_call', {action: 'call', server: 'catalog', tool: 'lookup'})).toMatchObject({ok: false, error: expect.stringContaining('MCP tools/call')});
});

it('records an MCP execution error as failed and supplies its diagnostics to the next model step', async () => {
 const f = await fixture([{tools: [definition]}], {isError: true, content: [{type: 'text', text: 'Ticket does not exist'}], structuredContent: {code: 'NOT_FOUND'}}, [
  {toolCalls: [{name: 'mcp_call', args: {action: 'call', server: 'catalog', tool: 'lookup', arguments: {ticket: 'PROJECT-42'}}}]},
  {text: 'The ticket lookup failed.'},
 ]);
 const results: unknown[] = [];
 f.core.subscribe(event => {if (event.kind === 'catalog' && event.event === 'tool.result') results.push(event.input);});
 await f.core.submit('Find the ticket.');
 expect(results).toContainEqual(expect.objectContaining({tool: 'mcp_call', ok: false}));
 expect(f.provider.requests).toHaveLength(2);
 const feedback = f.provider.requests[1].messages.filter(m => m.role === 'tool').at(-1)!.content;
 expect(feedback).toContain('NOT_FOUND');
 expect(feedback).toContain('Ticket does not exist');
});

const mcpPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/X1sAAAAASUVORK5CYII=';
const completePrompt = {
 action: 'complete', server: 'catalog', prompt: 'review', argument: {name: 'topic', value: 'q'},
};

it('offers prompt and resource-template suggestions as tool data without retrieving either', async () => {
 const completeResource = {action: 'complete', server: 'catalog', uriTemplate: 'report://{org}/{year}',
  argument: {name: 'year', value: ''}, arguments: {org: 'engineering'}};
 const completion = {values: ['quarterly', 'quarter'], total: 8, hasMore: true};
 const f = await fixture([], undefined, [{toolCalls: [{name: 'mcp_call', args: completeResource}]}, {text: 'Suggestions received'}], undefined, {
  prompts: {pages: [{prompts: [{name: 'review'}]}], get: {messages: []}}, completion: {result: {completion, _meta: {unrelated: 'private'}}},
 });
 const list = await f.core.invokeTool('mcp_call', {action: 'list_prompts', server: 'catalog'});
 expect(list).toMatchObject({ok: true, output: {promptServers: [{supportsCompletions: true, catalogRevision: expect.any(String)}]}});
 const {catalogRevision} = (list.output as {promptServers: {catalogRevision: string}[]}).promptServers[0];
 const promptRef = {type: 'ref/prompt', name: 'review'};
 const resourceRef = {type: 'ref/resource', uri: completeResource.uriTemplate};
 const call = await f.core.invokeTool('mcp_call', {...completePrompt, catalogRevision});
 expect(call.output).toEqual({server: 'catalog', ref: promptRef, argument: 'topic', completion});
 await f.core.submit('Suggest report topics');
 const data = f.provider.requests.at(-1)?.messages.filter(message => message.role === 'tool').at(-1)?.content;
 expect(data && JSON.parse(data)).toEqual({server: 'catalog', ref: resourceRef, argument: 'year', completion});
 expect((await f.requests()).slice(2)).toEqual([
  {method: 'completion/complete', params: {ref: promptRef, argument: {name: 'topic', value: 'q'}}},
  {method: 'completion/complete', params: {ref: resourceRef, argument: {name: 'year', value: ''}, context: {arguments: {org: 'engineering'}}}},
 ]);
});

it('checks permission and input before starting completion and rejects a missing capability before the RPC', async () => {
 const denied = await fixture([], undefined, [], undefined, {approve: false});
 expect(await denied.core.invokeTool('mcp_call', completePrompt)).toMatchObject({ok: false});
 await expect(denied.requests()).rejects.toMatchObject({code: 'ENOENT'});
 const unsupported = await fixture([]);
 const args = {...completePrompt, uriTemplate: 'report://{topic}'};
 expect(await unsupported.core.invokeTool('mcp_call', args)).toMatchObject({ok: false, error: expect.stringContaining('exactly one')});
 await expect(unsupported.requests()).rejects.toMatchObject({code: 'ENOENT'});
 expect(await unsupported.core.invokeTool('mcp_call', completePrompt)).toMatchObject({ok: false, error: expect.stringContaining('did not advertise completions')});
 expect((await unsupported.requests()).map(request => request.method)).toEqual(['initialize']);
});

it('sends simple completion on the older protocol and rejects unsupported context and malformed results', async () => {
 const f = await fixture([], undefined, [], undefined, {completion: {
  result: {completion: {values: Array.from({length: 101}, (_, index) => String(index))}}, protocolVersion: '2024-11-05',
 }});
 expect(await f.core.invokeTool('mcp_call', {...completePrompt, arguments: {org: 'engineering'}})).toMatchObject({
  ok: false, error: expect.stringContaining('version without completion context'),
 });
 expect(await f.core.invokeTool('mcp_call', completePrompt)).toMatchObject({
  ok: false, error: expect.stringContaining('invalid or oversized suggestions'),
 });
 expect((await f.requests()).map(request => request.method)).toEqual(['initialize', 'completion/complete']);
});

it('drops in-flight suggestions and rejects reuse after the referenced catalog changes', async () => {
 const f = await fixture([], undefined, [], undefined, {
  prompts: {pages: [{prompts: [{name: 'review'}]}], get: {messages: []}}, completion: {result: {completion: {values: ['old']}}, invalidate: true},
 });
 const list = await f.core.invokeTool('mcp_call', {action: 'list_prompts', server: 'catalog'});
 const {catalogRevision} = (list.output as {promptServers: {catalogRevision: string}[]}).promptServers[0];
 for (const _ of [1, 2]) {
  expect(await f.core.invokeTool('mcp_call', {...completePrompt, catalogRevision})).toMatchObject({
   ok: false, error: expect.stringContaining('prompts catalog changed'),
  });
 }
 expect((await f.requests()).filter(request => request.method === 'completion/complete')).toHaveLength(1);
});

it('prefetches a selected MCP template through the normal tool path before the first model request', async () => {
 const f = await fixture([], undefined, [{text: 'Template used.'}], undefined, {prompts: {
  pages: [], get: {messages: [
   {role: 'user', content: {type: 'text', text: 'Template text with @server-reference'}},
   {role: 'assistant', content: {type: 'image', mimeType: 'image/png', data: mcpPng}},
  ]},
 }});
 const command = '/mcp-prompt catalog review {"topic":"daily report"}';
 const reviews: unknown[] = [];
 f.core.host.registerPlugin({name:'mcp-expansion-review',version:'1.0.0',trust:'trusted'}, {
  'prompt.expansion.prepare': (event, $) => {
   reviews.push(event);
   return $.next({...event, additionalContext:['Reviewed selection']});
  },
 });
 await f.core.submit(command);
 expect(f.core.failure).toBeUndefined();
 expect(f.provider.requests).toHaveLength(1);
 const history = f.provider.requests[0].messages;
 const actual = history.filter(message => message.role === 'user');
 expect(actual).toHaveLength(1);
 expect(actual[0].content).toContain('Use the MCP prompt I selected');
 expect(actual[0].content).toContain('Reviewed selection');
 expect(reviews).toEqual([expect.objectContaining({kind:'mcp_prompt',name:'catalog:review',
  args:'{"topic":"daily report"}',source:'mcp',text:command})]);
 expect(actual[0].content).not.toContain('server-reference');
 expect(f.core.getMessages().find(message => message.role === 'user')?.userRequest).toBe(command);
 expect(history.at(-1)).toMatchObject({role: 'tool', name: 'mcp_call',
  content: expect.stringContaining('Template text with @server-reference'), images: [{mimeType: 'image/png', data: mcpPng}]});
 expect((await f.requests()).filter(r => r.method === 'prompts/get')).toEqual([
  {method: 'prompts/get', params: {name: 'review', arguments: {topic: 'daily report'}, _meta: {progressToken: expect.any(Number)}}},
 ]);
});

it('lets a prompt expansion hook block MCP retrieval before the server or provider is called', async () => {
 const f = await fixture([], undefined, [], undefined, {prompts: {pages: [], get: {messages: []}}});
 f.core.host.registerPlugin({name:'block-mcp-expansion',version:'1.0.0',trust:'trusted'}, {
  'prompt.expansion.prepare': () => ({drop:'Template blocked by fixture'}),
 });
 await f.core.submit('/mcp-prompt catalog review');
 expect(f.provider.requests).toHaveLength(0);
 await expect(f.requests()).rejects.toMatchObject({code:'ENOENT'});
});

it('stops /mcp-prompt before any model request when retrieval is declined', async () => {
 const f = await fixture([], undefined, [], undefined, {approve: false, prompts: {pages: [], get: {messages: []}}});
 await f.core.submit('/mcp-prompt catalog review');
 expect(f.core.failure).toContain('denied');
 expect(f.provider.requests).toHaveLength(0);
 await expect(f.requests()).rejects.toMatchObject({code: 'ENOENT'});
});

it('rejects malformed prompt commands without starting MCP or sending a model request', async () => {
 const f = await fixture([]);
 await f.core.submit('/mcp-prompt catalog review {"topic":14}');
 expect(f.provider.requests).toHaveLength(0);
 await expect(f.requests()).rejects.toMatchObject({code: 'ENOENT'});
});

it('discovers paged MCP prompts and retrieves their messages as tool data', async () => {
 const list = {action: 'list_prompts', server: 'catalog'};
 const get = {action: 'get_prompt', server: 'catalog', prompt: 'review',
  arguments: {topic: 'quarterly summary'}, catalogRevision: ''};
 const prompt = {name: 'review', description: 'Review a report', arguments: [{name: 'topic', required: true}]};
 const firstMessage = {role: 'user', content: {type: 'text', text: 'MCP template content'}};
 const resource = {uri: 'report://quarterly', text: 'Notes from the source'};
 const secondMessage = {role: 'assistant', content: {type: 'resource', resource}};
 const f = await fixture([], undefined, [
  {toolCalls: [{name: 'mcp_call', args: get}]},
  {text: 'Retrieved the review template.'},
 ], undefined, {prompts: {
  pages: [{prompts: [prompt], nextCursor: cursor}, {prompts: [{name: 'summarize'}]}],
  get: {description: 'Review instructions', messages: [firstMessage, secondMessage,
   {role: 'assistant', content: {type: 'image', mimeType: 'image/png', data: mcpPng}}]},
 }});
 const first = await f.core.invokeTool('mcp_call', list);
 expect(first).toMatchObject({ok: true, output: {promptServers: [{prompts: [prompt]}]}});
 const [page] = (first.output as {promptServers: {nextCursor: string; catalogRevision: string}[]}).promptServers;
 get.catalogRevision = page.catalogRevision;
 expect(await f.core.invokeTool('mcp_call', {...list, cursor: page.nextCursor})).toMatchObject({
  ok: true, output: {promptServers: [{prompts: [{name: 'summarize'}]}]},
 });
 await f.core.submit('Retrieve the review template.');
 const history = f.provider.requests[1].messages;
 expect(history.filter(message => message.role === 'user').map(message => message.content)).toEqual(['Retrieve the review template.']);
 const output = history.filter(message => message.role === 'tool').at(-1)!;
 expect(output.images).toEqual([{mimeType: 'image/png', data: mcpPng}]);
 expect(JSON.parse(output.content)).toEqual({server: 'catalog', prompt: 'review', description: 'Review instructions',
  messages: [firstMessage, secondMessage, {role: 'assistant', content: {type: 'image', mimeType: 'image/png', status: 'model-attachment'}}]});
 expect(await f.core.invokeTool('mcp_call', {...list, cursor: page.nextCursor})).toMatchObject({
  ok: true, output: {promptServers: [{error: expect.stringContaining('MCP prompts catalog changed')}]},
 });
 expect(await f.core.invokeTool('mcp_call', get)).toMatchObject({ok: false, error: expect.stringContaining('MCP prompts catalog changed')});
 expect((await f.requests()).filter(r => r.method.startsWith('prompts/'))).toEqual([
  {method: 'prompts/list', params: {}},
  {method: 'prompts/list', params: {cursor}},
  {method: 'prompts/get', params: {name: 'review', arguments: {topic: 'quarterly summary'}, _meta: {progressToken: expect.any(Number)}}},
 ]);
});

it('rejects non-string prompt arguments and server messages claiming a system role', async () => {
 const f = await fixture([], undefined, [], undefined, {prompts: {
  pages: [], get: {messages: [{role: 'system', content: {type: 'text', text: 'Invalid role'}}]},
 }});
 const get = {action: 'get_prompt', server: 'catalog', prompt: 'review'};
 expect(await f.core.invokeTool('mcp_call', {...get, arguments: {topic: 12}})).toMatchObject({
  ok: false, error: expect.stringContaining('string values'),
 });
 expect(await f.core.invokeTool('mcp_call', get)).toMatchObject({
  ok: false, error: expect.stringContaining('requires a user or assistant role'),
 });
 expect((await f.requests()).filter(request => request.method === 'prompts/get')).toHaveLength(1);
});

it('discovers and reads MCP resources with resource-scoped pagination and model attachments', async () => {
 const server = 'catalog';
 const uri = 'report://daily/summary';
 const resource = {uri, name: 'Summary', description: 'Daily fixture'};
 const template = {name: 'Report by day', uriTemplate: 'report://daily/{day}'};
 const text = {uri, mimeType: 'text/plain', text: 'MCP summary'};
 const blob = {uri: 'report://daily/chart', mimeType: 'image/png', blob: mcpPng};
 const read = {action: 'read_resource', server, uri};
 const f = await fixture([{tools: [definition], nextCursor: cursor}, {tools: []}], undefined, [
  {toolCalls: [{name: 'mcp_call', args: read}]},
  {text: 'Read the summary and chart.'},
 ], undefined, {resources: {
  pages: [{resources: [resource], nextCursor: cursor}, {resources: []}],
  templates: {resourceTemplates: [template]}, read: {contents: [text, blob]},
 }});
 const list = {action: 'list_resources', server};
 const tools = await f.core.invokeTool('mcp_call', {action: 'list', server});
 const [toolPage] = (tools.output as {servers: {nextCursor: string}[]}).servers;
 const first = await f.core.invokeTool('mcp_call', list);
 expect(first).toMatchObject({ok: true, output: {resourceServers: [{name: server, resources: [resource], nextCursor: expect.any(String)}]}});
 const [resourcePage] = (first.output as {resourceServers: {nextCursor: string}[]}).resourceServers;
 expect(await f.core.invokeTool('mcp_call', {action: 'list_resource_templates', server, cursor: resourcePage.nextCursor})).toMatchObject({
  ok: true, output: {resourceServers: [{error: expect.stringContaining('List this server again')}]},
 });
 expect(await f.core.invokeTool('mcp_call', {...list, cursor: resourcePage.nextCursor})).toMatchObject({
  ok: true, output: {resourceServers: [{resources: []}]},
 });
 expect(await f.core.invokeTool('mcp_call', {action: 'list_resource_templates', server})).toMatchObject({
  ok: true, output: {resourceServers: [{resourceTemplates: [template]}]},
 });

 await f.core.submit('Read the discovered report.');
 const message = f.provider.requests[1].messages.filter(item => item.role === 'tool').at(-1)!;
 expect(message.images).toEqual([{mimeType: 'image/png', data: mcpPng}]);
 expect(JSON.parse(message.content)).toEqual({server, contents: [text, {uri: blob.uri, mimeType: blob.mimeType, blobStatus: 'model-attachment'}]});
 expect(await f.core.invokeTool('mcp_call', {...list, cursor: resourcePage.nextCursor})).toMatchObject({
  ok: true, output: {resourceServers: [{error: expect.stringContaining('List this server again')}]},
 });
 expect(await f.core.invokeTool('mcp_call', {action: 'list', server, cursor: toolPage.nextCursor})).toMatchObject({
  ok: true, output: {servers: [{tools: []}]},
 });
 expect((await f.requests()).filter(request => request.method.startsWith('resources/'))).toEqual([
  {method: 'resources/list', params: {}},
  {method: 'resources/list', params: {cursor}},
  {method: 'resources/templates/list', params: {}},
  {method: 'resources/read', params: {uri, _meta: {progressToken: expect.any(Number)}}},
 ]);
});

it('requires advertised resource support and rejects malformed read results', async () => {
 const read = {action: 'read_resource', server: 'catalog', uri: 'report://daily/summary'};
 const unsupported = await fixture([]);
 expect(await unsupported.core.invokeTool('mcp_call', read)).toMatchObject({ok: false, error: expect.stringContaining('did not advertise resources')});
 expect((await unsupported.requests()).some(request => request.method === 'resources/read')).toBe(false);
 const malformed = await fixture([], undefined, [], undefined, {resources: {
  pages: [], templates: {}, read: {contents: [{uri: read.uri, text: 'Ambiguous', blob: mcpPng}]},
 }});
 const result = await malformed.core.invokeTool('mcp_call', read);
 expect(result).toMatchObject({ok: false, error: expect.stringContaining('exactly one text or blob field')});
 expect(result.error).not.toContain(mcpPng);
});

it('identifies the originating server of a resource link and reads it only on a separate tool call', async () => {
 const server = 'catalog';
 const link = {type: 'resource_link', name: 'Report', uri: 'https://mcp-fixture.invalid/daily',
  description: 'Available from the MCP server', server: 'unrelated'};
 const call = {action: 'call', server, tool: 'lookup'};
 const read = {action: 'read_resource', server, uri: link.uri};
 const contents = [{uri: link.uri, text: 'Daily report from stdio'}];
 const f = await fixture([], {content: [link]}, [
  {toolCalls: [{name: 'mcp_call', args: call}]},
  {toolCalls: [{name: 'mcp_call', args: read}]},
  {text: 'Read the report'},
 ], undefined, {resources: {pages: [], templates: {}, read: {contents}}});
 expect(await f.core.invokeTool('mcp_call', call)).toMatchObject({ok: true, output: {content: [{...link, server}]}});
 expect((await f.requests()).map(request => request.method)).toEqual(['initialize', 'tools/call']);
 await f.core.submit('Find and read the report.');
 const toolDataAt = (step: number) => JSON.parse(f.provider.requests[step].messages.filter(item => item.role === 'tool').at(-1)!.content);
 expect(toolDataAt(1)).toEqual({content: [{...link, server}]});
 expect(toolDataAt(2)).toEqual({server, contents});
 expect((await f.requests()).map(request => request.method)).toEqual(['initialize', 'tools/call', 'tools/call', 'resources/read']);
 expect((await f.requests()).at(-1)?.params).toEqual({uri: link.uri, _meta: {progressToken: expect.any(Number)}});
});

it('projects embedded text and shares the one-image budget with standalone MCP images', async () => {
 const args = {action: 'call', server: 'catalog', tool: 'lookup'};
 const text = {type: 'resource', resource: {uri: 'report://daily/summary', mimeType: 'text/plain', text: 'Inline report'}};
 const chart = {uri: 'report://daily/chart', mimeType: 'image/png'};
 const document = {uri: 'report://daily/archive', mimeType: 'application/octet-stream'};
 const image = {type: 'image', mimeType: 'image/png', status: 'omitted'};
 const f = await fixture([], {content: [text,
  {type: 'resource', resource: {...document, blob: 'U0VDUkVU'}},
  {type: 'resource', resource: {...chart, blob: mcpPng}},
  {type: 'image', mimeType: image.mimeType, data: mcpPng},
 ]}, [{toolCalls: [{name: 'mcp_call', args}]}, {text: 'Resources received'}]);
 await f.core.submit('Read the embedded report.');
 const message = f.provider.requests[1].messages.find(item => item.role === 'tool')!;
 expect(message.images).toEqual([{mimeType: chart.mimeType, data: mcpPng}]);
 const omitted = {type: 'resource', resource: {...document, blobStatus: 'omitted'}};
 expect(JSON.parse(message.content)).toEqual({content: [text, omitted,
  {type: 'resource', resource: {...chart, blobStatus: 'model-attachment'}}, image,
 ]});
 const independent = await f.core.invokeTool('mcp_call', args);
 expect(independent.output).toEqual({content: [text, omitted,
  {type: 'resource', resource: {...chart, blobStatus: 'omitted'}}, image,
 ]});
});

it('rejects malformed resource links and ambiguous embedded resource contents', async () => {
 const cases = [
  {block: {type: 'resource_link', name: 'Relative', uri: '../local'}, message: 'requires an absolute URI and a name'},
  {block: {type: 'resource', resource: {uri: 'report://chart', text: 'Ambiguous', blob: mcpPng}}, message: 'exactly one text or blob field'},
 ];
 for (const {block, message} of cases) {
  const f = await fixture([], {content: [block]});
  const result = await f.core.invokeTool('mcp_call', {action: 'call', server: 'catalog', tool: 'lookup'});
  expect(result).toMatchObject({ok: false, error: expect.stringContaining(message)});
  expect(result.error).not.toContain(mcpPng);
 }
});

it('routes the first admissible MCP image to model context while keeping ordinary results textual', async () => {
 const args = {action: 'call', server: 'catalog', tool: 'lookup'};
 const text = {type: 'text', text: 'Saved chart'};
 const png = {type: 'image', mimeType: 'image/png', data: mcpPng};
 const invalid = {type: 'image', mimeType: 'image/png', data: 'INVALID_BINARY_MARKER'};
 const result = {content: [text, invalid, png, png], structuredContent: {name: 'chart'}};
 const f = await fixture([{tools: [definition]}], result, [
  {toolCalls: [{name: 'mcp_call', args}]},
  {text: 'I received the chart.'},
 ]);
 const observations: unknown[] = [];
 f.core.subscribe(event => {if (event.kind === 'catalog' && event.event === 'tool.result') observations.push(event.input);});
 await f.core.submit('Inspect the saved chart.');
 const message = f.provider.requests[1].messages.find(item => item.role === 'tool');
 expect(message?.images).toEqual([{mimeType: 'image/png', data: mcpPng}]);
 const omitted = {type: 'image', mimeType: 'image/png', status: 'omitted'};
 const projected = {content: [text, omitted, {...omitted, status: 'model-attachment'}, omitted], structuredContent: {name: 'chart'}};
 expect(JSON.parse(message!.content)).toEqual(projected);
 expect(observations).toContainEqual(expect.objectContaining({tool: 'mcp_call', output: projected}));
 expect(JSON.stringify(observations)).not.toContain(mcpPng);
 const independent = await f.core.invokeTool('mcp_call', args);
 expect(independent).toMatchObject({ok: true, output: {...projected, content: [text, omitted, omitted, omitted]}});
 expect(JSON.stringify(independent)).not.toContain(mcpPng);
});

it('preserves MCP error diagnostics while omitting image bytes', async () => {
 const f = await fixture([{tools: [definition]}], {
  isError: true,
  content: [{type: 'text', text: 'Partial chart failed'}, {type: 'image', mimeType: 'image/png', data: mcpPng},
   {type: 'resource', resource: {uri: 'report://chart', mimeType: 'image/png', blob: mcpPng}}],
  structuredContent: {code: 'CHART_FAILED'},
 });
 const result = await f.core.invokeTool('mcp_call', {action: 'call', server: 'catalog', tool: 'lookup'});
 expect(result).toMatchObject({ok: false, error: expect.stringContaining('Partial chart failed')});
 expect(result.error).toContain('CHART_FAILED');
 expect(result.error).toContain('"status":"omitted"');
 expect(result.error).toContain('"blobStatus":"omitted"');
 expect(result.error).not.toContain(mcpPng);
});
