import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const model = 'installed-web-smoke';
const prompt = 'Report the installed web smoke marker.';
const reply = 'INSTALLED_WEB_AG_UI_OK';

async function readRequest(request) {
  let text = '';
  for await (const chunk of request) {
    text += chunk;
    assert.ok(text.length <= 2_000_000, 'The model fixture received an oversized request.');
  }
  return JSON.parse(text);
}

async function waitForWebAddress(child) {
  let output = '';
  let startupError;
  child.stdout.on('data', part => { output = (output + part).slice(-16_384); });
  child.on('error', error => { startupError = error; });
  for (let attempt = 0; attempt < 200; attempt++) {
    if (startupError) throw startupError;
    assert.equal(child.exitCode, null, 'The installed binary stopped before opening its web interface.');
    const address = /^Open (http:\/\/127\.0\.0\.1:\d+)\/#([A-Za-z\d_-]{43})\r?$/m.exec(output);
    if (address) return { origin: address[1], bootstrap: address[2] };
    await delay(50);
  }
  throw Error('The installed binary did not announce its local web address.');
}

async function stopChild(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return true;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  if (await Promise.race([exited, delay(4000, 'timeout', { ref: false })]) === 'timeout') {
    child.kill('SIGKILL');
    await exited;
    return false;
  }
  return true;
}

function webRequests(origin) {
  return (path, init) => fetch(origin + path, { signal: AbortSignal.timeout(15_000), ...init });
}

function bootstrapWeb(request, origin, bootstrap) {
  return request('/auth', {
    method: 'POST', headers: { origin, 'content-type': 'text/plain' }, body: bootstrap,
  });
}

async function authenticate(request, origin, bootstrap) {
  const response = await bootstrapWeb(request, origin, bootstrap);
  assert.equal(response.status, 204);
  assert.ok(!response.headers.has('set-cookie'), 'The web host must not issue a portless cookie.');
  return { authorization: `Bearer ${bootstrap}` };
}

async function expectDenied(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.ok(!response.headers.has('set-cookie'));
  assert.equal((await response.json()).code, code);
}

