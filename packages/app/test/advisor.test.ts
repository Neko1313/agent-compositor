import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { AgentCore, ScriptedProvider } from '@agent-compositor/core';
import { buildApp } from '../src/build.js';

const advisorCall = {name:'advisor', args:{}};
const advisorRoute = {profile:'review', model:'reviewer-model'};

it('routes consultations independently, accounts for their usage and gives advice back to the working model', async () => {
  const root = await mkdtemp(join(tmpdir(), 'advisor-'));
  await writeFile(join(root, 'fixture.txt'), 'Evidence from the working tool');
  const model = new ScriptedProvider([
    {toolCalls:[{name:'read',args:{path:'fixture.txt'}}]},
    {text:'Off', usage:{inputTokens:2, outputTokens:1}},
    {toolCalls:[advisorCall], usage:{inputTokens:5, outputTokens:1}},
    {text:'Check the original requirement against the tests.', usage:{inputTokens:9, outputTokens:3}},
    {text:'Verified', usage:{inputTokens:6, outputTokens:2}},
  ]);
  const app = await buildApp({cwd:root, env:{HOME:root}, provider:model, agentHub:false, systemPrompt:'PRIVATE_SYSTEM_GUIDANCE',
    fixedConfig:{model:'working-model', providers:{review:{model:advisorRoute.model}}},
  });
  try {
    const core = app.createCore(async () => false);
    const usage: Record<string, unknown>[] = [];
    core.subscribe(event => {if(event.kind==='catalog' && event.event==='model.usage') usage.push(event.input);});
    await core.submit('Previous discussion');
    expect(model.requests[0].tools.find(tool => tool.name==='advisor')).toBeUndefined();
    await core.submit('/advisor review');
    expect(model.requests).toHaveLength(2);
    expect(JSON.parse(await readFile(join(app.storage.paths.state,'advisor.json'),'utf8'))).toBe('review');
    await core.submit('Review the implementation');
    expect(model.requests[2]).toMatchObject({model:'working-model', tools:expect.arrayContaining([expect.objectContaining({name:'advisor'})])});
    expect(model.requests[3]).toMatchObject({...advisorRoute, tools:[], toolChoice:'none'});
    expect(model.requests[3].messages.at(-1)?.content).toContain('Review the implementation');
    expect(model.requests[3].messages.at(-1)?.content).toContain('Previous discussion');
    expect(model.requests[3].messages.at(-1)?.content).toContain('Evidence from the working tool');
    expect(model.requests[3].messages.at(-1)?.content).not.toContain('PRIVATE_SYSTEM_GUIDANCE');
    expect(model.requests[4].messages.some(message=>message.role==='tool'&&message.content.includes('Check the original requirement'))).toBe(true);
    expect(core.getMessages().at(-1)?.content).toBe('Verified');
    expect(usage).toContainEqual(expect.objectContaining({...advisorRoute,inputTokens:9,outputTokens:3}));
    await core.submit('/advisor off');
    expect(JSON.parse(await readFile(join(app.storage.paths.state,'advisor.json'),'utf8'))).toBe('off');
    expect(model.requests).toHaveLength(5);
  } finally {
    await app.close();
    await rm(root,{force:true,recursive:true});
  }
});

it('lets the working model continue when the advisor is unavailable and interrupts an active consultation', async () => {
  const model = new ScriptedProvider([
    {toolCalls:[advisorCall]},
    {finish:'error',errorCode:'overloaded'},
    {text:'Used local evidence'},
    {toolCalls:[advisorCall]},
    {hold:true},
  ]);
  const core = new AgentCore({cwd:tmpdir(),provider:model,advisor:()=>advisorRoute});
  try {
    await core.submit('First task');
    expect(model.requests[2].messages.at(-1)?.content).toContain('Advisor unavailable (overloaded)');
    expect(core.getMessages().at(-1)?.content).toBe('Used local evidence');
    const incomplete = core.submit('Second task');
    await expect.poll(() => model.requests.length).toBe(5);
    core.interrupt();
    await incomplete;
    expect(model.requests[4].signal.aborted).toBe(true);
    expect(core.getState()).toBe('interrupted');
  } finally { await core.close(); }
});

it('enforces explicit tool denial before sending the transcript to the advisor', async () => {
  const model = new ScriptedProvider([{toolCalls:[advisorCall]}, {text:'Continued without a consultation'}]);
  const core = new AgentCore({cwd:tmpdir(), provider:model, advisor:()=>advisorRoute,
    rules:[{tool:'advisor',decision:'deny'}],
  });
  try {
    await core.submit('Keep the project discussion on the current provider');
    expect(model.requests).toHaveLength(2);
    expect(model.requests.every(request=>request.profile===undefined)).toBe(true);
    expect(core.getMessages().at(-1)?.content).toBe('Continued without a consultation');
  } finally { await core.close(); }
});
