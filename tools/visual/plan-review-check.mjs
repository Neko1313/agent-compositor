import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';

const repository = resolve(import.meta.dirname, '../..');
const output = resolve(process.env.VISUAL_OUTPUT ?? 'dist/visual-plan-review');
const root = await mkdtemp(join(tmpdir(), 'compositor-plan-review-'));
const binary = process.env.VISUAL_EXECUTABLE ? resolve(process.env.VISUAL_EXECUTABLE) : undefined;
const report = { ok: false, mode: binary ? 'native' : 'source', checks: [], screenshots: [], errors: [] };
await mkdir(output, { recursive: true });

const firstPrompt = 'Prepare the fixture plan.';
const secondPrompt = 'Present the revised fixture plan.';
const summary = 'Review the implementation plan.';
const refusedReply = 'Planning stays active.';
const approvedReply = 'Plan review is complete.';
const planLines = [
  'Plan to verify the workspace fixture.',
  '',
  '  Preserve indentation and  consecutive spaces. Проверка 📋',
  '',
  ...Array.from({ length: 36 }, (_, index) => `  ${index + 1}. Check the recorded fixture input.`),
  '',
  'Finish only after checking the final fixture marker.',
];
const firstPlan = planLines.join('\r\n');
const revisedPlan = planLines.map((line, index) => index === 0 ? 'Revised plan for the workspace fixture.' : line).join('\n');
const tokenUrl = /http:\/\/127\.0\.0\.1:\d+\/#[A-Za-z0-9_-]{43}/u;
const redact = text => text.replace(/(?:#|Bearer )[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gu, '[redacted]');

function call(name, args = {}, id = `fixture-${name}`) {
  return { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}

const model = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404).end();
    return;
  }
  try {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    const { model: modelName, messages, tools } = JSON.parse(Buffer.concat(body).toString('utf8'));
    assert.equal(modelName, 'plan-review-fixture');
    const last = messages.at(-1);
    const user = messages.findLast(message => message.role === 'user')?.content ?? '';
    const revised = typeof user === 'string' && user.startsWith(secondPrompt);
    assert.ok(revised || typeof user === 'string' && user.startsWith(firstPrompt), 'Unexpected fixture prompt');
    const exitId = revised ? 'fixture-exit-plan-revised' : 'fixture-exit-plan';
    let delta;
    if (last.role === 'user' && !revised) {
      assert.ok(tools.some(tool => tool.function.name === 'enter_plan_mode'));
      delta = call('enter_plan_mode');
    } else if (last.role === 'user' || last.tool_call_id === 'fixture-enter_plan_mode') {
      assert.ok(tools.some(tool => tool.function.name === 'exit_plan_mode'));
      delta = call('exit_plan_mode', { plan: revised ? revisedPlan : firstPlan }, exitId);
    } else {
      assert.equal(last.tool_call_id, exitId);
      if (revised) assert.match(last.content, /Plan approved\.|"planning"\s*:\s*false/);
      else assert.match(last.content, /denied|declined|not approved/i);
      delta = { content: revised ? approvedReply : refusedReply };
    }
    const event = { choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
  } catch (error) {
    report.errors.push(redact(error.message));
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
});

async function project(label) {
  const cwd = join(root, label, 'project');
  const agentHome = join(root, label, 'home');
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({
    enabledPlugins: ['plan-mode'],
    providers: { default: { type: 'openai-compat', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, model: 'plan-review-fixture' } },
    agent: { skills: false, projectContext: false, fileReferences: false },
  }));
  return {
    parameters: [...(binary ? [] : ['packages/app/src/bin.ts']), '--cwd', cwd,
      ...(binary ? [] : ['--plugins', join(repository, 'plugins/plan-mode')])],
    env: { PATH: process.env.PATH, LANG: process.env.LANG, HOME: agentHome, AGENT_HOME: agentHome, AGENT_GRAPHICS: 'off' },
  };
}