/** Exercise the real installed CLI and its served browser SDK outside the checkout. */
export async function smokeWeb(binary, output) {
  const root = await mkdtemp(join(tmpdir(), 'compositor-web-smoke-'));
  const served = [];
  const modelFailures = [];
  const provider = createServer((request, response) => {
    if (request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: model }] }));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    void readRequest(request).then(input => {
      assert.equal(input.model, model);
      assert.equal(input.stream, true);
      assert.ok(input.messages.some(message => message.role === 'user' && message.content === prompt));
      served.push(input.model);
      const data = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(data({ content: reply }) + data({}, 'stop') + 'data: [DONE]\n\n');
    }).catch(error => {
      modelFailures.push(error.message);
      response.writeHead(500).end();
    });
  });
  let child;
  try {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const home = join(root, 'home');
    const cwd = join(root, 'configured project');
    await Promise.all([mkdir(home), mkdir(cwd)]);
    await writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({
      enabledPlugins: [], compaction: { enabled: false },
      agent: { tools: [], builtinTools: [], controlTools: [], skills: false, projectContext: false, verifyCompletion: false },
    }));
    const env = {
      HOME: home, USERPROFILE: home, AGENT_HOME: join(home, '.agent-compositor'), XDG_CONFIG_HOME: join(home, '.config'),
      AGENT_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`, AGENT_MODEL: model, AGENT_API_KEY: '',
    };
    for (const key of ['PATH', 'LANG', 'LC_ALL']) if (process.env[key]) env[key] = process.env[key];
    const open = (...args) => spawn(resolve(binary), ['--serve', '--port', '0', '--cwd', cwd, ...args], {
      cwd: root, env, stdio: ['ignore', 'pipe', 'ignore'],
    });
    child = open();
    const { origin, bootstrap } = await waitForWebAddress(child);
    const request = webRequests(origin);
    const otherOrigin = `http://127.0.0.1:${provider.address().port}`;
    const invalidToken = `${bootstrap.slice(0, -1)}${bootstrap.endsWith('a') ? 'b' : 'a'}`;

    const assets = await Promise.all([
      ['/', /^text\/html\b/, /id="composer"/],
      ['/demo.css', /^text\/css\b/, /\.workspace/],
      ['/demo.js', /javascript\b/, /import\('\.\/ag-ui-client\.js'\)/],
      ['/workflows.js', /javascript\b/, /import\('\.\/ag-ui-client\.js'\)/],
      ['/ag-ui-client.js', /javascript\b/, /as HttpAgent/],
    ].map(async ([path, contentType, marker]) => {
      const response = await request(path);
      assert.equal(response.status, 200, `Missing installed asset ${path}`);
      assert.match(response.headers.get('content-type') ?? '', contentType);
      const body = Buffer.from(await response.arrayBuffer());
      assert.ok(marker.test(body.toString('utf8')), `Unexpected body for ${path}`);
      return { path, body, sha256: createHash('sha256').update(body).digest('hex') };
    }));
    await expectDenied(await bootstrapWeb(request, otherOrigin, bootstrap), 403, 'invalid_origin');
    await expectDenied(await bootstrapWeb(request, origin, ''), 401, 'access_required');
    await expectDenied(await bootstrapWeb(request, origin, invalidToken), 401, 'access_required');
    const headers = await authenticate(request, origin, bootstrap);
    for (const path of ['/ag-ui', '/ag-ui/history']) {
      await expectDenied(await request(path), 401, 'access_required');
      await expectDenied(await request(path, { headers: { authorization: `Bearer ${invalidToken}` } }), 401, 'access_required');
      await expectDenied(await request(path, { headers: { ...headers, origin: otherOrigin } }), 403, 'invalid_origin');
    }
    const access = await request('/ag-ui', { headers });
    assert.equal(access.status, 200);
    const capability = await access.json();
    assert.equal(capability.protocol, 'ag-ui');
    assert.equal(capability.features?.configuredProject, true);
    assert.ok(typeof capability.threadId === 'string' && capability.threadId.length > 0);
    const probe = (origin, authorization) => request('/ag-ui', {
      method: 'POST', headers: { origin, 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
      body: JSON.stringify({ threadId: capability.threadId, runId: randomUUID(),
        messages: [{ id: randomUUID(), role: 'user', content: prompt }] }),
    });
    await expectDenied(await probe(origin), 401, 'access_required');
    await expectDenied(await probe(origin, `Bearer ${invalidToken}`), 401, 'access_required');
    await expectDenied(await probe(otherOrigin, headers.authorization), 403, 'invalid_origin');

    const client = assets.find(asset => asset.path === '/ag-ui-client.js');
    const { HttpAgent } = await import(`data:text/javascript;base64,${client.body.toString('base64')}`);
    assert.equal(typeof HttpAgent, 'function');
    const agent = new HttpAgent({
      url: origin + '/ag-ui', threadId: capability.threadId, headers: { ...headers, origin },
      initialMessages: [{ id: randomUUID(), role: 'user', content: prompt }],
    });
    const runId = randomUUID();
    const abortController = new AbortController();
    const runTimeout = setTimeout(() => abortController.abort(), 15_000);
    const events = [];
    try {
      await agent.runAgent({ runId, abortController }, { onEvent({ event }) { events.push(event); } });
    } finally { clearTimeout(runTimeout); }
    assert.deepEqual(modelFailures, []);
    assert.deepEqual(served, [model]);
    assert.equal(events[0]?.type, 'RUN_STARTED');
    assert.equal(events[0].runId, runId);
    assert.equal(events.filter(event => event.type === 'TEXT_MESSAGE_CONTENT').map(event => event.delta).join(''), reply);
    assert.equal(events.at(-1)?.type, 'RUN_FINISHED');
    assert.equal(events.at(-1).runId, runId);
    assert.ok(!JSON.stringify(events).includes(bootstrap), 'Web authentication must stay out of the AG-UI event stream.');

    assert.ok(await stopChild(child), 'The installed web host failed to stop gracefully.');
    child = open('--continue');
    const resumed = await waitForWebAddress(child);
    const resumeRequest = webRequests(resumed.origin);
    await expectDenied(await resumeRequest('/ag-ui/history', { headers }), 401, 'access_required');
    const resumedHeaders = await authenticate(resumeRequest, resumed.origin, resumed.bootstrap);
    const resumedAccess = await resumeRequest('/ag-ui', { headers: resumedHeaders });
    assert.equal(resumedAccess.status, 200);
    assert.equal((await resumedAccess.json()).threadId, capability.threadId);
    const history = await resumeRequest('/ag-ui/history', { headers: resumedHeaders });
    assert.equal(history.status, 200);
    assert.deepEqual((await history.json()).messages.map(({ role, content }) => [role, content]), [
      ['user', prompt], ['assistant', reply],
    ]);
    const report = {
      ok: true, paidRequests: 0, modelRequests: served.length,
      authentication: { scheme: 'Bearer', crossPortOriginDenied: true, oldTokenDeniedAfterRestart: true, cookiesIssued: false },
      assets: assets.map(({ path, body, sha256 }) => ({ path, bytes: body.byteLength, sha256 })),
      lifecycle: events.map(event => event.type), resumedMessages: 2,
    };
    if (output) {
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, JSON.stringify(report, null, 2) + '\n');
    }
    return report;
  } finally {
    try { await stopChild(child); }
    finally {
      provider.closeAllConnections();
      if (provider.listening) await new Promise(done => provider.close(done));
      await rm(root, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) throw Error('Usage: node tools/release/web-smoke.mjs <installed-compositor> [report.json]');
  console.log(JSON.stringify(await smokeWeb(process.argv[2], process.argv[3])));
}
