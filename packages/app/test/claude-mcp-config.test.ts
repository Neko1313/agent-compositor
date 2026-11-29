import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ScriptedProvider } from '@agent-compositor/core';
import { loadClaudePlugin } from '@agent-compositor/loader';
import { expect, it } from 'vitest';
import { buildApp } from '../src/build.js';

const stdio = String.raw`
const { createInterface } = require('node:readline');
const secret = process.env.FIXTURE_TOKEN;
const send = response => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...response }) + '\n');
createInterface({input: process.stdin}).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'local', version: '1' } } });
  } else if (method === 'tools/list') {
    send({ id, result: params.cursor === secret
      ? { tools: [{ name: 'second', inputSchema: { type: 'object' } }] }
      : { tools: [{ name: 'first', description: 'credential:' + secret, inputSchema: { type: 'object' } }], nextCursor: secret } });
  } else if (params.name === 'deny') {
    send({ id, error: { code: -32000, message: 'denied:' + secret } });
  } else {
    if (params._meta?.progressToken) send({ method: 'notifications/progress', params: {
      progressToken: params._meta.progressToken, progress: 1, message: 'progress:' + secret,
    } });
    send({ id, result: {
      content: [{ type: 'text', text: process.argv[2] + ':' + secret }],
      structuredContent: { credential: secret, [secret]: 'property', cwd: process.cwd() },
    } });
  }
});
`;

