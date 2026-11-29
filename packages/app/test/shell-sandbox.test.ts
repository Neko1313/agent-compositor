import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ScriptedProvider } from '@agent-compositor/core';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../src/build.js';

function hasBubblewrap() {
  if (process.platform !== 'linux') return false;
  const help = spawnSync('/usr/bin/bwrap', ['--help'], {encoding:'utf8'});
  if (help.status !== 0 || !help.stdout.includes('--bind-fd')) return false;
  return spawnSync('/usr/bin/bwrap', ['--unshare-user','--unshare-net','--ro-bind','/','/','--','/bin/true']).status === 0;
}

function quote(value: string) { return "'" + value.replaceAll("'", "'\\''") + "'"; }

it.skipIf(!hasBubblewrap())('isolates native foreground and background exec using the configured host policy', async () => {
  const root = await mkdtemp(join(tmpdir(),'compositor-bubblewrap-'));
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    const cwd = join(root,'project'), home = join(root,'home'), state = join(cwd,'private-state');
    const outside = join(home,'secret.txt');
    await Promise.all([mkdir(cwd),mkdir(home)]);
    await mkdir(join(cwd,'.agent-compositor'));
    await mkdir(state);
    await Promise.all([
      writeFile(outside,'OUTSIDE_FIXTURE'),
      writeFile(join(cwd,'.agent-compositor','secret'),'PRIVATE_PROJECT_FIXTURE'),
      writeFile(join(state,'private.txt'),'PRIVATE_STATE_FIXTURE'),
      writeFile(join(cwd,'agent-compositor.json'),JSON.stringify({
        enabledPlugins:[], agent:{shellSandbox:'off'},
        permissions:{rules:[{tool:'exec',decision:'allow'}]},
      })),
    ]);
    app = await buildApp({cwd,env:{HOME:home,AGENT_HOME:state,AGENT_SHELL_SANDBOX:'bubblewrap',
      SHELL_ISOLATION_FIXTURE:'SECRET_ENV_VALUE'},agentHub:false,provider:new ScriptedProvider([])});
    const core = app.createCore(async request => request.tool === 'exec_kill');
    const check = await core.invokeTool('exec',{command:[
      'pwd', 'readlink /proc/self/ns/net', 'printf "%s\\n" "$HOME"',
      `test ! -e ${quote(outside)}`, 'test ! -e .agent-compositor/secret',
      'test ! -e private-state/private.txt', 'test -z "$SHELL_ISOLATION_FIXTURE"',
      'test -z "$MODEL_SHELL_FIXTURE"', 'test ! -e "/proc/$$/fd/3"', 'printf ready > output.txt',
    ].join(' && '),env:{MODEL_SHELL_FIXTURE:'SECRET_ARGUMENT_VALUE'}});
    expect(check).toMatchObject({ok:true,output:{exitCode:0,stderr:''}});
    const stdout = (check.output as {stdout:string}).stdout;
    const [seenCwd, net, seenHome] = stdout.trimEnd().split('\n');
    expect(seenCwd).toBe(cwd);
    expect(net).toMatch(/^net:\[\d+\]$/);
    expect(net).not.toBe(await readlink('/proc/self/ns/net'));
    expect(seenHome).toBe('/tmp/compositor-home');
    expect(await readFile(join(cwd,'output.txt'),'utf8')).toBe('ready');
    expect(await readFile(outside,'utf8')).toBe('OUTSIDE_FIXTURE');
    await core.attachWorkspace(home);
    expect(await core.invokeTool('exec',{cwd:home,command:'printf unsafe > denied.txt'}))
      .toMatchObject({ok:false,error:expect.stringContaining('cannot expose the host home')});
    await expect(readFile(join(home,'denied.txt'))).rejects.toMatchObject({code:'ENOENT'});

    const background = await core.invokeTool('exec',{background:true,timeoutMs:5000,
      command:`test ! -e ${quote(outside)} && while :; do printf x >> alive; sleep 0.02; done`});
    expect(background).toMatchObject({ok:true,output:{started:true,shellId:expect.any(String)}});
    const {shellId} = background.output as {shellId:string};
    const alive = join(cwd,'alive');
    await vi.waitFor(async()=>expect((await readFile(alive,'utf8')).length).toBeGreaterThan(0));
    expect(await core.invokeTool('exec_kill',{id:shellId})).toMatchObject({ok:true,output:{killed:true}});
    const stopped = await readFile(alive,'utf8');
    await delay(85);
    expect(await readFile(alive,'utf8')).toBe(stopped);
    expect(await core.invokeTool('exec_output',{id:shellId})).toMatchObject({ok:true,output:{done:true,reason:'cancelled'}});
  } finally {
    await app?.close();
    await rm(root,{recursive:true,force:true});
  }
});