function launch(command, args, env, onLine) {
  const child = spawn(command, args, { cwd: repository, env, stdio: ['pipe', 'pipe', 'pipe'] });
  createInterface({ input: child.stdout }).on('line', onLine);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  const done = once(child, 'close');
  return {
    child, done, failure: () => redact(stderr),
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await done.catch(() => {});
    },
  };
}

async function screenshot(page, name) {
  await page.screenshot({ path: join(output, name) });
  report.screenshots.push(name);
}

async function verifyWeb(browser) {
  const { parameters, env } = await project('browser');
  const address = Promise.withResolvers();
  const host = launch(binary ?? 'bun', [...parameters, '--serve', '--port', '0'], env, line => {
    const url = line.match(tokenUrl)?.[0];
    if (url) address.resolve(url);
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 880 } });
  page.on('pageerror', error => report.errors.push(redact(error.message)));
  await page.addInitScript(() => {
    const fetchRequest = window.fetch.bind(window);
    window.planReviewStreams = [];
    window.fetch = async (input, init) => {
      const response = await fetchRequest(input, init);
      const url = new URL(input instanceof Request ? input.url : input, window.location.href);
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      if (url.origin === window.location.origin && url.pathname === '/ag-ui' && method === 'POST') {
        window.planReviewStreams.push(response.clone().text().catch(() => ''));
      }
      return response;
    };
  });
  const timeout = setTimeout(() => address.reject(Error('The configured web host did not print a connection URL.')), 20_000);
  try {
    const url = await Promise.race([address.promise, host.done.then(() => { throw Error(host.failure() || 'The configured web host exited.'); })]);
    await page.goto(url);
    await page.getByText('Ready', { exact: true }).waitFor();
    const compose = page.getByRole('textbox', { name: 'Message', exact: true });
    const approval = page.getByRole('form', { name: 'Approve exit_plan_mode?', exact: true });
    const document = approval.getByRole('region', { name: 'Approval document', exact: true });
    for (const [prompt, plan, action, reply] of [
      [firstPrompt, firstPlan, 'Deny', refusedReply],
      [secondPrompt, revisedPlan, 'Approve once', approvedReply],
    ]) {
      if (action === 'Approve once') await page.setViewportSize({ width: 390, height: 844 });
      const streamIndex = await page.evaluate(() => window.planReviewStreams.length);
      await compose.fill(prompt);
      await compose.press('Enter');
      await approval.getByText(summary, { exact: true }).waitFor();
      await document.waitFor();
      assert.equal(await document.textContent(), plan);
      const stream = await page.evaluate(index => window.planReviewStreams[index], streamIndex);
      assert.ok(stream.includes('"type":"interrupt"'));
      assert.ok(!stream.includes(planLines.at(-1)), 'Private review content is absent from the interrupt stream');
      assert.ok(await document.evaluate(node => node.scrollHeight > node.clientHeight));
      const answer = approval.getByRole('button', { name: action, exact: true });
      assert.ok(await answer.evaluate(button => button.getBoundingClientRect().bottom <=
        button.closest('#interactions').getBoundingClientRect().bottom), 'Decision controls fit below the plan');
      await screenshot(page, action === 'Deny' ? 'web-plan-review.png' : 'web-plan-revised.png');
      await answer.click();
      await page.getByRole('region', { name: 'Conversation' }).getByText(reply, { exact: true }).waitFor();
    }
    report.checks.push('Configured Web verifies the private plan exactly, keeps it out of AG-UI interrupt events, and supports deny and approve');
  } catch (error) {
    await screenshot(page, 'web-failure.png').catch(() => {});
    throw error;
  } finally {
    clearTimeout(timeout);
    await page.close();
    await host.stop();
  }
}