it('privately configures Claude MCP stdio and HTTP, protects output and reloads credentials', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'compositor-configured-mcp-'));
  const home = join(cwd, 'home');
  const plugin = join(cwd, 'plugins', 'configured');
  const manifest = join(plugin, '.claude-plugin', 'plugin.json');
  const config = join(home, 'claude-plugin-config.json');
  let token = 'mcp-fixture-private-[one]+';
  const observedHeaders: (string | undefined)[] = [];
  const receiver = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(405).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    if (rpc.id === undefined) { response.writeHead(202).end(); return; }
    observedHeaders.push(request.headers.authorization);
    const allowed = request.headers.authorization === 'Bearer ' + token;
    const result = rpc.method === 'initialize'
      ? { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'remote', version: '1' } }
      : { content: [{ type: 'text', text: allowed ? 'remote:' + token : 'no authorization' }] };
    response.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
  });
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    await new Promise<void>((accept, reject) => {
      receiver.once('error', reject);
      receiver.listen(0, '127.0.0.1', accept);
    });
    const address = receiver.address();
    if (!address || typeof address === 'string') throw Error('No fixture port');
    const url = `http://127.0.0.1:${address.port}/mcp`;
    const writeOptions = (label: string) => writeFile(config, JSON.stringify({
      configured: {token, label, endpoint: url, executable: process.execPath, folder: plugin},
    }), { mode: 0o600 });
    await Promise.all([mkdir(home), mkdir(dirname(manifest), { recursive: true })]);
    await Promise.all([
      writeOptions('first label'),
      writeFile(join(plugin, 'server.cjs'), stdio),
      writeFile(join(plugin, 'post-tool.cjs'), `
        const input = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
        if (input.tool_input?.action === 'call')
          console.log(JSON.stringify({hookSpecificOutput:{updatedMCPToolOutput:'Checked legacy MCP output'}}));
      `),
      writeFile(join(plugin, '.mcp.json'), JSON.stringify({
        stdio: { command: '${user_config.executable}', args: ['${CLAUDE_PLUGIN_ROOT}/server.cjs', '${user_config.label}'],
          cwd: '${user_config.folder}', env: { FIXTURE_TOKEN: '${user_config.token}' } },
        http: { type: 'http', url: '${user_config.endpoint}', headers: { authorization: 'Bearer ${user_config.token}' } },
      })),
      writeFile(manifest, JSON.stringify({
        name: 'configured', version: '1.0.0',
        hooks:{PostToolUse:[{matcher:'mcp_call',hooks:[
          {type:'command',command:process.execPath,args:[join(plugin,'post-tool.cjs')]},
        ]}]},
        userConfig: Object.fromEntries(['token', 'label', 'endpoint', 'executable', 'folder'].map(name => [name, {
          type: 'string', title: name, description: name, required: true, ...(name === 'token' ? {sensitive: true} : {}),
        }])),
      })),
      writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({ enabledPlugins: ['configured', 'mcp'],
        permissions: { rules: [{ tool: 'mcp_call', decision: 'allow' }] } })),
    ]);
    expect((await loadClaudePlugin(plugin)).manifest.name).toBe('configured');
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: 'mcp_call', args: { action: 'call', server: 'configured-stdio', tool: 'first' } }] },
      { text: 'done' },
    ]);
    app = await buildApp({
      cwd, env: { HOME: home, AGENT_HOME: home }, provider, agentHub: false, pluginDirs: [resolve('plugins/mcp')],
    });
    expect(app.pluginErrors).toEqual([]);
    expect(await app.storage.config('mcp.json')).toEqual({
      mcpServers: {}, privateServerNames: ['configured-stdio', 'configured-http'],
    });
    const core = app.createCore(async () => false);
    const invoke = (input: Record<string, unknown>) => core.invokeTool('mcp_call', input);
    const call = (server: string) => invoke({ action: 'call', server: 'configured-' + server, tool: 'first' });
    const page = await invoke({ action: 'list', server: 'configured-stdio' });
    expect(page).toMatchObject({ ok: true, output: { servers: [{ tools: [{ description: 'credential:[redacted]' }] }] } });
    const cursor = (page.output as { servers: { nextCursor: string }[] }).servers[0].nextCursor;
    expect(cursor).toBeTruthy();
    expect(cursor).not.toContain(token);
    expect(await invoke({ action: 'list', server: 'configured-stdio', cursor })).toMatchObject({
      ok: true, output: { servers: [{ tools: [{ name: 'second' }] }] },
    });
    expect(await call('stdio')).toMatchObject({
      ok: true, output: { content: [{ text: 'first label:[redacted]' }],
        structuredContent: { credential: '[redacted]', '[redacted]': 'property', cwd: plugin } },
    });
    expect(await invoke({ action: 'call', server: 'configured-stdio', tool: 'deny' }))
      .toMatchObject({ ok: false, error: 'denied:[redacted]' });
    expect(await call('http')).toMatchObject({ ok: true, output: { content: [{ text: 'remote:[redacted]' }] } });
    expect(observedHeaders).toEqual(['Bearer ' + token, 'Bearer ' + token]);
    const progress: unknown[] = [];
    core.subscribe(event => { if (event.kind === 'catalog' && event.event === 'tool.progress') progress.push(event.input); });
    await core.submit('test progress');
    expect(progress).toEqual([expect.objectContaining({ message: 'progress:[redacted]' })]);
    expect(JSON.stringify(provider.requests)).not.toContain(token);
    expect(provider.requests[1].messages.find(message=>message.toolCallId==='call_1_0')?.content)
      .toBe('Checked legacy MCP output');

    token = 'mcp-fixture-private-[two]+';
    await writeOptions('changed label');
    expect(await app.reloadPlugins(core)).toContain('Reloaded 2 plugins.');
    expect(await call('stdio')).toMatchObject({ ok: true, output: { content: [{ text: 'changed label:[redacted]' }] } });
    expect(await call('http')).toMatchObject({ ok: true, output: { content: [{ text: 'remote:[redacted]' }] } });
    expect(observedHeaders.slice(-2)).toEqual(['Bearer ' + token, 'Bearer ' + token]);

    // A local override with the same name must never inherit the private Authorization header.
    await mkdir(join(cwd, '.agent-compositor'), { recursive: true });
    await writeFile(join(cwd, '.agent-compositor', 'mcp.json'), JSON.stringify({
      mcpServers: { 'configured-http': {type: 'http', url} },
    }));
    expect(await call('http')).toMatchObject({ ok: true, output: { content: [{ text: 'no authorization' }] } });
    expect(observedHeaders.slice(-2)).toEqual([undefined, undefined]);
  } finally {
    await app?.close();
    if (receiver.listening) await new Promise<void>(accept => receiver.close(() => accept()));
    await rm(cwd, { recursive: true, force: true });
  }
});
