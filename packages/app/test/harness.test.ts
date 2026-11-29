import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { WorkflowEngine } from '../../../plugins/workflows/engine.js';
import { discoverCapabilities, ProviderRouter } from '@agent-compositor/provider';
import { AgentCore, ScriptedProvider, AGENT_INSTRUCTIONS } from '@agent-compositor/core';
import { TokenBudget, compactTranscript, summarizeChunks, estimateTokens } from '@agent-compositor/context';
import {buildAppWithPlugins as buildApp} from './plugin-fixture.js';
const roots: string[] = [];
afterEach(async () => { for (const d of roots.splice(0))
    await rm(d, { recursive: true, force: true }); });
async function temp() { const d = await mkdtemp(join(tmpdir(), 'harness-')); roots.push(d); return d; }
const signal = new AbortController().signal;
describe('effective model context', () => {
    it('resolves explicit, Ollama runtime, native metadata and fallback limits without paid calls', async () => {
        const calls: string[] = [];
        const fetcher = vi.fn(async (url: any) => { calls.push(String(url)); return Response.json(String(url).endsWith('/api/ps') ? { models: [{ name: 'local', context_length: 4096 }] } : { model_info: { 'llama.context_length': 131072 }, parameters: 'num_ctx 8192' }); }) as unknown as typeof fetch;
        const p = { baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'local', metadataProvider: 'ollama' as const, fetch: fetcher };
        expect(await discoverCapabilities({ ...p, contextWindow: 16384 }, signal)).toMatchObject({ contextWindow: 16384, source: 'configured' });
        expect(calls).toHaveLength(0);
        expect(await discoverCapabilities(p, signal)).toMatchObject({ contextWindow: 4096, source: 'provider' });
        expect(calls).toHaveLength(2);
        expect(await discoverCapabilities({ ...p, metadataProvider: undefined }, signal)).toMatchObject({ source: 'fallback' });
        expect(await discoverCapabilities({ ...p, type: 'gemini', metadataProvider: undefined, fetch: (async () => Response.json({ inputTokenLimit: 100000, outputTokenLimit: 8192 })) as typeof fetch }, signal)).toMatchObject({ contextWindow: 100000, maxOutputTokens: 8192 });
        expect(await discoverCapabilities({ ...p, fetch: (async () => { throw Error('offline'); }) as typeof fetch }, signal)).toMatchObject({ source: 'fallback' });
        const router = new ProviderRouter({ default: { ...p, contextWindow: 4096 }, large: { ...p, contextWindow: 64000 } });
        expect((await router.capabilities(signal)).contextWindow).toBe(4096);
        router.select('large');
        expect((await router.capabilities(signal)).contextWindow).toBe(64000);
        expect((await router.capabilities(signal, 'default')).contextWindow).toBe(4096);
    });
    it('bounds summary inputs, preserves tool pairs, preserves transcript on failure and rejects larger summaries', async () => {
        const rows: any[] = [{ role: 'system', content: 'rules' }, { role: 'user', content: 'a'.repeat(3000) }, { role: 'assistant', content: 'answer' }, { role: 'user', content: 'b'.repeat(3000) }, { role: 'assistant', content: '', toolCalls: [{ id: 't', name: 'read', args: {} }] }, { role: 'tool', toolCallId: 't', content: 'value' }, { role: 'user', content: 'continue' }];
        const result = await compactTranscript(rows, async () => 'Goal: fix issue. Next: verify.', { keepTail: 2 });
        expect(result.foldedCount).toBeGreaterThan(0);
        const call = result.messages.findIndex((m: any) => m.toolCalls?.[0]?.id === 't');
        expect(call).toBeGreaterThan(0);
        expect((result.messages[call + 1] as any).toolCallId).toBe('t');
        expect((await compactTranscript(rows, async () => { throw Error('offline'); }, { keepTail: 2 })).messages).toBe(rows);
        expect((await compactTranscript(rows, async () => 'z'.repeat(10000), { keepTail: 2 })).foldedCount).toBe(0);
        const chunks: string[] = [];
        expect(await summarizeChunks(rows, async (text) => { chunks.push(text); return 'short'; }, 1024)).toContain('short');
        expect(chunks.length).toBeGreaterThan(1);
        expect(Math.max(...chunks.map(estimateTokens))).toBeLessThanOrEqual(1024);
    });
    it('compacts despite cooldown at a hard boundary and retries a context overflow only once', async () => {
        const provider = new ScriptedProvider([{ finish: 'error', error: 'context window exceeded' }, { text: 'done' }]);
        const core = new AgentCore({ cwd: await temp(), provider, tools: [], compaction: { budget: new TokenBudget({ contextWindow: 50000 }), summarize: async () => 'preserved goal', cooldownMessages: 8 } });
        const old: any[] = [{ role: 'system', content: 'rules' }, ...Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'history '.repeat(300) }))];
        // Restore via the public context service, then trigger the overflow recovery path.
        await core.host.emit('service.context.control', { action: 'restore', messages: old });
        await core.submit('continue');
        expect(core.failure).toBeUndefined();
        expect(provider.requests).toHaveLength(2);
        expect(provider.requests[1].messages.some(m => m.content.includes('preserved goal'))).toBe(true);
    });
});
describe('dynamic workflow scheduler', () => {
    it('fans out, joins, branches and records real results/attempts without blocking the caller', async () => {
        const cwd = await temp();
        let active = 0, max = 0, workers = 0;
        let releaseWorkers!: () => void;
        const workerGate = new Promise<void>(resolve => { releaseWorkers = resolve; });
        const calls: string[] = [];
        const engine = new WorkflowEngine({ cwd, request: async (_e, p: any) => { calls.push(p.agentId); expect(p.detached).toBe(true); active++; max = Math.max(max, active); if (p.prompt.startsWith('worker')) { if (++workers === 2) releaseWorkers(); await workerGate; } active--; return { output: p.prompt.startsWith('discover') ? JSON.stringify([{ id: 'a', prompt: 'worker a' }, { id: 'b', prompt: 'worker b' }]) : 'verified', tokens: 12 } as any; } });
        const run = await engine.start({ title: 'Audit', concurrency: 2, stages: [{ id: 'discover', prompt: 'discover', expand: true }, { id: 'join', prompt: 'combine', dependsOn: ['discover'] }, { id: 'skip', prompt: 'never run', dependsOn: ['join'], when: { stage: 'join', includes: 'absent' } }] });
        expect(run.status).toBe('running');
        const done = await engine.wait(run.id);
        expect(done?.status).toBe('completed');
        expect(max).toBe(2);
        expect(done?.stages.find(s => s.id === 'join')?.dependsOn).toEqual(['discover', 'discover-a', 'discover-b']);
        expect(done?.stages.find(s => s.id === 'skip')?.status).toBe('skipped');
        expect(calls).toHaveLength(4);
        const restored = new WorkflowEngine({ cwd, request: async () => { throw Error('must not run'); } });
        await restored.load();
        expect(restored.runs.get(run.id)?.status).toBe('completed');
        expect(restored.runs.get(run.id)?.stages[0].tokens).toBe(12);
        await engine.close();
        await restored.close();
    });
    it('retries a failure without repeating completed dependencies and validates plans', async () => {
        const cwd = await temp(), calls: string[] = [];
        let fail = true;
        const engine = new WorkflowEngine({ cwd, request: async (_e, p: any) => { calls.push(p.agentId); if (p.agentId.endsWith('-b') && fail)
                throw Error('temporary failure'); return { output: 'ok', tokens:12 } as any; } });
        await expect(engine.start({ stages: [{ id: 'a', prompt: 'a', dependsOn: ['b'] }, { id: 'b', prompt: 'b', dependsOn: ['a'] }] })).rejects.toThrow('cycle');
        const run = await engine.start({ stages: [{ id: 'a', prompt: 'a' }, { id: 'b', prompt: 'b', dependsOn: ['a'] }] });
        expect((await engine.wait(run.id))?.status).toBe('failed');
        fail = false;
        await engine.control(run.id, 'retry', 'b');
        const done = await engine.wait(run.id);
        expect(done?.status).toBe('completed');
        expect(calls.filter(c => c.endsWith('-a'))).toHaveLength(1);
        expect(done?.stages[1].attempts).toBe(2);
        await engine.close();
    });
    it('keeps a failed stage unchanged when retry cannot acquire the workflow lease', async () => {
        const cwd=await temp();let fail=true;
        const engine=new WorkflowEngine({cwd,request:async()=>{if(fail)throw Error('temporary failure');return {output:'ok',tokens:12} as any;}});
        try{
            const run=await engine.start({completion:'none',stages:[{id:'a',prompt:'work'}]});
            expect((await engine.wait(run.id))?.status).toBe('failed');
            const root=join(cwd,'.agent-compositor','workflows','runs'),lock=join(root,run.id+'.lock');
            const before=structuredClone(engine.runs.get(run.id));const disk=await readFile(join(root,run.id+'.json'),'utf8');
            await writeFile(lock,JSON.stringify({pid:process.pid}));
            await expect(engine.control(run.id,'retry','a')).rejects.toThrow('owned by a running process');
            expect(engine.runs.get(run.id)).toEqual(before);expect(await readFile(join(root,run.id+'.json'),'utf8')).toBe(disk);
            await rm(lock);
            const journal=join(root,run.id+'.json');await rm(journal);await mkdir(journal);
            await expect(engine.control(run.id,'retry','a')).rejects.toThrow();
            expect(engine.runs.get(run.id)).toEqual(before);await expect(readFile(lock,'utf8')).rejects.toMatchObject({code:'ENOENT'});
            await rm(journal,{recursive:true});await writeFile(journal,disk);
            fail=false;await engine.control(run.id,'retry','a');
            expect((await engine.wait(run.id))?.status).toBe('completed');
        }finally{await engine.close();}
    });
    it('keeps stopped stages unchanged when resume cannot acquire the workflow lease', async () => {
        const cwd=await temp();
        const engine=new WorkflowEngine({cwd,request:async(_event,p:any)=>{if(!p.signal.aborted)await new Promise<void>(resolve=>p.signal.addEventListener('abort',()=>resolve(),{once:true}));p.signal.throwIfAborted();return {output:'unused'} as any;}});
        try{
            const run=await engine.start({completion:'none',stages:[{id:'a',prompt:'work'},{id:'b',prompt:'later',dependsOn:['a']}]});
            await vi.waitFor(()=>expect(engine.runs.get(run.id)?.stages[0].status).toBe('running'));
            await engine.control(run.id,'stop');
            const before=structuredClone(engine.runs.get(run.id));expect(before?.stages.every(stage=>stage.status==='stopped')).toBe(true);
            const lock=join(cwd,'.agent-compositor','workflows','runs',run.id+'.lock');await writeFile(lock,JSON.stringify({pid:process.pid}));
            await expect(engine.control(run.id,'resume')).rejects.toThrow('owned by a running process');
            expect(engine.runs.get(run.id)).toEqual(before);await rm(lock);
        }finally{await engine.close();}
    });
    it('drains an in-flight retry admission before shutdown without leaving a running journal or lease', async () => {
        const cwd=await temp();let requests=0,entered!:()=>void,release!:()=>void;
        const started=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
        const engine=new WorkflowEngine({cwd,request:async()=>{requests++;throw Error('failed');}});
        try{
            const run=await engine.start({completion:'none',stages:[{id:'a',prompt:'work'}]});await engine.wait(run.id);
            const before=structuredClone(engine.runs.get(run.id));let held=false;
            const unsubscribe=engine.onChange(()=>{if(!held&&engine.runs.get(run.id)?.status==='running'){held=true;entered();return gate;}});
            const retry=engine.control(run.id,'retry','a').then(()=>null,error=>error);await started;
            let closed=false;const closing=engine.close().then(()=>{closed=true;});
            await new Promise<void>(resolve=>setImmediate(resolve));expect(closed).toBe(false);
            release();const result=await retry;await closing;unsubscribe();
            expect(result).toBeInstanceOf(Error);expect(result.message).toContain('closed');
            expect(engine.runs.get(run.id)).toEqual(before);expect(requests).toBe(1);
            const root=join(cwd,'.agent-compositor','workflows','runs');
            expect(JSON.parse(await readFile(join(root,run.id+'.json'),'utf8'))).toEqual(before);
            await expect(readFile(join(root,run.id+'.lock'),'utf8')).rejects.toMatchObject({code:'ENOENT'});
        }finally{release();await engine.close();}
    });
    it('drains a new workflow admission during shutdown without leaving an orphan', async () => {
        const cwd=await temp();let requests=0,entered!:()=>void,release!:()=>void;
        const started=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
        const engine=new WorkflowEngine({cwd,request:async()=>{requests++;return {output:'unexpected'} as any;}});
        try{
            let held=false;const unsubscribe=engine.onChange(()=>{if(!held){held=true;entered();return gate;}});
            const start=engine.start({completion:'none',stages:[{id:'a',prompt:'work'}]}).then(()=>null,error=>error);await started;
            let closed=false;const closing=engine.close().then(()=>{closed=true;});
            await new Promise<void>(resolve=>setImmediate(resolve));expect(closed).toBe(false);
            release();const result=await start;await closing;unsubscribe();
            expect(result).toBeInstanceOf(Error);expect(result.message).toContain('closed');expect(requests).toBe(0);expect(engine.runs.size).toBe(0);
            expect(await readdir(join(cwd,'.agent-compositor','workflows','runs'))).toEqual([]);
        }finally{release();await engine.close();}
    });
    it('does not retain a new workflow when its journal directory cannot be created', async () => {
        const cwd=await temp(),root=join(cwd,'.agent-compositor','workflows');await mkdir(root,{recursive:true});await writeFile(join(root,'runs'),'not a directory');
        const engine=new WorkflowEngine({cwd,request:async()=>{throw Error('must not launch');}});
        try{await expect(engine.start({completion:'none',stages:[{id:'a',prompt:'work'}]})).rejects.toThrow();expect(engine.runs.size).toBe(0);}finally{await engine.close();}
    });
    it('pauses scheduling, stops active work and recovers interrupted stages conservatively', async () => {
        const cwd = await temp();
        let release!: () => void;
        const started = vi.fn();
        const engine = new WorkflowEngine({ cwd, request: async (_e, p: any) => { started(); await Promise.race([new Promise<void>(r => { release = r; }), new Promise<void>(r => p.signal.addEventListener('abort', () => r(), { once: true }))]); p.signal.throwIfAborted(); return { output: 'ok', tokens:12 } as any; } });
        const run = await engine.start({ concurrency: 1, stages: [{ id: 'a', prompt: 'a' }, { id: 'b', prompt: 'b', dependsOn: ['a'] }] });
        await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
        await engine.control(run.id, 'pause');
        release();
        expect((await engine.wait(run.id))?.status).toBe('paused');
        expect(engine.runs.get(run.id)?.stages[1].status).toBe('pending');
        await engine.control(run.id, 'resume');
        await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(2));
        await engine.control(run.id, 'stop');
        expect(engine.runs.get(run.id)?.status).toBe('stopped');
        await engine.close();
        const file = join(cwd, '.agent-compositor', 'workflows', 'runs', run.id + '.json'), saved = JSON.parse(await readFile(file, 'utf8'));
        saved.status = 'running';
        saved.stages[1].status = 'running';
        await writeFile(file, JSON.stringify(saved));
        const restored = new WorkflowEngine({ cwd, request: async () => { throw Error('no automatic replay'); } });
        await restored.load();
        expect(restored.runs.get(run.id)?.status).toBe('paused');
        expect(restored.runs.get(run.id)?.stages[1].status).toBe('pending');
        await restored.close();
    });
});
describe('agent behavior and completion', () => {
    it('sends the coding preset with both supported guarded edit forms', async () => {
        const cwd = await temp();
        await writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({ agent: { instructionsPreset: 'coding' } }));
        const provider = new ScriptedProvider([{ text: 'Ready.' }]);
        const app = await buildApp({ cwd, env: { HOME: cwd }, provider });
        try {
            await app.createCore(async () => false).submit('Describe how to edit a selected range.');
            const instructions = provider.requests[0].messages.find(message => message.role === 'system')?.content;
            expect(instructions).toMatch(/editRef[^.]*verbatim into target[^.]*oldText[^.]*newText/);
            expect(instructions).toMatch(/only an explicit edit anchor[^.]*path as target[^.]*expectedHash[^.]*range[^.]*strict/);
        } finally {
            await app.close();
        }
    });
    it('scopes named guidance and the skill index to the parent and worker tool declarations', async () => {
        const cwd = await temp();
        await mkdir(join(cwd, '.agent-compositor', 'skills', 'review'), { recursive: true });
        await writeFile(join(cwd, '.agent-compositor', 'skills', 'review', 'SKILL.md'),
            '---\nname: review\ndescription: Review fixture source\n---\nInspect the fixture.');
        await writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({
            agent: {
                instructionsPreset: 'coding',
                tools: ['read', 'edit', 'exec', 'task', 'task_control', 'skills'],
                subagents: { review: { instructions: 'Review the code.', allowedTools: ['read'] } },
            },
            permissions: { rules: [{ tool: 'task', decision: 'allow' }] },
        }));
        const provider = new ScriptedProvider([
            { toolCalls: [{ name: 'task', args: { prompt: 'Review the source.', agentType: 'review' } }] },
            { text: 'Review complete.' },
            { text: 'The review is complete.' },
        ]);
        const app = await buildApp({ cwd, env: { HOME: cwd }, provider });
        try {
            const core = app.createCore(async () => false);
            await core.submit('Delegate a review.');
            expect(core.failure).toBeUndefined();
            expect(provider.requests).toHaveLength(3);
            const [parent, worker, resumed] = provider.requests;
            const parentPrompt = parent.messages[0].content;
            expect(parentPrompt).toContain('Use task_control');
            expect(parentPrompt).toContain('Use exec');
            expect(parentPrompt).toContain('Review fixture source');
            expect(parentPrompt).not.toMatch(/workflow_run|ask_questions|code_query|tool_help|web_search/);
            expect(worker.tools.map(tool => tool.name)).toEqual(['read']);
            expect(worker.messages[0].content).toContain('Use read for targeted file evidence.');
            expect(worker.messages[0].content).toContain('Review the code.');
            expect(worker.messages[0].content).not.toMatch(/editRef|Use exec|task_control|Delegate self-contained|Available skills|Review fixture source/);
            expect(resumed.messages[0].content).toBe(parentPrompt);
        } finally {
            await app.close();
        }
    });
    it('injects replaceable behavior and keeps working when a plan is unfinished', async () => {
        const cwd = await temp();
        const provider = new ScriptedProvider([{ toolCalls: [{ name: 'task_plan', args: { goal: 'Investigate', tasks: [{ id: 'a', title: 'Inspect', status: 'pending' }] } }] }, { text: 'finished too early' }, { toolCalls: [{ name: 'task_plan', args: { goal: 'Investigate', tasks: [{ id: 'a', title: 'Inspect', status: 'completed', evidence: 'inspected' }] } }] }, { text: 'done' }]);
        const app = await buildApp({ cwd, env: { HOME: cwd }, provider });
        const core = app.createCore(async () => false);
        await core.submit('Investigate the issue');
        expect(core.failure).toBeUndefined();
        expect(provider.requests).toHaveLength(4);
        expect(provider.requests[0].messages[0].content).toBe(AGENT_INSTRUCTIONS);
        expect(provider.requests[2].messages.some(m => m.content.includes('unfinished work'))).toBe(true);
        expect(JSON.parse(await readFile(join(app.storage.paths.state, 'task-plans', core.sessionId + '.json'), 'utf8')).tasks[0].status).toBe('completed');
        await app.close();
    });
});