async function verifyInk(browser) {
  const { parameters, env } = await project('ink');
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', error => report.errors.push(redact(error.message)));
  const assets = new Map([
    ['/', 'tools/visual/terminal.html'], ['/xterm.js', 'node_modules/@xterm/xterm/lib/xterm.js'],
    ['/unicode11.js', 'node_modules/@xterm/addon-unicode11/lib/addon-unicode11.js'],
    ['/graphics.js', 'tools/visual/graphics.js'], ['/performance.js', 'tools/visual/performance.js'],
    ['/xterm.css', 'node_modules/@xterm/xterm/css/xterm.css'],
  ]);
  await page.route('http://plan-review-terminal.test/**', async route => {
    const asset = assets.get(new URL(route.request().url()).pathname);
    if (asset) await route.fulfill({ path: join(repository, asset) });
    else await route.abort();
  });
  const buffered = [];
  let socket;
  let ansi = '';
  await page.routeWebSocket('ws://plan-review-terminal.test/ws', connection => {
    socket = connection;
    connection.onMessage(frame => host.child.stdin.write(`${frame}\n`));
    for (const line of buffered.splice(0)) connection.send(line);
  });
  const host = launch(process.env.PYTHON ?? 'python3', ['-u', 'tools/visual/pty_bridge.py', binary ?? 'bun', ...parameters], env, line => {
    const frame = JSON.parse(line);
    if (frame.type === 'data') ansi += frame.data;
    if (socket) socket.send(line);
    else buffered.push(line);
  });
  const waitText = async text => {
    try { await page.waitForFunction(text => window.visual?.text().includes(text), text, { timeout: 15_000 }); }
    catch (error) { throw Error(`Ink did not show ${JSON.stringify(text)}. ${host.failure()}`, { cause: error }); }
  };
  try {
    await page.goto('http://plan-review-terminal.test/');
    await waitText('Describe your task');
    await page.evaluate(() => { visual.terminal.resize(128, 41); visual.terminal.focus(); });
    for (const [prompt, plan, choice, reply] of [
      [firstPrompt, firstPlan, 'n', refusedReply],
      [secondPrompt, revisedPlan, 'y', approvedReply],
    ]) {
      await page.keyboard.type(prompt);
      await waitText(prompt);
      await page.keyboard.press('Enter');
      await waitText('Tool: exit_plan_mode');
      await waitText(summary);
      await waitText('Y allow once');
      assert.ok(!(await page.evaluate(() => visual.text())).includes('A allow for session'));
      await screenshot(page, choice === 'n' ? 'ink-plan-review.png' : 'ink-plan-revised.png');
      const expected = plan.split(/\r?\n/).filter(Boolean);
      const seen = new Set();
      for (let scan = 0; scan < 20 && seen.size < expected.length; scan++) {
        const visible = await page.evaluate(() => visual.text());
        for (const line of expected) if (visible.includes(line)) seen.add(line);
        if (seen.size === expected.length) break;
        await page.keyboard.press('PageDown');
        await page.waitForFunction(previous => visual.text() !== previous, visible);
      }
      assert.deepEqual([...seen], expected);
      await screenshot(page, choice === 'n' ? 'ink-plan-scrolled.png' : 'ink-plan-revised-scrolled.png');
      await page.keyboard.press(choice);
      await waitText(reply);
      await waitText('Describe your task');
    }
    report.checks.push('Real Ink scrolls through every plan line without changing visible spacing and has one-time deny and approve controls');
  } catch (error) {
    await screenshot(page, 'ink-failure.png').catch(() => {});
    const cells = await page.evaluate(() => window.visual?.text()).catch(() => undefined);
    if (cells) await writeFile(join(output, 'ink-failure.txt'), cells);
    throw error;
  } finally {
    await page.close();
    await host.stop();
    await writeFile(join(output, 'ink-terminal.ansi'), ansi);
  }
}

let browser;
try {
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {});
  await verifyWeb(browser);
  await verifyInk(browser);
  report.ok = report.errors.length === 0;
} catch (error) {
  report.errors.push(redact(error.stack ?? String(error)));
} finally {
  await browser?.close();
  if (model.listening) {
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
  }
  await rm(root, { recursive: true, force: true });
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
