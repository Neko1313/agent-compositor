import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';

const repository = resolve(import.meta.dirname, '../..');
const output = resolve(process.env.VISUAL_OUTPUT ?? 'dist/visual-background-tasks');
const root = await mkdtemp(join(tmpdir(), 'compositor-visual-tasks-'));
const binary = process.env.VISUAL_EXECUTABLE ? resolve(process.env.VISUAL_EXECUTABLE) : undefined;
const report = { ok: false, mode: binary ? 'native' : 'source', checks: [], screenshots: [], errors: [] };
await mkdir(output, { recursive: true });

const tokenUrl = /http:\/\/127\.0\.0\.1:\d+\/#[A-Za-z0-9_-]{43}/u;
const redact = text => text.replace(/(?:#|Bearer )[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gu, '[redacted]');
const activeJobs = new Map();
let modelRequests = 0;
const parallelPrompt = 'I have a separate question for Main.';
const parallelReply = 'Main can answer while its background tasks run.';
const workerOutput = 'PRIVATE_FIXTURE_WORKER_OUTPUT\n<b>Literal fixture text</b>';
const followupOutput = 'Continued from the saved worker context.';
const checkpointRead = 'Fixture evidence saved before the process stopped.';
const completionReply = 'Background task notification received.';
const reviewText = 'Fixture content that requires approval';

function job(mode, action, label, source) {
  const prompt = `Start ${mode} fixture ${action}.`;
  const gate = {
    ask: action === 'completion' || action === 'pending stop',
    write: mode === 'Ink' && action === 'completion',
    probe: action === 'process exit',
    question: action === 'pending stop' ? 'Which spare fixture color?' : 'Which fixture color?',
    written: Promise.withResolvers(),
    handle: Promise.withResolvers(), source,
    label, workerPrompt: `PRIVATE_FIXTURE_WORKER_${mode.toUpperCase()}_${action.toUpperCase()}`,
    acknowledgment: `Started ${label}.`, received: Promise.withResolvers(), released: Promise.withResolvers(), disconnected: Promise.withResolvers(),
  };
  activeJobs.set(prompt, gate);
  return { prompt, ...gate };
}

function providerReply(response, delta) {
  if (!response.headersSent) response.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = { choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] };
  response.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
}

const model = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404).end();
    return;
  }
  try {
    modelRequests++;
    const body = [];
    for await (const chunk of request) body.push(chunk);
    const { model: modelName, messages, tools } = JSON.parse(Buffer.concat(body).toString('utf8'));
    assert.equal(modelName, 'background-tasks-fixture');
    const last = messages.at(-1);
    const content = typeof last.content === 'string' ? last.content : '';
    const lastUser = messages.findLast(message => message.role === 'user')?.content;
    const worker = [...activeJobs.values()].find(job => lastUser?.startsWith(job.workerPrompt));
    const turn = activeJobs.get(lastUser);
    const answering = last.role === 'tool' && worker?.ask;
    if (last.role === 'user' && worker?.source) {
      assert.ok(messages.some(message => message.role === 'user' && message.content.startsWith(worker.source.workerPrompt)));
      if (worker.source.probe) {
        assert.ok(messages.some(message => message.role === 'tool' && message.content.includes(checkpointRead)));
        assert.ok(messages.some(message => message.role === 'user' && message.content.includes('The previous worker was interrupted')));
      } else {
        assert.ok(messages.some(message => message.role === 'assistant' && message.content === workerOutput));
        assert.ok(messages.some(message => message.role === 'tool' && message.content.includes('Blue')));
      }
      providerReply(response, { content: followupOutput });
    } else if (last.role === 'user' && worker?.probe) {
      providerReply(response, { tool_calls: [{ index: 0, id: 'fixture-before-stop', type: 'function', function: {
        name: 'read', arguments: JSON.stringify({ path: 'checkpoint-fixture.txt' }),
      } }] });
    } else if (last.role === 'user' && worker?.ask) {
      worker.received.resolve();
      providerReply(response, { tool_calls: [{ index: 0, id: 'fixture-worker-question', type: 'function', function: {
        name: 'ask_user', arguments: JSON.stringify({ question: worker.question, options: ['Amber', 'Blue'] }),
      } }] });
    } else if (answering && worker.write && last.tool_call_id === 'fixture-worker-question') {
      assert.match(content, /Blue/u);
      providerReply(response, { tool_calls: [{ index: 0, id: 'fixture-worker-write', type: 'function', function: {
        name: 'write', arguments: JSON.stringify({ path: 'reviewed.txt', content: reviewText }),
      } }] });
    } else if (worker && (last.role === 'user' || answering || worker.probe && last.role === 'tool')) {
      if (answering && worker.write) {
        assert.match(content, /reviewed\.txt/u);
        worker.written.resolve();
      }
      else if (answering) assert.match(content, /Blue/u);
      if (worker.probe) assert.ok(content.includes(checkpointRead));
      response.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      response.once('close', () => { if (!response.writableFinished) worker.disconnected.resolve(); });
      worker.received.resolve();
      await worker.released.promise;
      if (!response.destroyed) providerReply(response, { content: workerOutput });
    } else if (last.role === 'user' && turn) {
      const task = tools.find(tool => tool.function.name === 'task');
      assert.ok(task?.function.parameters.properties.runInBackground);
      const resumeFromTaskId = turn.source ? await turn.source.handle.promise : undefined;
      providerReply(response, { tool_calls: [{ index: 0, id: `fixture-task-${turn.label.replace(/\W+/g, '-').toLowerCase()}`, type: 'function', function: {
        name: 'task', arguments: JSON.stringify({ prompt: turn.workerPrompt, description: turn.label, runInBackground: true, resumeFromTaskId }),
      } }] });
    } else if (last.role === 'tool' && turn) {
      assert.ok(content.includes(turn.label) && /"status"\s*:\s*"running"/u.test(content),
        `The launch did not return a running handle: ${content.slice(0, 250)}`);
      turn.handle.resolve(JSON.parse(content.split('\n')[0]).id);
      providerReply(response, { content: turn.acknowledgment });
    } else if (last.role === 'user' && content.startsWith(parallelPrompt)) {
      providerReply(response, { content: parallelReply });
    } else {
      assert.ok(/background.{0,20}tasks?|task.{0,80}(completed|stopped)/isu.test(content),
        `Unexpected model request (${last.role}): ${content.slice(0, 240)}`);
      providerReply(response, { content: completionReply });
    }
  } catch (error) {
    report.errors.push(redact(error.message));
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
});