describe('harness failure boundaries',()=>{
 it('stops repetitive failures instead of spending the full turn budget',async()=>{
  const provider=new ScriptedProvider(Array.from({length:20},()=>({toolCalls:[{name:'missing_tool',args:{}}]})));
  const core=new AgentCore({cwd:await temp(),provider,tools:[]});await core.submit('do work');expect(provider.requests).toHaveLength(6);expect(core.failure).toContain('Repeated tool failures');expect(core.getMessages().some(m=>m.content.includes('Harness recovery'))).toBe(true);
 });
 it('does not misattribute repeated missing-file errors to permissions',async()=>{
  const cwd=await temp(),provider=new ScriptedProvider(Array.from({length:8},()=>({toolCalls:[{name:'read',args:{path:'does-not-exist.js'}}]})));
  const app=await buildApp({cwd,env:{HOME:cwd},provider});
  try{const core=app.createCore(async()=>false),errors:string[]=[];core.subscribe(event=>{if(event.kind==='catalog'&&event.event==='tool.result'&&typeof event.input.error==='string')errors.push(event.input.error);});await core.submit('Find the file');expect(provider.requests).toHaveLength(6);expect(errors.some(error=>error.includes('ENOENT'))).toBe(true);expect(core.failure).toContain('Inspect the recent tool errors');expect(core.failure).not.toContain('permission/configuration');}
  finally{await app.close();}
 });
 it('hard pressure bypasses cooldown and provider plugins replace limits and instructions',async()=>{
  const provider=new ScriptedProvider([{text:'continued'}]);const core=new AgentCore({cwd:await temp(),provider,tools:[],compaction:{budget:new TokenBudget({contextWindow:32768}),cooldownMessages:999,summarize:async()=> 'Preserved goal and next action'}});
  core.host.registerPlugin({name:'custom-harness',version:'1.0.0',trust:'trusted'},{'service.model.capabilities':()=>({value:{contextWindow:4096,source:'provider'}}),'service.agent.instructions':()=>({value:'Custom agent behavior'})});
  await core.host.emit('service.context.control',{action:'restore',messages:Array.from({length:12},(_,i)=>({role:i%2?'assistant':'user',content:'history '.repeat(400)}))});await core.submit('Continue');expect(core.failure).toBeUndefined();expect(core.getContextWindow()).toBe(4096);expect(provider.requests[0].messages[0].content).toBe('Custom agent behavior');expect(provider.requests[0].messages.some(m=>m.content.includes('Preserved goal'))).toBe(true);
 });
 it('failed verification is not counted as a passed check',async()=>{
  const cwd=await temp(),provider=new ScriptedProvider([
   {toolCalls:[{name:'task_plan',args:{goal:'Check changes',tasks:[{id:'fix',title:'Fix',status:'completed',evidence:'edited'}]}}]},
   {toolCalls:[{name:'write',args:{path:'result.txt',content:'result'}}]},
   {toolCalls:[{name:'exec',args:{command:'node --test missing.test.mjs'}}]},
   {text:'Everything passed'},
   {text:'[verification unavailable] The configured test file is missing; verification did not pass.'},
  ]);
  const app=await buildApp({cwd,env:{HOME:cwd},provider});const core=app.createCore(async()=>true);await core.submit('Make and verify the change');expect(core.failure).toBeUndefined();expect(provider.requests).toHaveLength(5);expect(provider.requests[4].messages.some(m=>m.content.includes('no successful verification'))).toBe(true);await app.close();
 });
 it('prevents two schedulers from owning the same run',async()=>{
  const cwd=await temp();const owner=new WorkflowEngine({cwd,request:async(_e,p:any)=>{await new Promise(r=>p.signal.addEventListener('abort',r,{once:true}));throw Error('stopped');}});
  const run=await owner.start({stages:[{id:'a',prompt:'work'}]});await vi.waitFor(()=>expect(owner.runs.get(run.id)?.stages[0].status).toBe('running'));
  const observer=new WorkflowEngine({cwd,request:async()=>{throw Error('duplicate execution');}});await observer.load();await expect(observer.control(run.id,'resume')).rejects.toThrow('owned by a running process');await owner.close();await observer.close();
 });
 it('does not let another process stop and overwrite a live workflow',async()=>{
  const cwd=await temp();let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const owner=new WorkflowEngine({cwd,request:async()=>{await gate;return {output:'done',tokens:1} as any;}});
  const observer=new WorkflowEngine({cwd,request:async()=>{throw Error('observer must not run work');}});
  try{
   const run=await owner.start({completion:'none',stages:[{id:'a',prompt:'work'}]});
   const file=join(cwd,'.agent-compositor','workflows','runs',run.id+'.json');
   await vi.waitFor(async()=>expect(JSON.parse(await readFile(file,'utf8')).stages[0].status).toBe('running'));
   await observer.load();const before=structuredClone(observer.runs.get(run.id)),disk=await readFile(file,'utf8');
   expect(before?.status).toBe('running');expect(before?.stages[0].status).toBe('running');expect(before?.error??'').not.toContain('Recovered');expect(observer.hasUnverifiedOwner(run.id)).toBe(true);
   await expect(observer.control(run.id,'pause')).rejects.toThrow('owned by a running process');
   await expect(observer.control(run.id,'stop')).rejects.toThrow('owned by a running process');
   expect(observer.runs.get(run.id)).toEqual(before);expect(await readFile(file,'utf8')).toBe(disk);
   release();expect((await owner.wait(run.id))?.status).toBe('completed');
   const completed=await readFile(file,'utf8');
   await expect(observer.control(run.id,'stop')).rejects.toThrow('changed in another process');
   await expect(observer.control(run.id,'resume')).rejects.toThrow('changed in another process');
   expect(observer.runs.get(run.id)).toEqual(before);expect(await readFile(file,'utf8')).toBe(completed);
   await observer.refresh();expect(observer.runs.get(run.id)?.status).toBe('completed');expect(observer.hasUnverifiedOwner(run.id)).toBe(false);
  }finally{release();await owner.close();await observer.close();}
 });
 it('does not claim crash recovery while a workflow lock is unreadable',async()=>{
  const cwd=await temp();const owner=new WorkflowEngine({cwd,request:async()=>({output:'done',tokens:1} as any)});
  const observer=new WorkflowEngine({cwd,request:async()=>{throw Error('must not run');}});
  try{
   const run=await owner.start({completion:'none',stages:[{id:'a',prompt:'work'}]});await owner.wait(run.id);
   const root=join(cwd,'.agent-compositor','workflows','runs'),file=join(root,run.id+'.json'),lock=join(root,run.id+'.lock');
   const saved=JSON.parse(await readFile(file,'utf8'));saved.status='running';saved.stages[0].status='running';await writeFile(file,JSON.stringify(saved));await writeFile(lock,'{');
   await observer.load();expect(observer.runs.get(run.id)?.status).toBe('running');expect(observer.hasUnverifiedOwner(run.id)).toBe(true);expect(observer.runs.get(run.id)?.tokensCharged).toBe(saved.tokensCharged);
   await expect(observer.control(run.id,'stop')).rejects.toThrow('lock is unreadable');
   await rm(lock);await expect(observer.control(run.id,'stop')).rejects.toThrow('refresh before controlling it');
   expect(JSON.parse(await readFile(file,'utf8')).status).toBe('running');
   await observer.refresh();expect(observer.runs.get(run.id)?.status).toBe('paused');expect(observer.hasUnverifiedOwner(run.id)).toBe(false);
  }finally{await owner.close();await observer.close();}
 });
 it('refreshes external workflow state while a local workflow continues running',async()=>{
  const cwd=await temp();let releaseExternal!:()=>void,releaseLocal!:()=>void;
  const externalGate=new Promise<void>(resolve=>{releaseExternal=resolve;}),localGate=new Promise<void>(resolve=>{releaseLocal=resolve;});
  const external=new WorkflowEngine({cwd,request:async()=>{await externalGate;return{output:'external done',tokens:1} as any;}});
  const local=new WorkflowEngine({cwd,request:async()=>{await localGate;return{output:'local done',tokens:1} as any;}});
  try{
   const other=await external.start({completion:'none',stages:[{id:'a',prompt:'external'}]});
   await vi.waitFor(()=>expect(external.runs.get(other.id)?.stages[0].status).toBe('running'));
   await local.load();expect(local.hasUnverifiedOwner(other.id)).toBe(true);
   const own=await local.start({completion:'none',stages:[{id:'b',prompt:'local'}]});
   await vi.waitFor(()=>expect(local.runs.get(own.id)?.stages[0].status).toBe('running'));
   releaseExternal();expect((await external.wait(other.id))?.status).toBe('completed');
   await local.refresh();expect(local.runs.get(other.id)?.status).toBe('completed');expect(local.hasUnverifiedOwner(other.id)).toBe(false);
   expect(local.runs.get(own.id)?.status).toBe('running');releaseLocal();expect((await local.wait(own.id))?.status).toBe('completed');
  }finally{releaseExternal();releaseLocal();await external.close();await local.close();}
 });
 it('preserves a live workflow owned by a separate OS process',async()=>{
  const cwd=await temp(),messages:any[]=[];let output='',errors='';
  const child=spawn(process.execPath,['--import','tsx',join(process.cwd(),'packages/app/test/fixtures/workflow-owner-child.ts'),cwd],{
   cwd:process.cwd(),env:{PATH:process.env.PATH,HOME:cwd,LANG:'C.UTF-8'},stdio:['pipe','pipe','pipe'],
  });
  const exited=new Promise<{code:number|null;signal:NodeJS.Signals|null}>((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});
  child.stdout.setEncoding('utf8');child.stdout.on('data',(chunk:string)=>{output+=chunk;let end:number;while((end=output.indexOf('\n'))>=0){const line=output.slice(0,end);output=output.slice(end+1);if(line)messages.push(JSON.parse(line));}});
  child.stderr.setEncoding('utf8');child.stderr.on('data',(chunk:string)=>{errors+=chunk;});
  const observer=new WorkflowEngine({cwd,request:async()=>{throw Error('observer must not execute work');}});
  try{
   await vi.waitFor(()=>expect(messages.some(message=>message.ready)).toBe(true),{timeout:10000,interval:20});
   const ready=messages.find(message=>message.ready);expect(ready.pid).not.toBe(process.pid);
   const file=join(cwd,'.agent-compositor','workflows','runs',ready.id+'.json'),before=await readFile(file,'utf8');
   await observer.load();expect(observer.runs.get(ready.id)?.status).toBe('running');expect(observer.hasUnverifiedOwner(ready.id)).toBe(true);
   await expect(observer.control(ready.id,'pause')).rejects.toThrow('owned by a running process');
   await expect(observer.control(ready.id,'stop')).rejects.toThrow('owned by a running process');expect(await readFile(file,'utf8')).toBe(before);
   child.stdin.end('finish\n');const result=await exited;expect(result,errors).toEqual({code:0,signal:null});expect(messages.some(message=>message.finished==='completed')).toBe(true);
   await expect(observer.control(ready.id,'stop')).rejects.toThrow('changed in another process');
   await observer.refresh();expect(observer.runs.get(ready.id)).toMatchObject({status:'completed',stages:[{output:'completed by owner'}]});expect(observer.hasUnverifiedOwner(ready.id)).toBe(false);
  }finally{if(child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await exited.catch(()=>{});}await observer.close();}
 },15000);
 it('recovers a killed owner only after an explicit resume',async()=>{
  const cwd=await temp(),messages:any[]=[];let output='',calls=0;
  const child=spawn(process.execPath,['--import','tsx',join(process.cwd(),'packages/app/test/fixtures/workflow-owner-child.ts'),cwd],{
   cwd:process.cwd(),env:{PATH:process.env.PATH,HOME:cwd,LANG:'C.UTF-8'},stdio:['pipe','pipe','pipe'],
  });
  const exited=new Promise<{code:number|null;signal:NodeJS.Signals|null}>((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});
  child.stdout.setEncoding('utf8');child.stdout.on('data',(chunk:string)=>{output+=chunk;let end:number;while((end=output.indexOf('\n'))>=0){const line=output.slice(0,end);output=output.slice(end+1);if(line)messages.push(JSON.parse(line));}});child.stderr.resume();
  const observer=new WorkflowEngine({cwd,request:async()=>{calls++;return{output:'resumed explicitly',tokens:1} as any;}});
  try{
   await vi.waitFor(()=>expect(messages.some(message=>message.ready)).toBe(true),{timeout:10000,interval:20});const ready=messages.find(message=>message.ready);
   child.kill('SIGKILL');expect(await exited).toEqual({code:null,signal:'SIGKILL'});
   await observer.load();expect(observer.runs.get(ready.id)).toMatchObject({status:'paused',stages:[{status:'pending',error:expect.stringContaining('side effects')}]});
   expect(observer.hasUnverifiedOwner(ready.id)).toBe(false);expect(calls).toBe(0);
   await observer.control(ready.id,'resume');expect((await observer.wait(ready.id))?.status).toBe('completed');expect(calls).toBe(1);
  }finally{if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited.catch(()=>{});}await observer.close();}
 },15000);
 it('does not replace a local completion with a snapshot read before it finished',async()=>{
  const cwd=await temp();let releaseWorker!:()=>void,releaseRefresh!:()=>void,readSnapshot!:()=>void;
  const worker=new Promise<void>(resolve=>{releaseWorker=resolve;}),gate=new Promise<void>(resolve=>{releaseRefresh=resolve;}),read=new Promise<void>(resolve=>{readSnapshot=resolve;});
  const engine=new WorkflowEngine({cwd,request:async()=>{await worker;return{output:'done',tokens:1} as any;}});
  const original=WorkflowEngine.prototype.load;
  try{
   const run=await engine.start({completion:'none',stages:[{id:'a',prompt:'work'}]});await vi.waitFor(()=>expect(engine.runs.get(run.id)?.stages[0].status).toBe('running'));
   const spy=vi.spyOn(WorkflowEngine.prototype,'load').mockImplementation(function(this:WorkflowEngine){const result=original.call(this);return this===engine?result:result.then(async()=>{readSnapshot();await gate;});});
   const refreshing=engine.refresh();await read;releaseWorker();expect((await engine.wait(run.id))?.status).toBe('completed');
   releaseRefresh();await refreshing;spy.mockRestore();expect(engine.runs.get(run.id)?.status).toBe('completed');
  }finally{releaseWorker();releaseRefresh();vi.restoreAllMocks();await engine.close();}
 });
});

