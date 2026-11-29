import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { UiForm } from '@agent-compositor/events';
import { readWorkflowTemplate, saveWorkflowTemplate, templateInvocationPlan } from '../../../plugins/workflows/saved.js';
import type { WorkflowPlan } from '../../../plugins/workflows/plan.js';
import { buildAppWithPlugins as buildApp } from './plugin-fixture.js';

const roots: string[] = [];
const apps: Awaited<ReturnType<typeof buildApp>>[] = [];
const plan: WorkflowPlan = {title:'Template', stages:[{id:'a', prompt:'Inspect the fixture'}]};
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  await Promise.all(roots.splice(0).map(root => rm(root, {recursive:true, force:true})));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'workflow-saved-'));
  roots.push(root);
  const project = join(root, 'project'), home = join(root, 'home');
  await Promise.all([mkdir(project), mkdir(home)]);
  return {project, home};
}

it('publishes a private complete template once and rejects traversal and symlinks', async () => {
  const paths = await fixture();
  const saves = await Promise.allSettled([
    saveWorkflowTemplate(paths, 'user', 'same', plan),
    saveWorkflowTemplate(paths, 'user', 'same', {...plan, title:'Concurrent'}),
  ]);
  const success = saves.find(result => result.status === 'fulfilled')!;
  expect(success.status).toBe('fulfilled');
  expect(saves.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  const file = success.value;
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  const before = await readFile(file, 'utf8');
  await expect(saveWorkflowTemplate(paths, 'user', 'same', plan)).rejects.toThrow('already exists');
  await expect(saveWorkflowTemplate(paths, 'user', '../outside', plan)).rejects.toThrow('workflow name');
  await symlink(file, join(paths.home, 'workflow-templates', 'linked.json'));
  await expect(saveWorkflowTemplate(paths, 'user', 'linked', plan)).rejects.toThrow('already exists');
  await expect(readWorkflowTemplate(paths, 'user', 'linked')).rejects.toThrow('regular file');
  await symlink(join(paths.home, 'workflow-templates'), join(paths.project, '.agent-compositor'));
  await expect(saveWorkflowTemplate(paths, 'project', 'new', plan)).rejects.toThrow('real directory');
  await expect(readWorkflowTemplate(paths, 'project', 'new')).rejects.toThrow('real directory');
  expect(await readFile(file, 'utf8')).toBe(before);
  expect(await readWorkflowTemplate(paths, 'user', 'missing')).toBeUndefined();
});

it('checks saved plan structure and appends input without changing the saved plan', async () => {
  const paths = await fixture();
  const file = await saveWorkflowTemplate(paths, 'user', 'audit', plan);
  const before = await readFile(file, 'utf8');
  const loaded = (await readWorkflowTemplate(paths, 'user', 'audit'))!;
  const invocation = templateInvocationPlan(loaded, 'Check "docs"\nnext');
  expect(invocation.stages[0].prompt).toContain('"Check \\"docs\\"\\nnext"');
  expect(loaded).toEqual(plan);
  expect(await readFile(file, 'utf8')).toBe(before);
  expect(()=>templateInvocationPlan(plan, ' '.repeat(2001))).toThrow('2,000');
  await expect(saveWorkflowTemplate(paths, 'project', 'audit', {stages:[{id:'a', prompt:'Bad',dependsOn:['a']}]})).rejects.toThrow('cycle');
  await chmod(file, 0o600);
  await writeFile(file, JSON.stringify({version:1,plan:{stages:[{id:'a',prompt:'Bad',status:'completed'}]}}));
  await expect(readWorkflowTemplate(paths, 'user', 'audit')).rejects.toThrow('Invalid workflow template');
});

it('saves the original plan after expansion and launches it through current tool permissions', async () => {
  const paths = await fixture();
  const workerPrompts: string[] = [];
  const provider = { name:'saved-workflow-fixture', async *complete(request: any) {
    const text = request.messages.filter((message: any) => message.role === 'user').at(-1)?.content ?? '';
    workerPrompts.push(text);
    yield {type:'text_delta' as const,text:text.startsWith('DISCOVER') ? '[{"id":"child","title":"Worker","prompt":"WORKER"}]' : 'done'};
    yield {type:'finish' as const,reason:'stop' as const};
  }};
  const app = await buildApp({cwd:paths.project,env:{HOME:paths.home},agentHub:false,provider,pluginDirs:[resolve('plugins/workflows')]});
  apps.push(app);
  const core = app.createCore(async()=>true);
  await core.start();
  const original: WorkflowPlan = {title:'Discovery proof', completion:'none', stages:[
    {id:'discover', phase:'Inspection', prompt:'DISCOVER', expand:true},
    {id:'join', phase:'Report', prompt:'JOIN', dependsOn:['discover']},
  ]};
  const started = await core.invokeTool('workflow_run', {action:'start', ...original});
  expect(started.ok).toBe(true);
  const id = (started.output as {id:string}).id;
  const status = await core.invokeTool('workflow_run', {action:'status', id, waitMs:3000});
  expect(status.output).toMatchObject({status:'completed',stages:[{id:'discover'},{id:'join',dependsOn:['discover','discover-child']},{id:'discover-child'}]});
  const formTitles: string[] = [];
  const answerSave = async (_plugin:string, form:UiForm) => {
    formTitles.push(form.title);
    return {action:'save',values:{name:'discovery',scope:'project'}};
  };
  core.host.setFormHandler(answerSave);
  const ui = (key:string) => core.host.emit('ui.press', {site:'plugin-workflows-runs', key});
  expect((await ui('save:'+id)).faults).toEqual([]);
  expect(formTitles).toEqual(['Save workflow template']);
  const saved = await readWorkflowTemplate(app.storage.paths,'project','discovery');
  expect(saved).toMatchObject({completion:'none',stages:original.stages});
  expect(saved?.stages).toHaveLength(2);
  expect(saved?.stages[1].dependsOn).toEqual(['discover']);
  expect(saved?.stages.every(stage=> !('output' in stage) && !('status' in stage))).toBe(true);

  await saveWorkflowTemplate(app.storage.paths,'user','discovery',{...plan,title:'User fallback'});
  await core.submit('/workflow:discovery NEW INPUT');
  const list = await core.invokeTool('workflow_run',{action:'list'});
  const entries = list.output as {id:string;title:string}[];
  expect(entries).toHaveLength(2);
  const replay = entries.find(entry=>entry.id!==id)!;
  expect(replay.title).toBe('Discovery proof');
  const again = await core.invokeTool('workflow_run',{action:'status',id:replay.id,waitMs:3000});
  expect(again.output).toMatchObject({status:'completed'});
  expect(workerPrompts.filter(prompt=>prompt.includes('NEW INPUT'))).toHaveLength(3);
  expect(await readWorkflowTemplate(app.storage.paths,'project','discovery')).toEqual(saved);

  await writeFile(join(paths.project,'agent-compositor.json'),JSON.stringify({permissions:{rules:[{tool:'workflow_run', decision:'deny'}]}}));
  const deniedApp = await buildApp({cwd:paths.project,env:{HOME:paths.home},agentHub:false,provider,pluginDirs:[resolve('plugins/workflows')]});
  apps.push(deniedApp);
  const denied = deniedApp.createCore(async()=>true);
  await denied.start();
  const notifications: string[] = [];
  const off = denied.subscribe(event=>{
    if (event.kind==='catalog' && event.event==='ui.notification') notifications.push(String(event.input.message));
  });
  await denied.submit('/workflow:discovery');
  expect(notifications.join(' ')).toMatch(/denied|not allowed/i);
  expect(workerPrompts).toHaveLength(6);
  off();
});