async function project(label) {
  const cwd = join(root, label, 'project');
  const home = join(root, label, 'home');
  await mkdir(cwd, { recursive: true });
  await writeFile(join(cwd, 'checkpoint-fixture.txt'), checkpointRead);
  await writeFile(join(cwd, 'agent-compositor.json'), JSON.stringify({
    enabledPlugins: ['session-manager'],
    providers: { default: { type: 'openai-compat', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, model: 'background-tasks-fixture' } },
    agent: { skills: false, projectContext: false, fileReferences: false, verifyCompletion: false },
    permissions: { rules: [{ tool: 'task', decision: 'allow' }] },
  }));
  return {
    cwd,
    args: [...(binary ? [] : ['packages/app/src/bin.ts']), '--cwd', cwd],
    env: { PATH: process.env.PATH, LANG: process.env.LANG, HOME: home, AGENT_HOME: home, AGENT_GRAPHICS: 'off' },
  };
}

function launch(command, args, env, onLine) {
  const child = spawn(command, args, { cwd: repository, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const done = once(child, 'close');
  createInterface({ input: child.stdout }).on('line', onLine);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  return {
    child, done, failure: () => redact(stderr),
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await done.catch(() => {});
    },
  };
}

async function deadline(promise, description, ms = 15_000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(description)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function screenshot(page, name) {
  await page.screenshot({ path: join(output, name) });
  report.screenshots.push(name);
}

async function verifyWeb(browser) {
  const completion = job('web', 'completion', 'Review fixture');
  const stopping = job('web', 'cancellation', 'Check fixture metadata');
  const interrupted = job('web', 'process exit', 'Await interrupted fixture');
  const { args, env } = await project('web');
  function startHost(resume = []) {
    const address = Promise.withResolvers();
    const running = launch(binary ?? 'bun', [...args, '--serve', '--port', '0', ...resume], env, line => {
      const url = line.match(tokenUrl)?.[0];
      if (url) address.resolve(url);
    });
    const url = () => deadline(Promise.race([address.promise, running.done.then(() => {
      throw Error(running.failure() || 'The configured host exited.');
    })]), 'The configured host did not print a connection URL.');
    return { ...running, url };
  }
  let host = startHost();
  const page = await browser.newPage({ viewport: { width: 1250, height: 820 } });
  page.on('pageerror', error => report.errors.push(redact(error.message)));
  page.setDefaultTimeout(15_000);
  try {
    await page.goto(await host.url());
    await page.getByText('Ready', { exact: true }).waitFor();
    const toggle = page.getByRole('button', { name: 'Background tasks', exact: true });
    const panel = page.getByRole('region', { name: 'Background tasks', exact: true });
    const byLabel = label => panel.getByRole('listitem').filter({ hasText: label });
    const compose = page.getByRole('textbox', { name: 'Message', exact: true });
    const conversation = page.getByRole('region', { name: 'Conversation', exact: true });
    const say = async (text, answer) => {
      await compose.fill(text);
      await compose.press('Enter');
      await conversation.getByText(answer, { exact: true }).waitFor();
      await page.getByText('Complete', { exact: true }).waitFor();
    };
    assert.equal(await toggle.isVisible(), false);
    for (const task of [completion, stopping]) {
      await say(task.prompt, task.acknowledgment);
      await deadline(task.received.promise, `${task.label} did not arrive at its isolated worker.`);
    }
    await toggle.click();
    await byLabel(completion.label).getByText('Running', { exact: true }).waitFor();
    await byLabel(stopping.label).getByText('Running', { exact: true }).waitFor();
    assert.equal(await toggle.locator('#task-active-count').textContent(), '2');
    await screenshot(page, 'web-tasks-running.png');
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    await say(parallelPrompt, parallelReply);
    await page.setViewportSize({ width: 390, height: 844 });
    await toggle.click();
    await byLabel(completion.label).getByRole('button', { name: 'Review requests (1)' }).click();
    await panel.getByText('Which fixture color?', { exact: true }).first().waitFor();
    await panel.getByText('Blue', { exact: true }).click();
    await screenshot(page, 'web-task-question-mobile.png');
    await panel.getByRole('button', { name: 'Send answers' }).click();
    await panel.getByText('Which fixture color?', { exact: true }).first().waitFor({ state: 'hidden' });
    await byLabel(stopping.label).getByRole('button', { name: `Stop task: ${stopping.label}`, exact: true }).click();
    await byLabel(stopping.label).getByText('Stopped', { exact: true }).waitFor();
    await deadline(stopping.disconnected.promise, 'The stopped worker connection remained open.');
    await byLabel(completion.label).getByText('Running', { exact: true }).waitFor();
    completion.released.resolve();
    await byLabel(completion.label).getByText('Completed', { exact: true }).waitFor();
    assert.equal(await panel.getByRole('button', { name: /^Stop task:/u }).count(), 0);
    assert.doesNotMatch(await panel.textContent(), /PRIVATE_FIXTURE_WORKER_/u);
    await screenshot(page, 'web-tasks-settled-mobile.png');
    await assert.rejects(page.waitForEvent('request', {
      predicate: request => request.method() === 'GET' && new URL(request.url()).pathname === '/ag-ui/tasks', timeout: 2100,
    }), { name: 'TimeoutError' });
    report.checks.push('Configured Web keeps Main usable while two background workers run, stops only the selected worker, shows the other completion, and stops polling when settled');
    report.checks.push('Configured Web opens a pending worker question from Tasks and returns the selected answer to that worker');
    await toggle.click();
    await panel.waitFor({ state: 'hidden' });
    await say(interrupted.prompt, interrupted.acknowledgment);
    await deadline(interrupted.received.promise, 'The worker held for process exit did not start.');
    const requests = modelRequests;
    assert.ok(host.child.kill('SIGKILL'));
    assert.equal((await host.done)[1], 'SIGKILL');
    await deadline(interrupted.disconnected.promise, 'The terminated host left its worker connection open.');
    host = startHost(['--continue']);
    await page.goto(await host.url());
    await toggle.click();
    await byLabel(completion.label).getByText('Completed', { exact: true }).waitFor();
    await byLabel(stopping.label).getByText('Stopped', { exact: true }).waitFor();
    await byLabel(interrupted.label).getByText('Stopped', { exact: true }).waitFor();
    const openOutput = byLabel(completion.label).getByRole('button', { name: `View result: ${completion.label}` });
    await openOutput.focus();
    await page.keyboard.press('Enter');
    const savedResult = panel.getByRole('region', { name: `Task result: ${completion.label}` });
    await savedResult.locator('pre').waitFor();
    assert.equal(await savedResult.locator('pre').textContent(), workerOutput);
    assert.equal(await savedResult.locator('pre b').count(), 0);
    await screenshot(page, 'web-task-result-mobile.png');
    await page.setViewportSize({ width: 1250, height: 820 });
    await screenshot(page, 'web-task-result-desktop.png');
    await byLabel(interrupted.label).getByRole('button', { name: `View details: ${interrupted.label}` }).click();
    await savedResult.waitFor({ state: 'hidden' });
    await panel.getByText('The previous session ended before this task finished.', { exact: true }).waitFor();
    assert.equal(modelRequests, requests);
    report.checks.push('Configured Web resumes task history after process termination, reports the interrupted worker as stopped, and does not call the model');
    report.checks.push('Configured Web loads restored output on demand as literal text and can switch to the interrupted task details');
    const followup = job('web', 'follow-up', 'Continue interrupted web fixture', interrupted);
    const followupInput = panel.getByRole('textbox', { name: 'Follow-up instructions' });
    await followupInput.fill(followup.workerPrompt);
    await page.setViewportSize({ width: 390, height: 844 });
    await screenshot(page, 'web-task-continue-mobile.png');
    await page.setViewportSize({ width: 1250, height: 820 });
    await screenshot(page, 'web-task-continue-desktop.png');
    await panel.getByRole('button', { name: 'Continue task', exact: true }).click();
    await panel.waitFor({ state: 'hidden' });
    await page.getByText('Task follow-up started', { exact: true }).waitFor();
    await toggle.click();
    await byLabel(interrupted.label).getByRole('button', { name: `View result: ${interrupted.label}` }).click();
    await panel.getByText(followupOutput, { exact: true }).waitFor();
    await screenshot(page, 'web-task-followup.png');
    report.checks.push('Configured Web uses the task panel to continue the interrupted worker directly from the read result committed before SIGKILL');
  } catch (error) {
    await screenshot(page, 'web-failure.png').catch(() => {});
    throw error;
  } finally {
    completion.released.resolve();
    stopping.released.resolve();
    interrupted.released.resolve();
    await page.close();
    await host.stop();
  }
}

async function verifyInk(browser) {
  const completion = job('Ink', 'completion', 'Inspect local fixture');
  const stopping = job('Ink', 'cancellation', 'Check local metadata');
  const waiting = job('Ink', 'pending stop', 'Review secondary fixture');
  const { args, env, cwd } = await project('ink');
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.on('pageerror', error => report.errors.push(redact(error.message)));
  const assets = new Map([
    ['/', 'tools/visual/terminal.html'], ['/xterm.js', 'node_modules/@xterm/xterm/lib/xterm.js'],
    ['/unicode11.js', 'node_modules/@xterm/addon-unicode11/lib/addon-unicode11.js'],
    ['/graphics.js', 'tools/visual/graphics.js'], ['/performance.js', 'tools/visual/performance.js'],
    ['/xterm.css', 'node_modules/@xterm/xterm/css/xterm.css'],
  ]);
  await page.route('http://background-tasks-terminal.test/**', async route => {
    const asset = assets.get(new URL(route.request().url()).pathname);
    if (asset) await route.fulfill({ path: join(repository, asset) });
    else await route.abort();
  });
  const buffered = [];
  let socket;
  let ansi = '';
  await page.routeWebSocket('ws://background-tasks-terminal.test/ws', connection => {
    socket = connection;
    connection.onMessage(frame => host.child.stdin.write(`${frame}\n`));
    for (const line of buffered.splice(0)) connection.send(line);
  });
  const startTerminal = (resume = []) => launch(process.env.PYTHON ?? 'python3', ['-u', 'tools/visual/pty_bridge.py', binary ?? 'bun', ...args, ...resume], env, line => {
    const frame = JSON.parse(line);
    if (frame.type === 'data') ansi += frame.data;
    if (socket) socket.send(line);
    else buffered.push(line);
  });
  let host = startTerminal();
  const waitText = async text => {
    try { await page.waitForFunction(text => window.visual?.text().includes(text), text, { timeout: 15_000 }); }
    catch (error) { throw Error(`Ink did not show ${JSON.stringify(text)}. ${host.failure()}`, { cause: error }); }
  };
  const submit = async text => {
    await page.keyboard.type(text);
    await waitText(text);
    await page.keyboard.press('Enter');
  };
  try {
    await page.goto('http://background-tasks-terminal.test/');
    await waitText('Describe your task');
    await page.evaluate(() => { visual.terminal.resize(128, 42); visual.terminal.focus(); });
    await submit('/tasks');
    await waitText('No background tasks in this session.');
    for (const task of [completion, stopping, waiting]) {
      await submit(task.prompt);
      await waitText(task.acknowledgment);
      await deadline(task.received.promise, `${task.label} did not reach the Ink worker.`);
      await waitText('Describe your task');
    }
    await submit('/tasks');
    await waitText(`${stopping.label} · running · `);
    const ids = await page.evaluate(labels => labels.map(label => {
      const line = visual.text().split('\n').find(row => row.includes(`${label} · running · `));
      return line?.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/u)?.[0];
    }), [completion.label, stopping.label, waiting.label]);
    assert.ok(ids.every(Boolean));
    await screenshot(page, 'ink-tasks-running.png');
    await submit(parallelPrompt);
    await waitText(parallelReply);
    await waitText('Describe your task');
    assert.doesNotMatch(await page.evaluate(() => visual.text()), /Which (spare )?fixture color\?/u);
    await submit('/tasks review');
    await waitText(`${completion.label} · 1 pending · /tasks review ${ids[0]}`);
    await waitText(`${waiting.label} · 1 pending · /tasks review ${ids[2]}`);
    await submit(`/tasks stop ${ids[2]}`);
    await waitText(`${waiting.label} · stopped · ${ids[2]}`);
    await submit(`/tasks review ${ids[2]}`);
    await waitText('This task has no pending requests.');
    await submit(`/tasks review ${ids[0]}`);
    await waitText(completion.question);
    await screenshot(page, 'ink-task-question.png');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await waitText(`${completion.label} requested an approval.`);
    await submit('/tasks review');
    await waitText(`${completion.label} · 1 pending · /tasks review ${ids[0]}`);
    await submit(`/tasks review ${ids[0]}`);
    await waitText('Tool: write');
    await waitText(reviewText);
    const saved = join(cwd, 'reviewed.txt');
    await assert.rejects(readFile(saved), { code: 'ENOENT' });
    await screenshot(page, 'ink-task-approval.png');
    await page.keyboard.press('y');
    await deadline(completion.written.promise, 'The worker did not receive a successful write result.');
    assert.equal(await readFile(saved, 'utf8'), reviewText);
    await waitText('Describe your task');
    await submit(`/tasks stop ${ids[1]}`);
    await waitText(`${stopping.label} · stopped · ${ids[1]}`);
    await deadline(stopping.disconnected.promise, 'The stopped Ink worker connection remained open.');
    completion.released.resolve();
    await waitText(completionReply);
    await waitText('Describe your task');
    await submit('/tasks');
    await waitText(`${completion.label} · completed · ${ids[0]}`);
    await waitText(`${stopping.label} · stopped · ${ids[1]}`);
    await screenshot(page, 'ink-tasks-settled.png');
    report.checks.push('Real Ink runs Main independently, lists session-owned tasks, stops the chosen task by ID, and receives a real completion notification');
    report.checks.push('Real Ink reviews a question and a write approval from its chosen worker and revokes a different worker’s pending request when stopped');
    const requests = modelRequests;
    await page.goto('about:blank');
    await host.stop();
    socket = undefined;
    buffered.length = 0;
    host = startTerminal(['--continue']);
    await page.goto('http://background-tasks-terminal.test/');
    await waitText('Describe your task');
    await page.evaluate(() => { visual.terminal.resize(128, 42); visual.terminal.focus(); });
    await submit('/tasks');
    await waitText(`${completion.label} · completed · ${ids[0]}`);
    await waitText(`${stopping.label} · stopped · ${ids[1]}`);
    await waitText(`${waiting.label} · stopped · ${ids[2]}`);
    await submit(`/tasks status ${ids[0]}`);
    await waitText('PRIVATE_FIXTURE_WORKER_OUTPUT');
    await waitText('<b>Literal fixture text</b>');
    assert.equal(modelRequests, requests);
    await screenshot(page, 'ink-task-result-resumed.png');
    report.checks.push('Real Ink lists the same task IDs and opens the selected result after starting a fresh process with --continue');
    const followup = job('Ink', 'follow-up', 'Continue Ink fixture', completion);
    await submit(`/tasks continue ${ids[0]} ${followup.workerPrompt}`);
    await waitText(`Continued ${completion.label} · `);
    const next = await page.evaluate(label => {
      const line = visual.text().split('\n').find(row => row.includes(`Continued ${label} · `));
      return line?.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/u)?.[0];
    }, completion.label);
    assert.ok(next);
    assert.notEqual(next, ids[0]);
    await waitText(completionReply);
    await waitText('Describe your task');
    await submit(`/tasks status ${next}`);
    await waitText(followupOutput);
    await screenshot(page, 'ink-task-followup.png');
    report.checks.push('Real Ink uses /tasks continue after reopening and reads the result by its new task ID');
  } catch (error) {
    await screenshot(page, 'ink-failure.png').catch(() => {});
    const cells = await page.evaluate(() => window.visual?.text()).catch(() => undefined);
    if (cells) await writeFile(join(output, 'ink-failure.txt'), cells);
    throw error;
  } finally {
    completion.released.resolve();
    stopping.released.resolve();
    waiting.released.resolve();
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