it('clearing a saved context override does not resurrect a legacy limit on restart',async()=>{
 const root=await temp();const {ProjectStorage}=await import('@agent-compositor/config');const storage=new ProjectStorage(root,{HOME:root});await storage.init();
 await writeFile(join(root,'agent-compositor.json'),JSON.stringify({providers:{default:{contextWindow:8192}}}));
 await storage.configure('providers.json',{profiles:{default:{baseUrl:'http://fake-provider.invalid/v1',model:'test',type:'openai-compat',contextWindow:null}}});
 const app=await buildApp({cwd:root,env:{HOME:root,AGENT_BASE_URL:'http://fake-provider.invalid/v1',AGENT_MODEL:'test'}});const core=app.createCore(async()=>false);
 const result:any=await core.host.emit('service.model.capabilities',{});expect(result.value.value).toMatchObject({contextWindow:32768,source:'fallback'});await app.close();
});

it('rebinds workflow UI updates when the application changes its foreground session',async()=>{
 const cwd=await temp(),provider=new ScriptedProvider([{text:'worker result',hold:true}]);
 const app=await buildApp({cwd,env:{HOME:cwd},provider,pluginDirs:[new URL('../../../plugins/workflows',import.meta.url).pathname]});const first=app.createCore(async()=>false);await first.start();
 const started=await first.invokeTool('workflow_run',{action:'start',title:'Session switch',stages:[{id:'a',prompt:'inspect'}]});expect(started.ok).toBe(true);const id=(started.output as any).id;
 await vi.waitFor(()=>expect(provider.requests).toHaveLength(1));const next=app.createCore(async()=>false),events:any[]=[];next.subscribe(e=>events.push(e));await next.start();provider.release();
 const status=await next.invokeTool('workflow_run',{action:'status',id,waitMs:1000});expect((status.output as any).status).toBe('completed');expect(events.some(e=>e.kind==='catalog'&&e.event==='ui.surface'&&e.input.title==='Workflows'&&e.input.view?.table?.rows.some((row:any)=>row.id===id&&row.cells[0]==='Session switch'&&row.cells[1]==='completed'))).toBe(true);await app.close();
});
