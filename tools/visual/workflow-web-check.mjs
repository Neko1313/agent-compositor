import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { closeWorkflows, openWorkflows, verifyClosedChatLayout } from './web-chat-layout.mjs';

const repository = resolve(import.meta.dirname, '../..');
const output = resolve(process.env.VISUAL_OUTPUT ?? 'dist/visual-workflow-web');
const root = await mkdtemp(join(tmpdir(), 'compositor-workflow-web-proof-'));
const runtime = Object.fromEntries(['PATH', 'LANG', 'LC_ALL', 'TMPDIR'].flatMap(key =>
  process.env[key] === undefined ? [] : [[key, process.env[key]]]));
const inkSavedTemplate = 'ink-approved-review';
const report = { ok: false, checks: [], screenshots: [], errors: [] };
await mkdir(output, { recursive: true });

async function until(check, description) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(40);
  }
  throw Error(`Timed out waiting for ${description}.`);
}

function launch(command, args, env, line) {
  const child = spawn(command, args, { cwd: repository, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const stream = createInterface({ input: child.stdout });
  stream.on('line', line);
  let error = '';
  child.stderr.on('data', chunk => { error += chunk; });
  child.on('error', fault => { error += String(fault); });
  const done = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  return {
    child, done,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      return done;
    },
    failure: () => error.slice(-4000),
  };
}

async function webServer() {
  let url;
  const server = launch('bun', ['examples/web-host.ts'], {
    ...runtime, COMPOSITOR_WEB_PORT: '0', COMPOSITOR_WEB_STATE: root,
  }, line => { url ??= /^Open (http:\/\/127\.0\.0\.1:\d+)\/$/.exec(line)?.[1]; });
  try {
    const base = await Promise.race([
      until(() => url, 'the loopback web server'),
      server.done.then(() => { throw Error(`Web host exited. ${server.failure()}`); }),
    ]);
    return { ...server, base };
  } catch (error) {
    await server.stop();
    throw error;
  }
}

async function json(base, path) {
  const response = await fetch(base + path);
  assert.equal(response.status, 200, `GET ${path}`);
  return response.json();
}

async function capture(page, name, fullPage = true) {
  await page.screenshot({ path: join(output, name), fullPage });
  report.screenshots.push(name);
}

function watchesWorkflow(request, id) {
  return request.method() === 'POST' && new URL(request.url()).pathname === '/ag-ui/workflows' &&
    request.postDataJSON().forwardedProps?.compositor?.workflowId === id;
}

async function verifyInk(browser, titles, status, { checkNamedLaunch = false, revision, workerOptions, workerTelemetry, workerWorktree, workerTypes, workerAttempts, nestedWorkflow } = {}) {
  const project = join(root, 'project');
  await writeFile(join(project, 'agent-compositor.json'), JSON.stringify({
    enabledPlugins: ['workflows'], agent: { skills: false, projectContext: false, fileReferences: false },
  }));
  if (checkNamedLaunch) {
    await writeFile(join(project, '.agent-compositor', 'workflow-templates', 'ink-review.js'),
      'return { from: "Ink", value: args.number };');
    await writeFile(join(project, '.agent-compositor', 'workflow-templates', 'ink-parent-review.js'),
      'return await workflow("ink-child-review", args);');
    await writeFile(join(project, '.agent-compositor', 'workflow-templates', 'ink-child-review.js'),
      'return { label: args.item };');
    await writeFile(join(project, '.agent-compositor', 'workflow-templates', 'ink-live-progress.js'), [
      'const schema = {type:"object", properties:{report:{type:"string"}}, required:["report"], additionalProperties:false};',
      'phase("Plan"); log("Preparing live review");',
      'phase("Inspect"); const scope = await agent("INK_PROGRESS_SCOPE_FIXTURE", {label:"Collect review scope", schema});',
      'phase("Summarize"); log("Review scope received");',
      'const note = await agent("INK_PROGRESS_NOTE_FIXTURE", {label:"Publish review note", schema});',
      'log("Live review complete"); return {scope: scope.report, note: note.report};',
    ].join('\n'));
    await writeFile(join(project, '.agent-compositor', 'workflow-templates', 'ink-worker-actions.js'), [
      'const schema = {type:"object", properties:{report:{type:"string"}}, required:["report"], additionalProperties:false};',
      'const [scope, note] = await parallel([',
      '  ({agent}) => agent("INK_ACTION_SCOPE_FIXTURE", {label:"Retry candidate", schema}),',
      '  ({agent}) => agent("INK_ACTION_NOTE_FIXTURE", {label:"Skip candidate", schema}),',
      ']);',
      'return {scope, note};',
    ].join('\n'));
  }
  const terminalPage = await browser.newPage({ viewport: { width: 1600, height: 1100 } });
  const terminalFiles = new Map([
    ['/', 'tools/visual/terminal.html'], ['/xterm.js', 'node_modules/@xterm/xterm/lib/xterm.js'],
    ['/unicode11.js', 'node_modules/@xterm/addon-unicode11/lib/addon-unicode11.js'],
    ['/graphics.js', 'tools/visual/graphics.js'], ['/performance.js', 'tools/visual/performance.js'],
    ['/xterm.css', 'node_modules/@xterm/xterm/css/xterm.css'],
  ]);
  await terminalPage.route('http://workflow-terminal.test/**', async route => {
    const file = terminalFiles.get(new URL(route.request().url()).pathname);
    if (file) await route.fulfill({ path: join(repository, file) });
    else await route.abort();
  });
  let socket;
  const waiting = [];
  await terminalPage.routeWebSocket('ws://workflow-terminal.test/ws', connection => {
    socket = connection;
    connection.onMessage(message => app.child.stdin.write(`${message}\n`));
    for (const frame of waiting.splice(0)) connection.send(frame);
  });
  const progressGates = [
    { prompt: 'INK_PROGRESS_SCOPE_FIXTURE', report: 'Scope: Tests', ...Promise.withResolvers() },
    { prompt: 'INK_PROGRESS_NOTE_FIXTURE', report: 'Note saved', ...Promise.withResolvers() },
  ];
  const actionGates = [
    { prompt: 'INK_ACTION_SCOPE_FIXTURE', report: 'Scope: retried', requests: 0, ...Promise.withResolvers() },
    { prompt: 'INK_ACTION_NOTE_FIXTURE', report: 'Unexpected result', requests: 0, ...Promise.withResolvers() },
  ];
  const workerGates = [...progressGates, ...actionGates];
  const completionFixture = checkNamedLaunch ? createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    try {
      const raw = [];
      for await (const chunk of request) raw.push(chunk);
      const { messages } = JSON.parse(Buffer.concat(raw).toString('utf8'));
      const gate = workerGates.find(({ prompt }) => messages.some(message =>
        message.role === 'user' && typeof message.content === 'string' && message.content.includes(prompt)));
      if (gate) {
        if (gate.requests !== undefined) gate.requests++;
        await gate.promise;
      }
      if (response.destroyed) return;
      const delta = gate ? { tool_calls: [{ index: 0, id: 'workflow-fixture-result', type: 'function', function: {
        name: 'StructuredOutput', arguments: JSON.stringify({ report: gate.report }),
      } }] } : { content: 'Fixture acknowledged workflow completion.' };
      const event = { choices: [{ delta, finish_reason: gate ? 'tool_calls' : 'stop' }] };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
    } catch {
      if (!response.destroyed) response.writeHead(500).end();
    }
  }) : undefined;
  if (completionFixture) {
    completionFixture.listen(0, '127.0.0.1');
    await once(completionFixture, 'listening');
  }
  const port = completionFixture?.address()?.port ?? 1;
  let terminal = '';
  const app = launch(process.env.PYTHON ?? 'python3', [
    '-u', 'tools/visual/pty_bridge.py', 'bun', 'packages/app/src/bin.ts', '--cwd', project,
    '--plugins', join(repository, 'plugins/workflows'),
  ], {
    ...runtime, HOME: join(root, 'home'), AGENT_HOME: join(root, 'home'), XDG_CONFIG_HOME: join(root, 'xdg'),
    AGENT_GRAPHICS: 'off', AGENT_BASE_URL: `http://127.0.0.1:${port}/v1`, AGENT_MODEL: 'workflow-fixture',
    AGENT_API_KEY: 'isolated-fixture',
  }, line => {
    const frame = JSON.parse(line);
    if (frame.type === 'data') terminal += frame.data;
    if (socket) socket.send(line);
    else waiting.push(line);
  });
  try {
    const waitText = async text => {
      try { await terminalPage.waitForFunction(text => window.visual?.text().includes(text), text, { timeout: 15_000 }); }
      catch (cause) { throw Error(`Ink did not show ${JSON.stringify(text)}`, { cause }); }
    };
    const clickText = async (text, after) => {
      if (after) await waitText(after);
      await waitText(text);
      const point = await terminalPage.evaluate(({ text, after }) => {
        const lines = visual.text().split('\n');
        const anchor = after ? lines.findIndex(line => line.includes(after)) : -1;
        const row = lines.findIndex((line, index) => index > anchor && line.includes(text));
        const column = lines[row].indexOf(text) + 1;
        const rect = document.querySelector('.xterm-screen').getBoundingClientRect();
        return { x: rect.x + (column + 0.5) * rect.width / visual.terminal.cols,
          y: rect.y + (row + 0.5) * rect.height / visual.terminal.rows };
      }, { text, after });
      await terminalPage.mouse.click(point.x, point.y);
    };
    await terminalPage.goto('http://workflow-terminal.test/');
    await waitText('Describe your task');
    await terminalPage.evaluate(() => { visual.terminal.resize(140, 44); visual.terminal.focus(); });
    await terminalPage.waitForFunction(() => {
      const { terminal, text } = window.visual;
      return text().split('\n').some(line => line.length === terminal.cols && line.startsWith('┌') && line.endsWith('┐'));
    });
    if (!await terminalPage.evaluate(() => visual.text().includes('Dynamic workflows'))) {
      await clickText('Describe your task');
      await terminalPage.keyboard.type('/workflows');
      await waitText('› /workflows');
      await terminalPage.keyboard.press('Enter');
    }
    await waitText('Dynamic workflows');
    for (const title of titles) await waitText(title);
    await clickText('Workflows');
    if (!await terminalPage.evaluate(() => visual.text().includes('FULLSCREEN'))) await terminalPage.keyboard.press('Alt+f');
    await waitText('FULLSCREEN');
    await clickText('+ Background JavaScript review');
    await clickText('[ Inspect workers and result ]');
    await waitText(`Background JavaScript review · JavaScript · ${status}`);
    await waitText('Collect baseline');
    await waitText('Review changes');
    if (status === 'paused') await waitText('[ Resume workflow ]');
    else {
      await clickText('[ Show result');
      await waitText('JavaScript result');
      await waitText('Changes reviewed.');
    }
    await capture(terminalPage, `ink-background-${status}.png`);
    let openedRun = 'Background JavaScript review';
    const returnToRuns = async () => {
      await clickText('[ All runs ]');
      await clickText(`- ${openedRun} `);
      await waitText(`+ ${openedRun} `);
    };
    if (revision) {
      await returnToRuns();
      await clickText('+ javascript-revision ');
      await clickText('[ Inspect workers and result ]', `ID: ${revision.id}`);
      openedRun = 'javascript-revision';
      await waitText('javascript-revision · JavaScript · completed');
      await waitText(`Source run ${revision.resumedFromRunId}`);
      await waitText('1 worker call executed · 2 replayed · 2 from source run');
      await clickText('[ Show result');
      await waitText('Revised summary ready.');
      await capture(terminalPage, 'ink-revised-javascript.png');
    }
    if (workerOptions) {
      await returnToRuns();
      await clickText('+ javascript-worker-options');
      await clickText('[ Inspect workers and result ]', `ID: ${workerOptions.id}`);
      openedRun = 'javascript-worker-options';
      await waitText('javascript-worker-options · JavaScript · completed');
      await clickText('+ Inspect source');
      await waitText('Worker: Inspect source');
      await waitText('Profile: review · Reasoning effort: low');
      await waitText('"recorder":false');
      await clickText('+ Check result');
      await waitText('Worker: Check result');
      await waitText('Profile: verify · Reasoning effort: high');
      await waitText('"recorder":true');
      await capture(terminalPage, 'ink-worker-options.png');
      report.checks.push('Normal Ink reads both worker profiles and reasoning efforts with their provider observations from the shared journal');
    }
    if (workerTelemetry) {
      await returnToRuns();
      await clickText('+ javascript-worker-telemetry');
      await clickText('[ Inspect workers and result ]', `ID: ${workerTelemetry.id}`);
      openedRun = 'javascript-worker-telemetry';
      await waitText('javascript-worker-telemetry · JavaScript · completed');
      await clickText('+ Observe worker activity');
      await waitText('Worker: Observe worker activity');
      await waitText('Tokens used: 32 · Tool calls: 1');
      await waitText('Last tool: record_demo_note · succeeded');
      await waitText('Worker activity recorded.');
      assert.ok(!await terminalPage.evaluate(() => visual.text().includes('Current tool:')));
      await capture(terminalPage, 'ink-worker-telemetry.png');
      report.checks.push('Normal Ink reopens the completed worker with its persisted usage, call total and last tool result');
    }
    if (workerWorktree) {
      await returnToRuns();
      await clickText('+ javascript-worker-worktree ');
      await clickText('[ Inspect workers and result ]', `ID: ${workerWorktree.id}`);
      openedRun = 'javascript-worker-worktree';
      await waitText('javascript-worker-worktree · JavaScript · completed');
      await clickText('+ Read committed baseline');
      await waitText('Worker: Read committed baseline');
      await waitText('Isolation: Git worktree');
      await waitText('Worktree: removed');
      await clickText('+ Save review evidence');
      await waitText('Worker: Save review evidence');
      await waitText('Worktree: retained');
      await waitText(`Branch: ${workerWorktree.retained.branch}`);
      await terminalPage.waitForFunction(path => visual.text().split('\n').map(line => line.replaceAll('│', '').trim()).join('').includes(path), workerWorktree.retained.cwd);
      await capture(terminalPage, 'ink-worker-worktree.png');
      report.checks.push('Normal Ink reads the removed and retained worker worktree outcomes, including the retained branch and path');
    }
    if (workerTypes) {
      await returnToRuns();
      await clickText('+ javascript-worker-types ');
      await clickText('[ Inspect workers and result ]', `ID: ${workerTypes.id}`);
      openedRun = 'javascript-worker-types';
      await waitText('javascript-worker-types · JavaScript · completed');
      for (const { title, agentType, profile, reasoningEffort } of workerTypes.stages) {
        await clickText(`+ ${title}`);
        await waitText(`Worker: ${title}`);
        await waitText(`Agent type: ${agentType} · Profile: ${profile} · Reasoning effort: ${reasoningEffort}`);
        await waitText(`"role":"${agentType}"`);
      }
      await capture(terminalPage, 'ink-worker-types.png');
      report.checks.push('Normal Ink opens both saved worker types and their effective model settings from the shared journal');
    }
    if (workerAttempts) {
      await returnToRuns();
      await clickText('+ javascript-worker-actions ');
      await clickText('[ Inspect workers and result ]', `ID: ${workerAttempts.id}`);
      openedRun = 'javascript-worker-actions';
      await clickText('+ Collect scope');
      await waitText('Worker: Collect scope');
      await clickText('[ Show attempt history ]');
      await waitText('[ Attempt 2 · completed ]');
      await waitText('Question · settled');
      await waitText('StructuredOutput · completed');
      await clickText('[ Attempt 1 · retried ]');
      await waitText('Question · waiting');
      await terminalPage.waitForFunction(() => !visual.text().includes('StructuredOutput · completed'));
      await capture(terminalPage, 'ink-worker-attempt-history.png');
      await clickText('[ Hide attempt history ]');
      await terminalPage.waitForFunction(() => !visual.text().includes('[ Attempt 1 · retried ]'));
      report.checks.push('Restarted real Ink opens, selects and closes both attempts from the browser-run worker journal');
    }
    if (nestedWorkflow) {
      await returnToRuns();
      await clickText('+ javascript-parent-review ');
      await clickText('[ Inspect workers and result ]', `ID: ${nestedWorkflow.id}`);
      openedRun = 'javascript-parent-review';
      await waitText('javascript-parent-review · JavaScript · completed');
      await waitText('Workflow: javascript-child-review');
      await waitText('Workflow: javascript-child-review #2');
      await waitText('+ Review tests');
      await clickText('+ Review docs');
      await waitText('Worker: Review docs');
      await waitText('Reviewed docs.');
      await clickText('[ Show result ]');
      await waitText('Reviewed tests.');
      await capture(terminalPage, 'ink-nested-javascript.png');
      report.checks.push('Normal Ink opens both child-workflow phases and their saved worker results from the project journal');

      const templates = join(project, '.agent-compositor', 'workflow-templates');
      const originalTemplate = join(templates, 'javascript-parent-review.js');
      await writeFile(originalTemplate, 'return { changed: true };');
      try {
        await clickText('[ Save as template ]');
        await waitText('Save workflow template');
        await waitText('Save the approved JavaScript source.');
        await terminalPage.keyboard.press('Control+u');
        await terminalPage.keyboard.type(inkSavedTemplate);
        await terminalPage.keyboard.press('Tab');
        await terminalPage.keyboard.press('ArrowRight');
        await waitText('This project');
        await capture(terminalPage, 'ink-save-javascript-template.png');
        await terminalPage.keyboard.press('Tab');
        await terminalPage.keyboard.press('Enter');
        const saved = await until(() => readFile(join(templates, `${inkSavedTemplate}.js`), 'utf8').catch(() => undefined),
          'the JavaScript template produced by Ink');
        assert.equal(saved, nestedWorkflow.source);
        await terminalPage.waitForFunction(() => !visual.text().includes('Save workflow template'));
      } finally {
        await writeFile(originalTemplate, nestedWorkflow.source);
      }
      report.checks.push('Ink saves the completed run’s original approved JavaScript source after the named file has changed');
    }
    if (checkNamedLaunch) {
      const launchNamed = async (name, args = '', approvalScreenshot) => {
        await terminalPage.keyboard.press('Alt+f');
        await terminalPage.waitForFunction(() => !window.visual.text().includes('FULLSCREEN'));
        await clickText('Describe your task');
        const command = `/workflows run-js project ${name}${args}`;
        await terminalPage.keyboard.type(command);
        await waitText(command);
        await terminalPage.keyboard.press('Enter');
        await waitText('Tool: workflow_run');
        await waitText('Y allow once');
        if (approvalScreenshot) await capture(terminalPage, approvalScreenshot);
        await terminalPage.keyboard.press('y');
        await waitText(`Started ${name}`);
        await clickText('Workflows');
        if (!await terminalPage.evaluate(() => visual.text().includes('FULLSCREEN'))) await terminalPage.keyboard.press('Alt+f');
        await waitText('FULLSCREEN');
        await returnToRuns();
        await clickText(`+ ${name}`);
        await clickText('[ Inspect workers and result ]', `JavaScript workflow: ${name}`);
        openedRun = name;
      };
      await launchNamed('ink-review', ' {"number":17}', 'ink-named-approval.png');
      await waitText('ink-review · JavaScript · completed');
      await clickText('[ Show result');
      await waitText('{"from":"Ink","value":17}');
      await capture(terminalPage, 'ink-named-result.png');

      await launchNamed('ink-live-progress');
      await waitText('ink-live-progress · JavaScript · running');
      await clickText('[ Show run log ]');
      await waitText('Preparing live review');
      await clickText('+ Collect review scope');
      await waitText('Worker: Collect review scope');
      await waitText('Phase: Inspect');
      await waitText('No worker calls.');
      progressGates[0].resolve();
      await waitText('Review scope received');
      await waitText('+ Publish review note');
      const cells = (await terminalPage.evaluate(() => visual.text())).split('\n')
        .map(line => line.replaceAll('│', '').trim());
      const positions = ['Plan', 'No worker calls.', 'Inspect', '- Collect review scope', 'Summarize', '+ Publish review note']
        .map(caption => cells.findIndex(line => line === caption || line.startsWith(`${caption} ·`)));
      assert.ok(positions.every((position, index) => position >= 0 && (index === 0 || position > positions[index - 1])));
      await capture(terminalPage, 'ink-live-progress.png');
      await clickText('[ Hide run log ]');
      await terminalPage.waitForFunction(() => !visual.text().includes('Review scope received'));
      await clickText('+ Publish review note');
      await waitText('Worker: Publish review note');
      await waitText('Phase: Summarize');
      progressGates[1].resolve();
      await waitText('ink-live-progress · JavaScript · completed');
      await clickText('[ Show run log ]');
      await waitText('Live review complete');
      await clickText('[ Show result ]');
      await waitText('{"scope":"Scope: Tests","note":"Note saved"}');
      report.checks.push('Owning Ink run shows empty and occupied phases in order, live logs while workers are gated, and working log and worker drill-down');

      await launchNamed('ink-worker-actions');
      await waitText('ink-worker-actions · JavaScript · running');
      await until(() => actionGates.every(gate => gate.requests === 1), 'both Ink worker requests');
      await clickText('+ Retry candidate');
      await waitText('Worker: Retry candidate');
      await clickText('[ Retry worker ]');
      await waitText('Retry starts a new attempt and may repeat actions already taken.');
      await capture(terminalPage, 'ink-worker-retry.png');
      await clickText('[ Cancel ]');
      await waitText('[ Retry worker ]');
      assert.equal(actionGates[0].requests, 1);
      await clickText('[ Retry worker ]');
      await clickText('[ Confirm retry ]');
      await until(() => actionGates[0].requests === 2, 'the replacement Ink worker request');
      await waitText('Attempts: 2 ·');
      await clickText('[ Show attempt history ]');
      await waitText('[ Attempt 2 · running ]');
      await clickText('[ Attempt 1 · retried ]');
      await waitText('Model step 1');
      await clickText('[ Hide attempt history ]');
      await waitText('[ Show attempt history ]');
      await clickText('+ Skip candidate');
      await waitText('Worker: Skip candidate');
      await clickText('[ Skip worker ]');
      await terminalPage.waitForFunction(() => visual.text().split('\n').some(line => line.includes('Skip candidate') && line.includes('skipped')));
      assert.equal(actionGates[1].requests, 1);
      actionGates[0].resolve();
      await waitText('ink-worker-actions · JavaScript · completed');
      await clickText('[ Show result ]');
      await waitText('{"scope":{"report":"Scope: retried"},"note":null}');
      report.checks.push('Owning Ink run confirms Retry, starts a second worker attempt, and completes after skipping its parallel worker');

      await returnToRuns();
      await clickText('[ Run saved template ]');
      await waitText('Run a saved workflow');
      await terminalPage.keyboard.type('ink-parent-review');
      await terminalPage.keyboard.press('Tab');
      await terminalPage.keyboard.press('ArrowRight');
      await waitText('This project');
      await terminalPage.keyboard.press('Tab');
      await terminalPage.keyboard.press('ArrowRight');
      await waitText('‹ JavaScript ›');
      await terminalPage.keyboard.press('Tab');
      await terminalPage.keyboard.type('{"item":"reviewed"}');
      await terminalPage.keyboard.press('Tab');
      await terminalPage.keyboard.type('[{"name":"ink-child-review","scope":"project"}]');
      await terminalPage.keyboard.press('Tab');
      await terminalPage.keyboard.press('Enter');
      await waitText('Tool: workflow_run');
      await waitText('Dependencies: 1');
      await terminalPage.waitForFunction(() => visual.text().split('\n')
        .map(line => line.replace(/^│ | *│$/g, '')).join('').includes('return { label: args.item };'));
      await capture(terminalPage, 'ink-nested-approval.png');
      await terminalPage.keyboard.press('y');
      await clickText('+ ink-parent-review ');
      await clickText('[ Inspect workers and result ]', 'JavaScript workflow: ink-parent-review');
      await waitText('ink-parent-review · JavaScript · completed');
      await waitText('Workflow: ink-child-review');
      await clickText('[ Show result ]');
      await waitText('{"label":"reviewed"}');
      report.checks.push('The real Ink saved-template form launches a scoped child workflow through exact source review and shows its result');
    }
  } catch (error) {
    const visible = await terminalPage.evaluate(() => window.visual?.text()).catch(() => undefined);
    if (visible) await writeFile(join(output, `ink-background-${status}-failure.txt`), visible);
    throw Error(`${error.message} ${app.failure()}`, { cause: error });
  } finally {
    for (const gate of workerGates) gate.resolve();
    await app.stop();
    if (completionFixture) await new Promise(resolve => completionFixture.close(resolve));
    await terminalPage.close();
    await writeFile(join(output, status === 'completed' ? 'ink-terminal.ansi' : 'ink-background-paused.ansi'), terminal);
  }
}

let browser;
let web;
let browserPage;
try {
  web = await webServer();
  browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {});
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  browserPage = page;
  page.setDefaultTimeout(20_000);
  page.on('pageerror', error => report.errors.push(error.message));
  const chatTransports = [];
  const interactionPosts = [];
  const restReads = [];
  const authenticatedDemoRequests = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (request.headers().authorization) authenticatedDemoRequests.push(path);
    if (request.method() === 'GET' && /^\/workflows(?:\/[a-f0-9-]{36}(?:\/interactions)?)?$/.test(path)) restReads.push(path);
  });
  page.on('response', response => {
    const path = new URL(response.url()).pathname;
    const request = response.request();
    if (request.method() === 'POST') {
      if (path === '/ag-ui') chatTransports.push({ type: response.headers()['content-type'], input: request.postDataJSON() });
      if (path === '/turn') interactionPosts.push(response.status());
    }
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const waitStatus = status => page.waitForFunction(expected =>
    document.querySelector('#workflow-run-status').textContent.startsWith(expected + ' ·'), status);
  const selectRun = async id => {
    await openWorkflows(page);
    await button('Refresh').click();
    await page.locator('#workflow-run').selectOption(id);
  };
  await page.goto(web.base);
  await verifyClosedChatLayout(page);
  await capture(page, '00-chat-desktop.png');
  await button('Try a workflow').click();
  await button('Send').click();
  await openWorkflows(page);
  await page.getByRole('option', { name: 'release-review · project' }).waitFor({ state: 'attached' });
  await waitStatus('running');
  await page.getByRole('heading', { name: 'Inspect', exact: true }).waitFor();
  await page.getByRole('heading', { name: 'Verify', exact: true }).waitFor();
  await button('Pause scheduling').click();
  await waitStatus('paused');
  const first = await page.locator('#workflow-run').inputValue();
  const path = `/workflows/${first}`;
  const paused = await until(async () => {
    const { run } = await json(web.base, path);
    return run.completed === 2 && run;
  }, 'parallel Inspect stages to settle while paused');
  assert.equal(paused.stages.find(stage => stage.phase === 'Verify').status, 'pending');
  await page.getByRole('button', { name: /Review source changes/ }).click();
  await page.locator('#workflow-stage-detail').getByText('The source changes are ready for a final review.').waitFor();
  await capture(page, '01-inspect-paused.png');
  await button('Resume run').click();
  await waitStatus('completed');
  report.checks.push('Browser prompt compiles JSON workflow inputs; phases, pause, worker results and resume follow the engine');

  await page.getByText('Save as template', { exact: true }).click();
  await page.locator('#workflow-template-name').fill('browser-review');
  await button('Save template').click();
  await page.getByText('Saved template browser-review.').waitFor();
  await page.locator('#workflow-template').selectOption({ label: 'browser-review · project' });
  await page.locator('#workflow-template-input').fill('Verify recovery');
  await button('Start template').click();
  await waitStatus('running');
  const second = await page.waitForFunction(id => {
    const current = document.querySelector('#workflow-run').value;
    return current && current !== id ? current : undefined;
  }, first).then(value => value.jsonValue());
  await until(async () => {
    const { run } = await json(web.base, `/workflows/${second}`);
    return run.stages.some(stage => stage.phase === 'Verify' && stage.status === 'running');
  }, 'the last stage to start');
  await button('Stop run').click();
  await waitStatus('stopped');
  await page.getByRole('button', { name: /Summarize release readiness/ }).click();
  await button('Retry stage').click();
  await waitStatus('running');
  const retried = await until(async () => {
    const { run } = await json(web.base, `/workflows/${second}`);
    return run.stages.some(stage => stage.phase === 'Verify' && stage.attempts >= 2) && run;
  }, 'a retried stage attempt');
  assert.equal(retried.id, second);
  await waitStatus('completed');
  report.checks.push('Save as template, launch from saved plan, stop and retry use the same stored runs');

  await closeWorkflows(page);
  await button('Try an approval').click();
  await button('Send').click();
  await button('Approve once').click();
  await page.getByText(/Saved note 1 in memory/).waitFor();
  await button('Try a questionnaire').click();
  await button('Send').click();
  await page.getByRole('radio', { name: 'Workflows' }).check();
  await page.getByRole('checkbox', { name: 'Setup' }).check();
  await button('Send answers').click();
  await page.getByText('Your choices: Workflows, Setup.').waitFor();
  await button('Try an approval').click();
  await button('Send').click();
  await button('Approve once').waitFor();
  await button('Stop').click();
  await page.getByText('Reply stopped.', { exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector('#send').disabled);
  assert.deepEqual(chatTransports.map(entry => entry.type), Array(7).fill('text/event-stream; charset=utf-8'));
  assert.deepEqual(interactionPosts, []);
  const input = chatTransports.map(entry => entry.input);
  assert.deepEqual([2, 4, 6].map(index => input[index].parentRunId), [1, 3, 5].map(index => input[index].runId));
  assert.deepEqual([2, 4, 6].map(index => input[index].resume[0].status), ['resolved', 'resolved', 'cancelled']);
  assert.equal(input[6].forwardedProps.compositor.cancelRun, true);
  const forged = await fetch(web.base + path + '/stop', { method: 'POST', headers: { origin: 'http://invalid.example' } });
  assert.equal(forged.status, 403);
  report.checks.push('AG-UI SSE interrupts and resumes approvals and questions, and cancels a suspended turn beside Workflows');
  report.checks.push('Cross-origin workflow control is rejected');

  const javascriptWorkflow = async expected => {
    await closeWorkflows(page);
    await button('Try a JavaScript workflow').click();
    await button('Send').click();
    await page.getByText(/Run this JavaScript with permission-gated agents/).waitFor();
    await button('Approve once').click();
    await page.getByText(expected, { exact: true }).waitFor();
  };
  await javascriptWorkflow('JavaScript workflow finished. Worker calls: 2. Replayed results: 0.');
  report.checks.push('The AG-UI browser runs a reviewed JavaScript workflow and receives two validated JSON worker results');

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  mobile.on('pageerror', error => report.errors.push(error.message));
  await mobile.goto(web.base);
  await verifyClosedChatLayout(mobile);
  await capture(mobile, '00-chat-mobile.png');
  await openWorkflows(mobile);
  await mobile.getByRole('heading', { name: 'Stages', exact: true }).waitFor();
  await mobile.getByRole('button', { name: /Summarize release readiness/ }).click();
  assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile layout overflows');
  await capture(mobile, '02-workflows-mobile.png');
  await closeWorkflows(mobile);
  await mobile.waitForFunction(() => document.activeElement?.id === 'workflow-toggle');
  await mobile.close();
  report.checks.push('Demo opens with a viewport-sized chat at desktop and mobile widths. Workflows opens and returns focus to its toggle');

  const backgroundTitle = 'Background JavaScript review';
  const beforeApproval = new Set((await json(web.base, '/workflows')).runs.map(run => run.id));
  await button('Try background JavaScript').click();
  await button('Send').click();
  await page.getByText(/Start this background JavaScript with permission-gated agents/).waitFor();
  assert.deepEqual(new Set((await json(web.base, '/workflows')).runs.map(run => run.id)), beforeApproval);
  await button('Approve once').click();
  const { id: backgroundId } = await until(async () => {
    const { runs } = await json(web.base, '/workflows');
    return runs.find(run => run.kind === 'javascript' && run.title === backgroundTitle && !beforeApproval.has(run.id));
  }, 'the approved background run');
  await page.getByText(`Started background JavaScript workflow ${backgroundId}. Track its progress in Workflows.`, { exact: true }).waitFor();
  await selectRun(backgroundId);
  await page.getByRole('heading', { name: 'Workers', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Review changes running', exact: true }).waitFor();
  await button('Pause run').click();
  await waitStatus('paused');
  await page.getByRole('button', { name: /Review changes/ }).click();
  assert.equal(await button('Retry stage').count(), 0);
  const scriptSave = page.locator('#workflow-save');
  await scriptSave.waitFor();
  const backgroundPath = `/workflows/${backgroundId}`;
  const { run: pausedJavaScript } = await json(web.base, backgroundPath);
  assert.equal(pausedJavaScript.kind, 'javascript');
  assert.equal(pausedJavaScript.status, 'paused');
  assert.equal(pausedJavaScript.canSaveTemplate, true);
  assert.ok(pausedJavaScript.stages.some(worker => worker.title === 'Collect baseline' && worker.status === 'completed'));
  assert.ok(pausedJavaScript.stages.some(worker => worker.title === 'Review changes' && worker.status !== 'running'));
  assert.ok(pausedJavaScript.stages.every(worker => !('prompt' in worker)));
  assert.ok(!('code' in pausedJavaScript) && !('code' in pausedJavaScript.javascript));
  report.checks.push('AG-UI approval starts a durable JavaScript run, then the browser pauses its active worker without exposing source or prompts in workflow status');

  await scriptSave.getByText('Save as template', { exact: true }).click();
  await page.getByText('Save the approved JavaScript source. Choose arguments and dependencies when starting a new run.', { exact: true }).waitFor();
  const templateNameInput = page.locator('#workflow-template-name');
  await templateNameInput.fill('unfinished-save');
  await selectRun(first);
  assert.equal(await scriptSave.evaluate(details => details.open), false);
  assert.equal(await templateNameInput.inputValue(), '');
  report.checks.push('Switching runs closes the JavaScript save form and clears its unfinished name');

  await page.goto('about:blank');
  await web.stop();
  web = undefined;
  await verifyInk(browser, ['Demo workflow', backgroundTitle], 'paused');
  report.checks.push('Normal Ink shows the browser-created paused JavaScript run and its workers from the same project journal');

  web = await webServer();
  await page.goto(web.base);
  const { runs } = await json(web.base, '/workflows');
  assert.equal(runs.find(run => run.id === first)?.status, 'completed');
  assert.equal(runs.find(run => run.id === second)?.status, 'completed');
  assert.equal(runs.find(run => run.id === backgroundId)?.status, 'paused');
  const { templates } = await json(web.base, '/workflows/templates');
  assert.ok(templates.some(template => template.name === 'browser-review' && template.scope === 'project'));
  report.checks.push('Restarted web host restores the DAG and JavaScript run IDs and the saved template');
  const leasePage = await browser.newPage();
  leasePage.on('pageerror', error => report.errors.push(error.message));
  await leasePage.goto(web.base);
  await openWorkflows(leasePage);
  const leaseRun = leasePage.locator('#workflow-run');
  await leaseRun.locator(`option[value="${backgroundId}"]`).waitFor({ state: 'attached' });
  const leaseRunId = (await leaseRun.inputValue()) === backgroundId ? first : backgroundId;
  const firstSegment = leasePage.waitForResponse(response => watchesWorkflow(response.request(), leaseRunId));
  await leaseRun.selectOption(leaseRunId);
  const segment = await firstSegment;
  const leaseStarted = Date.now();
  const segmentInput = segment.request().postDataJSON();
  const nextSegment = leasePage.waitForRequest(request => watchesWorkflow(request, leaseRunId) &&
    request.postDataJSON().runId !== segmentInput.runId, { timeout: 40_000 }).then(request => {
    assert.ok(Date.now() - leaseStarted >= 25_000, 'The selected stream completes its lease before renewal');
    return request;
  });
  const wireRunId = randomUUID();
  const transcript = fetch(`${web.base}/ag-ui/workflows`, {
    method: 'POST', headers: { origin: web.base, 'content-type': 'application/json', accept: 'text/event-stream' },
    signal: AbortSignal.timeout(40_000), body: JSON.stringify({ ...segmentInput, runId: wireRunId }),
  }).then(response => {
    assert.equal(response.status, 200);
    return response.text();
  });
  const leaseCycle = Promise.all([transcript, nextSegment]).then(([wire, next]) => {
    assert.match(segment.headers()['content-type'], /^text\/event-stream\b/);
    assert.equal(segment.request().headers().accept, 'text/event-stream');
    const events = wire.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    assert.equal(events[0]?.type, 'RUN_STARTED');
    assert.equal(events[0]?.runId, wireRunId);
    assert.ok(events.some(event => event.type === 'STATE_SNAPSHOT' && event.snapshot.run?.id === leaseRunId));
    assert.equal(events.at(-1)?.type, 'RUN_FINISHED');
    assert.equal(events.at(-1)?.outcome?.type, 'success');
    assert.equal(next.postDataJSON().threadId, segmentInput.threadId);
    assert.deepEqual(next.postDataJSON().state, {});
    assert.deepEqual(next.postDataJSON().messages, []);
  }).then(() => ({ ok: true }), fault => ({ ok: false, fault }));
  await selectRun(backgroundId);
  await waitStatus('paused');
  await button('Resume run').click();
  await waitStatus('completed');
  await page.getByRole('heading', { name: 'JavaScript result', exact: true }).waitFor();
  const backgroundOutput = { reports: [{ report: 'Baseline collected.' }, { report: 'Changes reviewed.' }] };
  assert.deepEqual(JSON.parse(await page.locator('#workflow-output-json').textContent()), backgroundOutput);
  const { run: completedJavaScript } = await json(web.base, backgroundPath);
  assert.equal(completedJavaScript.javascript.ran, 1);
  assert.equal(completedJavaScript.javascript.replayed, 1);
  assert.equal(completedJavaScript.stages.find(worker => worker.title === 'Collect baseline').attempts, 1);
  await page.getByText('Run log', { exact: true }).click();
  assert.equal(await page.locator('#workflow-log-text').textContent(), 'Baseline collected');
  await capture(page, '03-background-javascript-desktop.png');
  const mobileJavaScript = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  mobileJavaScript.on('pageerror', error => report.errors.push(error.message));
  await mobileJavaScript.goto(web.base);
  await openWorkflows(mobileJavaScript);
  await mobileJavaScript.locator('#workflow-run').selectOption(backgroundId);
  await mobileJavaScript.getByRole('heading', { name: 'JavaScript result', exact: true }).waitFor();
  assert.ok(await mobileJavaScript.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile JavaScript layout overflows');
  await capture(mobileJavaScript, '04-background-javascript-mobile.png');
  await mobileJavaScript.close();
  report.checks.push('Browser resumes the same run after restart, replays its completed worker and displays the structured JSON on desktop and mobile');
  await javascriptWorkflow('JavaScript workflow finished. Worker calls: 0. Replayed results: 2.');
  report.checks.push('The web host replays two recorded JavaScript effects after restart');

  const savedJavaScript = { name: 'javascript-review', scope: 'project', kind: 'javascript' };
  const savedTemplates = await json(web.base, '/workflows/templates');
  assert.deepEqual(savedTemplates.templates.find(template => template.name === savedJavaScript.name), savedJavaScript);
  const directStart = await fetch(`${web.base}/workflows/templates/${savedJavaScript.name}/start`, {
    method: 'POST', headers: { origin: web.base, 'content-type': 'application/json' },
    body: JSON.stringify({ scope: savedJavaScript.scope }),
  });
  assert.equal(directStart.status, 404);
  assert.equal((await directStart.json()).code, 'not_found');
  await openWorkflows(page);
  await page.locator('#workflow-template').selectOption({ label: 'javascript-review · project · JavaScript' });
  await page.locator('#workflow-template-args').fill('{"release":');
  await button('Open in chat').click();
  await page.getByText('Enter valid JSON arguments.', { exact: true }).waitFor();
  assert.equal(await page.locator('#prompt').inputValue(), '');
  const workflowArgs = { release: 'v2.1', scopes: ['docs', 'tests'] };
  await page.locator('#workflow-template-args').fill(JSON.stringify(workflowArgs));
  await button('Open in chat').click();
  const launchMessage = `Start saved JavaScript workflow project/javascript-review\n${JSON.stringify(workflowArgs)}`;
  assert.equal(await page.locator('#prompt').inputValue(), launchMessage);
  const beforeSavedApproval = new Set((await json(web.base, '/workflows')).runs.map(run => run.id));
  await button('Send').click();
  const approval = page.getByText(/Start this background JavaScript with permission-gated agents/);
  await approval.waitFor();
  const prepared = JSON.parse((await approval.textContent()).split('\n').slice(1).join('\n'));
  assert.deepEqual(prepared.args, workflowArgs);
  assert.match(prepared.code, /DEMO_NAMED_REVIEW/);
  assert.deepEqual(new Set((await json(web.base, '/workflows')).runs.map(run => run.id)), beforeSavedApproval);
  await writeFile(join(root, 'project', '.agent-compositor', 'workflow-templates', 'javascript-review.js'), 'return { changed: true };');
  await button('Approve once').click();
  const savedRun = await until(async () => {
    const { runs: current } = await json(web.base, '/workflows');
    return current.find(run => run.kind === 'javascript' && !beforeSavedApproval.has(run.id) && run.status === 'completed');
  }, 'the named JavaScript template to finish');
  const savedOutput = { request: workflowArgs, report: 'Release evidence collected.' };
  assert.deepEqual((await json(web.base, `/workflows/${savedRun.id}`)).run.javascript.output, savedOutput);
  await selectRun(savedRun.id);
  await waitStatus('completed');
  const visibleOutput = page.locator('#workflow-output-json').filter({ hasText: savedOutput.report });
  await visibleOutput.waitFor();
  assert.deepEqual(JSON.parse(await visibleOutput.textContent()), savedOutput);
  await page.getByText(`Started background JavaScript workflow ${savedRun.id}. Track its progress in Workflows.`, { exact: true }).waitFor();
  await capture(page, '05-named-javascript-template.png');
  report.checks.push('Saved JavaScript templates expose metadata, use AG-UI approval with JSON arguments, and run the reviewed source after an edit');

  const revisionBaseName = 'javascript-revision-base';
  const revisionName = 'javascript-revision';
  const pendingApproval = page.getByText(/Start this background JavaScript with permission-gated agents/);
  const chooseRevisionTemplate = async name => {
    await openWorkflows(page);
    await page.locator('#workflow-template').selectOption({ label: `${name} · project · JavaScript` });
    await page.locator('#workflow-template-args').fill('');
  };
  const completedNamed = name => until(async () => {
    const { runs: current } = await json(web.base, '/workflows');
    return current.find(run => run.kind === 'javascript' && run.title === name && run.status === 'completed');
  }, `the completed ${name} run`);
  await chooseRevisionTemplate(revisionBaseName);
  await button('Open in chat').click();
  await button('Send').click();
  await pendingApproval.waitFor();
  await button('Approve once').click();
  const revisionBase = await completedNamed(revisionBaseName);
  await page.getByText(`Started background JavaScript workflow ${revisionBase.id}. Track its progress in Workflows.`, { exact: true }).waitFor();
  const { run: original } = await json(web.base, `/workflows/${revisionBase.id}`);
  assert.equal(original.javascript.ran, 3);
  assert.equal(original.javascript.output.summary, 'Initial summary ready.');
  const directRevision = await fetch(`${web.base}/workflows/${original.id}/resume`, {
    method: 'POST', headers: { origin: web.base, 'content-type': 'application/json' },
    body: JSON.stringify({ name: revisionName, resumeFromRunId: original.id }),
  });
  assert.equal(directRevision.status, 400);
  await selectRun(revisionBase.id);
  await chooseRevisionTemplate(revisionName);
  const reuse = page.getByRole('checkbox', { name: 'Reuse results from the selected run' });
  await reuse.check();
  await button('Open in chat').click();
  assert.equal(await page.locator('#prompt').inputValue(), `Start saved JavaScript workflow project/${revisionName} from ${original.id}`);
  await button('Send').click();
  await pendingApproval.waitFor();
  const revisedInput = JSON.parse((await pendingApproval.textContent()).split('\n').slice(1).join('\n'));
  assert.equal(revisedInput.resumeFromRunId, original.id);
  assert.match(revisedInput.code, /DEMO_REVISION_SUMMARY_EDITED/);
  assert.ok((await json(web.base, '/workflows')).runs.every(run => run.title !== revisionName));
  await button('Deny').click();
  await page.getByText('The demo workflow could not start.', { exact: true }).waitFor();
  assert.ok((await json(web.base, '/workflows')).runs.every(run => run.title !== revisionName));

  await openWorkflows(page);
  await button('Open in chat').click();
  await button('Send').click();
  await pendingApproval.waitFor();
  await button('Approve once').click();
  const revisedRun = await completedNamed(revisionName);
  assert.notEqual(revisedRun.id, original.id);
  const { run: revision } = await json(web.base, `/workflows/${revisedRun.id}`);
  assert.equal(revision.resumedFromRunId, original.id);
  assert.equal(revision.reusedStages, 2);
  assert.deepEqual(revision.javascript.output, {
    baseline: 'Baseline reviewed.', tests: 'Tests reviewed.', summary: 'Revised summary ready.',
  });
  assert.deepEqual([revision.javascript.ran, revision.javascript.replayed, revision.javascript.inherited], [1, 2, 2]);
  assert.deepEqual(revision.stages.map(stage => [stage.attempts, stage.reusedFromRunId]), [[0, original.id], [0, original.id], [1, undefined]]);
  assert.deepEqual((await json(web.base, `/workflows/${original.id}`)).run, original);
  assert.ok(!('program' in revision) && !('code' in revision.javascript));
  await selectRun(revision.id);
  await page.getByText(`Source run ${original.id}`, { exact: true }).waitFor();
  await page.getByText('completed · 3 resolved · 2 replayed · 2 from source run', { exact: true }).waitFor();
  await page.locator('#workflow-output-json').filter({ hasText: 'Revised summary ready.' }).waitFor();
  await page.getByText(`Started background JavaScript workflow ${revision.id}. Track its progress in Workflows.`, { exact: true }).waitFor();
  await capture(page, '06-revised-javascript.png');
  const mobileRevision = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  mobileRevision.on('pageerror', error => report.errors.push(error.message));
  await mobileRevision.goto(web.base);
  await openWorkflows(mobileRevision);
  await mobileRevision.locator('#workflow-run').selectOption(revision.id);
  await mobileRevision.getByText(`Source run ${original.id}`, { exact: true }).waitFor();
  assert.ok(await mobileRevision.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile revision layout overflows');
  await capture(mobileRevision, '07-revised-javascript-mobile.png');
  await mobileRevision.close();
  report.checks.push('An edited JavaScript template requires new AG-UI approval, keeps the source run, inherits two unchanged results and executes only the changed worker');

  const workerInputName = 'javascript-worker-input';
  const chatRequests = page.locator('#interactions');
  const workerRequests = page.getByRole('region', { name: 'Worker requests', exact: true });
  const workerQuestion = workerRequests.getByRole('form', { name: 'Choose review scope', exact: true });
  const workerApproval = workerRequests.getByRole('form', { name: 'Approve record_demo_note?', exact: true });
  const workerApprove = workerApproval.getByRole('button', { name: 'Approve once', exact: true });
  const chooseTests = workerQuestion.getByRole('radio', { name: 'Tests', exact: true });
  const workerAnswer = workerQuestion.getByRole('button', { name: 'Send answers', exact: true });
  const startWorkerInput = async (name = workerInputName) => {
    const previous = new Set((await json(web.base, '/workflows')).runs.map(run => run.id));
    await chooseRevisionTemplate(name);
    await button('Open in chat').click();
    await button('Send').click();
    await chatRequests.getByRole('button', { name: 'Approve once', exact: true }).click();
    const run = await until(async () => {
      const { runs: current } = await json(web.base, '/workflows');
      return current.find(run => run.title === name && !previous.has(run.id));
    }, 'the background worker input run');
    await page.getByText(`Started background JavaScript workflow ${run.id}. Track its progress in Workflows.`, { exact: true }).waitFor();
    await chatRequests.waitFor({ state: 'hidden' });
    await selectRun(run.id);
    await workerQuestion.waitFor();
    await workerApproval.getByText('Save in memory: Workflow review noted', { exact: true }).waitFor();
    return run.id;
  };
  const readWorkerRequests = async id => (await json(web.base, `/workflows/${id}/interactions`)).interactions;
  const workerInputId = await startWorkerInput();
  assert.deepEqual((await readWorkerRequests(workerInputId)).map(entry => entry.request.kind).sort(), ['approval', 'questions']);
  await chooseTests.check();
  await selectRun(revision.id);
  await workerRequests.waitFor({ state: 'hidden' });
  await selectRun(workerInputId);
  await chooseTests.waitFor();
  assert.ok(await chooseTests.isChecked(), 'Switching runs keeps the selected answer');
  const watchEndpoint = '**/ag-ui/workflows';
  let disconnected;
  let releaseRecovery;
  const heldRecovery = new Promise(resolve => { releaseRecovery = resolve; });
  const resetOneWatch = async route => {
    const request = route.request();
    if (!watchesWorkflow(request, workerInputId)) return route.continue();
    if (disconnected) {
      await heldRecovery;
      return route.continue();
    }
    disconnected = request.postDataJSON();
    await route.abort('connectionreset');
  };
  await page.route(watchEndpoint, resetOneWatch);
  try {
    const recovered = page.waitForResponse(response => disconnected && watchesWorkflow(response.request(), workerInputId));
    await button('Refresh').click();
    const reconnecting = page.getByText('Workflow updates disconnected. Reconnecting…', { exact: true });
    await reconnecting.waitFor();
    releaseRecovery();
    const resumedWatch = await recovered;
    assert.notEqual(resumedWatch.request().postDataJSON().runId, disconnected.runId);
    assert.equal(resumedWatch.request().postDataJSON().threadId, disconnected.threadId);
    await reconnecting.waitFor({ state: 'hidden' });
  } finally {
    releaseRecovery();
    await page.unroute(watchEndpoint, resetOneWatch);
  }
  assert.ok(await chooseTests.isChecked(), 'An interrupted AG-UI stream preserves the selected answer');
  report.checks.push('The workflow read stream reconnects after a transport failure and keeps the selected worker answer');
  await capture(page, '10-background-worker-requests.png');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Mobile worker requests overflow');
  await capture(page, '11-background-worker-requests-mobile.png');
  await page.setViewportSize({ width: 1440, height: 960 });

  const concurrentPrompt = 'Stream a separate Main reply while I answer two background worker requests.';
  await closeWorkflows(page);
  await page.locator('#prompt').fill(concurrentPrompt);
  await button('Send').click();
  await page.locator('#conversation').getByText(concurrentPrompt, { exact: true }).waitFor();
  await openWorkflows(page);
  const mainSend = page.locator('#send');
  assert.ok(await mainSend.isDisabled(), 'The Main turn is still active');
  await workerApprove.click();
  await workerApproval.waitFor({ state: 'hidden' });
  assert.ok(await mainSend.isDisabled(), 'The worker approval resolves during the Main turn');
  await workerAnswer.click();
  await workerRequests.waitFor({ state: 'hidden' });
  assert.ok(await mainSend.isDisabled(), 'The worker questionnaire resolves during the Main turn');
  await waitStatus('completed');
  const answeredRun = (await json(web.base, `/workflows/${workerInputId}`)).run;
  const workerOutput = { results: [{ report: 'Scope: Tests' }, { report: 'Note saved' }] };
  assert.deepEqual(answeredRun.javascript.output, workerOutput);
  assert.deepEqual(JSON.parse(await page.locator('#workflow-output-json').textContent()), workerOutput);
  report.checks.push('Two detached JavaScript workers request input after Main ends. Switching runs preserves the draft and both workers finish while a separate Main reply streams');

  const pausedInputId = await startWorkerInput();
  const staleRequests = await readWorkerRequests(pausedInputId);
  assert.equal(staleRequests.length, 2);
  const staleApproval = staleRequests.find(entry => entry.request.kind === 'approval');
  await button('Pause run').click();
  await waitStatus('paused');
  await workerRequests.waitFor({ state: 'hidden' });
  const answerStale = async () => {
    const response = await fetch(`${web.base}/workflows/${pausedInputId}/interactions/${staleApproval.requestId}/answer`, {
      method: 'POST', headers: { origin: web.base, 'content-type': 'application/json' }, body: JSON.stringify({ answer: true }),
    });
    assert.equal(response.status, 404);
    assert.equal((await response.json()).code, 'interaction_unavailable');
  };
  await answerStale();
  await button('Resume run').click();
  await waitStatus('running');
  await workerQuestion.waitFor();
  await workerApproval.waitFor();
  const freshRequests = await readWorkerRequests(pausedInputId);
  assert.equal(freshRequests.length, 2);
  assert.ok(freshRequests.every(entry => staleRequests.every(stale => entry.requestId !== stale.requestId)));
  await answerStale();
  await button('Stop run').click();
  await waitStatus('stopped');
  await workerRequests.waitFor({ state: 'hidden' });
  report.checks.push('Pausing and stopping a background JavaScript run dismiss its requests. Resuming the same run creates fresh request IDs and rejects stale answers');

  const progressName = 'javascript-live-progress';
  await chooseRevisionTemplate(progressName);
  await button('Open in chat').click();
  await button('Send').click();
  await chatRequests.getByRole('button', { name: 'Approve once', exact: true }).click();
  const progressRun = await until(async () => {
    const { runs: current } = await json(web.base, '/workflows');
    return current.find(run => run.title === progressName);
  }, 'the JavaScript live progress run');
  await page.getByText(`Started background JavaScript workflow ${progressRun.id}. Track its progress in Workflows.`, { exact: true }).waitFor();
  await selectRun(progressRun.id);
  const phaseHeadings = page.locator('#workflow-stages h4');
  const planPhase = page.getByRole('region', { name: 'Plan', exact: true });
  const inspectPhase = page.getByRole('region', { name: 'Inspect', exact: true });
  const summaryPhase = page.getByRole('region', { name: 'Summarize', exact: true });
  const liveLog = page.locator('#workflow-log-text');
  const liveDetail = page.locator('#workflow-stage-detail');
  const workerFact = label => liveDetail.locator('dt').filter({ hasText: label }).locator('xpath=following-sibling::dd[1]');
  await workerQuestion.waitFor();
  await planPhase.getByText('No worker calls.', { exact: true }).waitFor();
  await inspectPhase.getByRole('button', { name: /Collect review scope/ }).click();
  await liveDetail.getByRole('heading', { name: 'Collect review scope' }).waitFor();
  assert.deepEqual(await phaseHeadings.allTextContents(), ['Plan', 'Inspect']);
  await page.getByText('Run log', { exact: true }).click();
  await liveLog.filter({ hasText: 'Preparing live review' }).waitFor();
  await chooseTests.check();
  await workerAnswer.click();
  await workerApproval.waitFor();
  await summaryPhase.getByRole('button', { name: /Publish review note/ }).waitFor();
  await liveLog.filter({ hasText: 'Review scope received' }).waitFor();
  assert.deepEqual(await phaseHeadings.allTextContents(), ['Plan', 'Inspect', 'Summarize']);
  assert.ok(await liveDetail.getByRole('heading', { name: 'Collect review scope' }).isVisible());
  assert.ok(await page.locator('#workflow-log[open]').isVisible());
  await capture(page, '12-live-progress-web.png');
  await summaryPhase.getByRole('button', { name: /Publish review note/ }).click();
  await liveDetail.getByRole('heading', { name: 'Publish review note' }).waitFor();
  await workerApprove.click();
  await waitStatus('completed');
  await liveLog.filter({ hasText: 'Live review complete' }).waitFor();
  const telemetry = (await json(web.base, `/workflows/${progressRun.id}`)).run;
  assert.deepEqual(telemetry.javascript.phases, ['Plan', 'Inspect', 'Summarize']);
  assert.deepEqual(telemetry.javascript.logs, ['Preparing live review', 'Review scope received', 'Live review complete']);
  assert.deepEqual(telemetry.stages.map(stage => [stage.title, stage.phase]), [
    ['Collect review scope', 'Inspect'], ['Publish review note', 'Summarize'],
  ]);
  report.checks.push('AG-UI renders JavaScript phase order, an empty phase, grouped workers and live logs while the run waits for input');

  const workerOptionsName = 'javascript-worker-options';
  await chooseRevisionTemplate(workerOptionsName);
  await button('Open in chat').click();
  await button('Send').click();
  await chatRequests.getByRole('button', { name: 'Approve once', exact: true }).click();
  const optionsRun = await completedNamed(workerOptionsName);
  await page.getByText(`Started background JavaScript workflow ${optionsRun.id}. Track its progress in Workflows.`, { exact: true }).waitFor();
  await selectRun(optionsRun.id);
  await waitStatus('completed');
  const workerSettings = [
    ['Inspect source', { profile: 'review', reasoningEffort: 'low', recorder: false }],
    ['Check result', { profile: 'verify', reasoningEffort: 'high', recorder: true }],
  ];
  const workerResult = page.locator('#workflow-output-json');
  await workerResult.filter({ hasText: 'verify' }).waitFor();
  assert.deepEqual(JSON.parse(await workerResult.textContent()), workerSettings.map(([, settings]) => settings));
  for (const [title, settings] of workerSettings) {
    await page.locator('#workflow-stages button').filter({ hasText: title }).click();
    await liveDetail.getByRole('heading', { name: title, exact: true }).waitFor();
    assert.equal(await workerFact(/^Profile$/).textContent(), settings.profile);
    assert.equal(await workerFact(/^Reasoning effort$/).textContent(), settings.reasoningEffort);
    assert.deepEqual(JSON.parse(await liveDetail.locator('pre').textContent()), settings);
  }
  await capture(page, '13-worker-options-web.png');
  report.checks.push('AG-UI displays both worker profiles and reasoning efforts and the provider confirms the per-worker tool filter');

  const workerTelemetryName = 'javascript-worker-telemetry';
  await chooseRevisionTemplate(workerTelemetryName);
  await button('Open in chat').click();
  await button('Send').click();
  await chatRequests.getByRole('button', { name: 'Approve once', exact: true }).click();
  const workerTelemetryRun = await until(async () => {
    const { runs: current } = await json(web.base, '/workflows');
    return current.find(run => run.title === workerTelemetryName);
  }, 'the worker telemetry run');
  await page.getByText(`Started background JavaScript workflow ${workerTelemetryRun.id}. Track its progress in Workflows.`, { exact: true }).waitFor();
  await selectRun(workerTelemetryRun.id);
  await workerApproval.waitFor();
  const observedWorker = page.locator('#workflow-stages button').filter({ hasText: 'Observe worker activity' });
  await observedWorker.getByText('23 tokens · 1 tool call', { exact: true }).waitFor();
  await observedWorker.click();
  await liveDetail.getByRole('heading', { name: 'Observe worker activity', exact: true }).waitFor();
  assert.equal(await workerFact(/^Tokens used$/).textContent(), '23');
  assert.equal(await workerFact(/^Tool calls$/).textContent(), '1');
  assert.equal(await workerFact(/^Current tool$/).textContent(), 'record_demo_note');
  const workerReady = (await json(web.base, `/workflows/${workerTelemetryRun.id}`)).run.stages[0];
  assert.deepEqual(workerReady.progress, { tokens: 23, toolCalls: 1, currentTool: 'record_demo_note' });
  await capture(page, '14-worker-telemetry-web.png');
  await workerApprove.click();
  await waitStatus('completed');
  assert.equal(await workerFact(/^Tokens used$/).textContent(), '32');
  assert.equal(await workerFact(/^Tool calls$/).textContent(), '1');
  assert.equal(await workerFact(/^Current tool$/).count(), 0);
  assert.equal(await workerFact(/^Last tool$/).textContent(), 'record_demo_note · succeeded');
  assert.match(await liveDetail.locator('pre').textContent(), /Worker activity recorded\./);
  const workerFinished = (await json(web.base, `/workflows/${workerTelemetryRun.id}`)).run.stages[0];
  assert.deepEqual(workerFinished.progress, { tokens: 32, toolCalls: 1, lastTool: { name: 'record_demo_note', ok: true } });
  report.checks.push('AG-UI shows live worker usage and the current tool during approval, then replaces it with the persisted last tool result');

  const workerActionsId = await startWorkerInput('javascript-worker-actions');
  const originalPending = await readWorkerRequests(workerActionsId);
  const originalQuestion = originalPending.find(entry => entry.request.kind === 'questions');
  const originalApproval = originalPending.find(entry => entry.request.kind === 'approval');
  assert.ok(originalQuestion && originalApproval);
  const scopeWorker = page.locator('#workflow-stages button').filter({ hasText: 'Collect scope' });
  const noteWorker = page.locator('#workflow-stages button').filter({ hasText: 'Record note' });
  const retryWorker = liveDetail.getByRole('button', { name: 'Retry worker', exact: true });
  const confirmRetry = liveDetail.getByRole('button', { name: 'Confirm retry', exact: true });
  const watchMutations = request => request.method() === 'POST' &&
    new URL(request.url()).pathname.startsWith(`/workflows/${workerActionsId}/workers/`);
  const actionPayloads = [];
  const activityReads = [];
  page.on('request', request => {
    if (watchMutations(request)) actionPayloads.push(request.postDataJSON());
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET' && path.startsWith(`/workflows/${workerActionsId}/workers/`) && path.endsWith('/activity')) activityReads.push(path);
  });
  await scopeWorker.click();
  const attemptHistory = liveDetail.locator('.worker-attempt-history');
  const activityDisclosure = attemptHistory.getByText('Attempt history', { exact: true });
  const attemptSelect = attemptHistory.getByRole('combobox', { name: 'Attempt', exact: true });
  const timeline = attemptHistory.getByRole('list', { name: 'Attempt activity' });
  await activityDisclosure.waitFor();
  assert.deepEqual(activityReads, []);
  await activityDisclosure.click();
  await timeline.getByText('Question · waiting', { exact: true }).waitFor();
  assert.equal(await attemptSelect.inputValue(), '1');
  const fetchedOnce = activityReads.length;
  assert.ok(fetchedOnce > 0);
  await activityDisclosure.click();
  await chooseTests.check();
  await retryWorker.click();
  await liveDetail.getByText('Retry starts a new attempt and may repeat actions already taken.', { exact: true }).waitFor();
  await capture(page, '15-worker-retry-web.png');
  await liveDetail.getByRole('button', { name: 'Cancel', exact: true }).click();
  await retryWorker.waitFor();
  assert.deepEqual(actionPayloads, []);
  assert.ok(await chooseTests.isChecked());
  await retryWorker.click();
  const submittedRetry = page.waitForRequest(request => watchMutations(request) && request.url().endsWith('/retry'));
  await confirmRetry.click();
  const firstRetry = await submittedRetry;
  assert.deepEqual(firstRetry.postDataJSON(), { attempt: 1 });
  const replacement = await until(async () => {
    const pending = await readWorkerRequests(workerActionsId);
    const question = pending.find(entry => entry.request.kind === 'questions' && entry.requestId !== originalQuestion.requestId);
    return question && { question, pending };
  }, 'the replacement worker questionnaire');
  assert.ok(replacement.pending.some(entry => entry.requestId === originalApproval.requestId));
  await workerQuestion.locator(`#heading-${replacement.question.requestId}`).waitFor();
  await workerFact(/^Attempts$/).filter({ hasText: /^2$/ }).waitFor();
  assert.equal(activityReads.length, fetchedOnce, 'A collapsed inspector does not fetch the new attempt');
  assert.ok(!await chooseTests.isChecked());
  const outdated = await fetch(firstRetry.url(), {
    method: 'POST', headers: { origin: web.base, 'content-type': 'application/json' }, body: JSON.stringify({ attempt: 1 }),
  });
  assert.equal(outdated.status, 409);
  await noteWorker.click();
  await liveDetail.getByRole('button', { name: 'Skip worker', exact: true }).click();
  await workerApproval.waitFor({ state: 'hidden' });
  assert.ok((await readWorkerRequests(workerActionsId)).some(entry => entry.requestId === replacement.question.requestId));
  const oldApproval = await fetch(`${web.base}/workflows/${workerActionsId}/interactions/${originalApproval.requestId}/answer`, {
    method: 'POST', headers: { origin: web.base, 'content-type': 'application/json' }, body: JSON.stringify({ answer: true }),
  });
  assert.equal(oldApproval.status, 404);
  await scopeWorker.click();
  await activityDisclosure.click();
  await attemptSelect.getByRole('option', { name: 'Attempt 2 · running', exact: true }).waitFor({ state: 'attached' });
  assert.equal(await attemptSelect.inputValue(), '2');
  await attemptSelect.selectOption('1');
  await timeline.getByText('Question · waiting', { exact: true }).waitFor();
  await chooseTests.check();
  await workerAnswer.click();
  await waitStatus('completed');
  await workerResult.filter({ hasText: 'Scope: Tests' }).waitFor();
  assert.deepEqual(JSON.parse(await workerResult.textContent()), { scope: { report: 'Scope: Tests' }, note: null });
  assert.deepEqual(actionPayloads, [{ attempt: 1 }, { attempt: 1 }]);
  report.checks.push('Browser confirms worker Retry, rejects the stale attempt, preserves a parallel request, and Skip resolves only the selected worker');
  await attemptSelect.getByRole('option', { name: 'Attempt 2 · completed', exact: true }).waitFor({ state: 'attached' });
  assert.equal(await attemptSelect.inputValue(), '1', 'Live completion preserves the historical attempt being read');
  await attemptSelect.selectOption('2');
  await timeline.getByText('Question · settled', { exact: true }).waitFor();
  await timeline.getByText('StructuredOutput · completed', { exact: true }).waitFor();
  await capture(page, '21-worker-attempt-history-web.png', false);
  report.checks.push('Browser fetches attempt history only when disclosed, keeps the chosen attempt across live completion, and opens the completed timeline');

  const worktreeName = 'javascript-worker-worktree';
  await chooseRevisionTemplate(worktreeName);
  await button('Open in chat').click();
  await button('Send').click();
  await chatRequests.getByRole('button', { name: 'Approve once', exact: true }).click();
  const worktreeRun = await until(async () => {
    const { runs: current } = await json(web.base, '/workflows');
    return current.find(run => run.title === worktreeName);
  }, 'the isolated-worker run');
  await page.getByText(`Started background JavaScript workflow ${worktreeRun.id}. Track its progress in Workflows.`, { exact: true }).waitFor();
  await selectRun(worktreeRun.id);
  const worktreeApproval = workerRequests.getByRole('form', { name: 'Approve write?', exact: true });
  await worktreeApproval.getByText(/review-evidence\.txt/).waitFor();
  const evidenceWorker = page.locator('#workflow-stages button').filter({ hasText: 'Save review evidence' });
  const baselineWorker = page.locator('#workflow-stages button').filter({ hasText: 'Read committed baseline' });
  const worktreePanel = liveDetail.getByRole('region', { name: 'Worktree', exact: true });
  await evidenceWorker.click();
  await worktreePanel.getByText('Active', { exact: true }).waitFor();
  assert.equal(await workerFact(/^Isolation$/).textContent(), 'Git worktree');
  const readWorktreeRun = async () => (await json(web.base, `/workflows/${worktreeRun.id}`)).run;
  const activeWorktree = (await readWorktreeRun()).stages.find(stage => stage.title === 'Save review evidence')?.worktrees?.[0];
  assert.equal(activeWorktree?.status, 'active');
  assert.equal(await workerFact(/^Branch$/).textContent(), activeWorktree.branch);
  assert.equal(await workerFact(/^Path$/).textContent(), activeWorktree.cwd);
  await capture(page, '16-worker-worktree-active-web.png');
  await worktreeApproval.getByRole('button', { name: 'Approve once', exact: true }).click();
  await waitStatus('completed');
  await worktreePanel.getByText('Retained', { exact: true }).waitFor();
  const isolated = await readWorktreeRun();
  const [clean] = isolated.stages.find(stage => stage.title === 'Read committed baseline').worktrees;
  const [retained] = isolated.stages.find(stage => stage.title === 'Save review evidence').worktrees;
  assert.deepEqual(retained, { ...activeWorktree, status: 'retained' });
  assert.equal(clean.status, 'removed');
  assert.equal(await workerFact(/^Branch$/).textContent(), retained.branch);
  assert.equal(await workerFact(/^Path$/).textContent(), retained.cwd);
  await workerResult.filter({ hasText: 'Evidence written.' }).waitFor();
  assert.deepEqual(JSON.parse(await workerResult.textContent()), { baseline: 'Committed baseline found.', evidence: 'Evidence written.' });
  assert.equal(await readFile(join(retained.cwd, 'review-evidence.txt'), 'utf8'), 'Review evidence from the isolated worker.\n');
  assert.equal(execFileSync('git', ['-C', retained.cwd, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), retained.branch);
  await assert.rejects(access(clean.cwd), { code: 'ENOENT' });
  await assert.rejects(access(join(root, 'worker-fixture', 'review-evidence.txt')), { code: 'ENOENT' });
  await assert.rejects(access(join(root, 'project', 'review-evidence.txt')), { code: 'ENOENT' });
  await capture(page, '17-worker-worktree-retained-web.png');
  await baselineWorker.click();
  await worktreePanel.getByText('Removed', { exact: true }).waitFor();
  assert.equal(await workerFact(/^Path$/).count(), 0);
  report.checks.push('AG-UI shows active and retained worker worktrees, confirms clean cleanup, and verifies evidence was written only in isolation');

  const workerTypesName = 'javascript-worker-types';
  await chooseRevisionTemplate(workerTypesName);
  await button('Open in chat').click();
  await button('Send').click();
  await chatRequests.getByRole('button', { name: 'Approve once', exact: true }).click();
  const workerTypesRun = await completedNamed(workerTypesName);
  await page.getByText(`Started background JavaScript workflow ${workerTypesRun.id}. Track its progress in Workflows.`, { exact: true }).waitFor();
  await selectRun(workerTypesRun.id);
  await waitStatus('completed');
  const roleResults = [
    { role: 'reader', profile: 'review', reasoningEffort: 'low', read: true, recorder: false },
    { role: 'writer', profile: 'verify', reasoningEffort: 'high', read: false, recorder: true },
  ];
  await workerResult.filter({ hasText: 'writer' }).waitFor();
  assert.deepEqual(JSON.parse(await workerResult.textContent()), roleResults);
  const workerTypes = (await json(web.base, `/workflows/${workerTypesRun.id}`)).run;
  assert.equal(workerTypes.stages.length, roleResults.length);
  for (const expected of roleResults) {
    const title = `Inspect as ${expected.role}`;
    const stage = workerTypes.stages.find(item => item.title === title);
    assert.ok(stage, `The ${expected.role} stage is present`);
    assert.equal(stage.agentType, expected.role);
    assert.equal(stage.profile, expected.profile);
    assert.equal(stage.reasoningEffort, expected.reasoningEffort);
    assert.ok(!('prompt' in stage) && !('systemPrompt' in stage));
    await page.locator('#workflow-stages button').filter({ hasText: title }).click();
    await liveDetail.getByRole('heading', { name: title, exact: true }).waitFor();
    assert.equal(await workerFact(/^Agent type$/).textContent(), expected.role);
    assert.equal(await workerFact(/^Profile$/).textContent(), expected.profile);
    assert.equal(await workerFact(/^Reasoning effort$/).textContent(), expected.reasoningEffort);
    assert.deepEqual(JSON.parse(await liveDetail.locator('pre').textContent()), expected);
  }
  await capture(page, '18-worker-types-web.png');
  report.checks.push('AG-UI shows both named worker types and verifies the instructions, model defaults, and tools observed by the provider');

  const parentName = 'javascript-parent-review';
  const childName = 'javascript-child-review';
  const childPath = join(root, 'project', '.agent-compositor', 'workflow-templates', `${childName}.js`);
  const childCode = await readFile(childPath, 'utf8');
  const parentCode = await readFile(join(root, 'project', '.agent-compositor', 'workflow-templates', `${parentName}.js`), 'utf8');
  const nestedArgs = { items: ['tests', 'docs'] };
  const nestedDependencies = [{ name: childName, scope: 'project' }];
  await chooseRevisionTemplate(parentName);
  await page.locator('#workflow-template-args').fill(JSON.stringify(nestedArgs));
  await page.getByText('Child workflows (optional)', { exact: true }).click();
  const childSelection = page.getByRole('group', { name: 'Saved JavaScript child workflows' });
  assert.equal(await childSelection.getByRole('checkbox', { name: `${parentName} · project`, exact: true }).count(), 0);
  await childSelection.getByRole('checkbox', { name: `${childName} · project`, exact: true }).check();
  await button('Open in chat').click();
  assert.equal(await page.locator('#prompt').inputValue(), [
    `Start saved JavaScript workflow project/${parentName}`,
    `Workflow dependencies: ${JSON.stringify(nestedDependencies)}`,
    JSON.stringify(nestedArgs),
  ].join('\n'));
  await button('Send').click();
  const parentReview = chatRequests.getByRole('region', { name: 'JavaScript source', exact: true });
  const childReview = chatRequests.getByRole('region', { name: `Dependency · project/${childName}`, exact: true });
  const reviewedArguments = chatRequests.getByRole('region', { name: 'Effective arguments', exact: true });
  await childReview.waitFor();
  assert.equal(await parentReview.textContent(), parentCode);
  assert.equal(await childReview.textContent(), childCode);
  const reviewedSettings = JSON.parse(await reviewedArguments.textContent());
  assert.deepEqual(reviewedSettings.args, nestedArgs);
  assert.deepEqual(reviewedSettings.dependencies, nestedDependencies);
  assert.ok((await json(web.base, '/workflows')).runs.every(run => run.title !== parentName));
  await capture(page, '19-nested-approval-web.png');
  await writeFile(childPath, 'return { changed: true };');
  await chatRequests.getByRole('button', { name: 'Approve once', exact: true }).click();
  const nestedWorkflowRun = await completedNamed(parentName);
  await writeFile(childPath, childCode);
  await selectRun(nestedWorkflowRun.id);
  await waitStatus('completed');
  const nestedOutput = { reviews: [{ item: 'tests', report: 'Reviewed tests.' }, { item: 'docs', report: 'Reviewed docs.' }] };
  await workerResult.filter({ hasText: 'Reviewed docs.' }).waitFor();
  assert.deepEqual(JSON.parse(await workerResult.textContent()), nestedOutput);
  const nestedDetails = (await json(web.base, `/workflows/${nestedWorkflowRun.id}`)).run;
  assert.deepEqual(nestedDetails.javascript.output, nestedOutput);
  assert.ok(!JSON.stringify(nestedDetails).includes('DEMO_NESTED_CHILD_REVIEW'));
  const childPhase = page.getByRole('region', { name: `Workflow: ${childName}`, exact: true });
  await childPhase.getByRole('button', { name: /Review tests/ }).waitFor();
  const secondChildPhase = page.getByRole('region', { name: `Workflow: ${childName} #2`, exact: true });
  await secondChildPhase.getByRole('button', { name: /Review docs/ }).click();
  await liveDetail.getByRole('heading', { name: 'Review docs', exact: true }).waitFor();
  await page.getByText(`Started background JavaScript workflow ${nestedWorkflowRun.id}. Track its progress in Workflows.`, { exact: true }).waitFor();
  await until(() => mainSend.isEnabled(), 'the completed Main turn for the nested workflow');
  await capture(page, '20-nested-result-web.png');
  report.checks.push('Browser selects a child workflow, approves exact parent and child source, and runs both pinned child calls in named phases after its file changes');

  const longPage = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  browserPage = longPage;
  longPage.setDefaultTimeout(20_000);
  longPage.on('pageerror', error => report.errors.push(error.message));
  const longName = 'javascript-long-review';
  const longFile = join(root, 'project', '.agent-compositor', 'workflow-templates', `${longName}.js`);
  const originalSource = '//\tInvisible controls: \u202e\u000b\r\n' + await readFile(longFile, 'utf8');
  await writeFile(longFile, originalSource);
  const longArgs = { check: 'точный снимок 🧪', values: [1, 2], annotation: 'control \u2068' };
  const longButton = name => longPage.getByRole('button', { name, exact: true });
  const documentRequest = request => new URL(request.url()).pathname === '/ag-ui/approval-document';
  let releaseFirstFetch;
  const heldFetch = new Promise(resolve => { releaseFirstFetch = resolve; });
  let documentAttempts = 0;
  let verifiedReceipt;
  let verifiedDocument;
  const interruptStreams = [];
  await longPage.route('**/ag-ui', async route => {
    const request = route.request();
    if (request.method() !== 'POST' || Array.isArray(request.postDataJSON().resume)) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    const stream = await response.text();
    interruptStreams.push(stream);
    await route.fulfill({ response, body: stream });
  });
  await longPage.route('**/ag-ui/approval-document', async route => {
    const attempt = ++documentAttempts;
    if (attempt === 1) {
      await heldFetch;
      await route.abort().catch(() => {});
      return;
    }
    const response = await route.fetch();
    const body = await response.body();
    if (attempt === 2) {
      const offset = body.indexOf('LONG_REVIEW_SNAPSHOT_START');
      assert.ok(offset >= 0, 'The authentic document contains the first source marker');
      body[offset] = 0x58;
      await route.fulfill({ response, body });
      return;
    }
    verifiedReceipt = response.headers()['x-compositor-approval-receipt'];
    verifiedDocument = body;
    await route.fulfill({ response });
  });
  try {
    await longPage.goto(web.base);
    await openWorkflows(longPage);
    await longPage.locator('#workflow-template').selectOption({ label: `${longName} · project · JavaScript` });
    await longPage.locator('#workflow-template-args').fill(JSON.stringify(longArgs));
    const startLong = async () => {
      await openWorkflows(longPage);
      await longButton('Open in chat').click();
      const index = interruptStreams.length;
      const fetchEvent = longPage.waitForRequest(documentRequest);
      await longButton('Send').click();
      const stream = await until(() => interruptStreams[index], 'the complete long approval event stream');
      assert.ok(!stream.includes('LONG_REVIEW_SNAPSHOT_') && !stream.includes(longArgs.check),
        'Public interrupt events omit the private source and arguments');
      const interrupt = stream.split('\n').filter(line => line.startsWith('data: '))
        .map(line => JSON.parse(line.slice(6))).find(event => event.outcome?.type === 'interrupt');
      assert.ok(interrupt, 'The long workflow enters review before the document is requested');
      const request = await fetchEvent;
      const { id, metadata } = interrupt.outcome.interrupts[0];
      assert.deepEqual(request.postDataJSON(), { threadId: interrupt.threadId, runId: interrupt.runId, interruptId: id });
      const descriptor = metadata.compositor.document;
      assert.ok(Number.isInteger(descriptor.bytes) && descriptor.bytes >= 55_000);
      assert.match(descriptor.sha256, /^[a-f0-9]{64}$/);
      return descriptor;
    };
    await startLong();
    await longPage.getByText('Loading document…', { exact: true }).waitFor();
    assert.ok(await longButton('Approve once').isDisabled());
    assert.ok(await longButton('Deny').isEnabled());
    const interruptedFetch = longPage.waitForEvent('requestfailed', { predicate: documentRequest });
    await longButton('Deny').click();
    await interruptedFetch;
    releaseFirstFetch();
    await longPage.getByText('The demo workflow could not start.', { exact: true }).waitFor();
    assert.ok((await json(web.base, '/workflows')).runs.every(run => run.title !== longName));

    const descriptor = await startLong();
    await longPage.getByText('Could not verify the approval document.', { exact: true }).waitFor();
    assert.ok(await longButton('Approve once').isDisabled());
    assert.ok(await longButton('Deny').isEnabled());
    await longButton('Retry document').click();
    const sourceView = longPage.getByRole('region', { name: 'JavaScript source' });
    const argumentsView = longPage.getByRole('region', { name: 'Effective arguments' });
    await sourceView.waitFor();
    assert.equal(verifiedDocument.byteLength, descriptor.bytes);
    assert.equal(createHash('sha256').update(verifiedDocument).digest('hex'), descriptor.sha256);
    const { code, ...effective } = JSON.parse(verifiedDocument.toString('utf8'));
    assert.ok(code === originalSource, 'Wire document retains the exact source');
    assert.deepEqual(effective.args, longArgs);
    const expectedSource = originalSource.replace('\u202e', '\\u202e').replace('\u000b', '\\u000b');
    assert.ok(await sourceView.textContent() === expectedSource,
      'Review shows the complete source with tabs and line breaks and escapes invisible controls');
    const shownArguments = await argumentsView.textContent();
    assert.deepEqual(JSON.parse(shownArguments), effective);
    assert.ok(shownArguments.includes('\\u2068') && !shownArguments.includes('\u2068'));
    const fitsApprovalWidth = () => longPage.evaluate(() =>
      document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.approval-document pre')]
        .every(pre => pre.scrollWidth <= pre.clientWidth));
    assert.ok(await fitsApprovalWidth(), 'Long approval overflows mobile');
    assert.ok(await sourceView.evaluate(node => node.scrollHeight > node.clientHeight), 'The complete source is scrollable');
    await capture(longPage, '08-long-approval-document-mobile.png');
    await longPage.setViewportSize({ width: 1440, height: 960 });
    assert.ok(await longPage.evaluate(() => innerWidth >= 1000) && await fitsApprovalWidth(), 'Long approval overflows desktop');
    await capture(longPage, '09-long-approval-document-desktop.png');
    await writeFile(longFile, 'return { changed: true };');
    assert.ok(await longButton('Approve once').isEnabled());
    const positive = longPage.waitForRequest(request =>
      request.method() === 'POST' && new URL(request.url()).pathname === '/ag-ui' && Array.isArray(request.postDataJSON().resume));
    await longButton('Approve once').click();
    const approvalPayload = (await positive).postDataJSON().resume[0].payload;
    assert.ok(approvalPayload.approved === true && typeof verifiedReceipt === 'string' && approvalPayload.receipt === verifiedReceipt);
    const longRun = await completedNamed(longName);
    assert.deepEqual((await json(web.base, `/workflows/${longRun.id}`)).run.javascript.output,
      { reviewed: true, input: longArgs });
    assert.equal(await sourceView.count(), 0, 'The approved document is removed from the page');
    assert.ok(!((await longPage.locator('#conversation').textContent()).includes('LONG_REVIEW_SNAPSHOT_START')));
    report.checks.push('Long AG-UI approval stays outside the event stream, can be denied during retrieval and rejects a modified document');
    report.checks.push('Mobile and desktop approval verify the exact Unicode snapshot, display source and effective arguments, and run the reviewed source after the file changes');
  } finally {
    releaseFirstFetch();
  }
  await longPage.close();
  browserPage = page;

  const leaseResult = await leaseCycle;
  await leasePage.close();
  if (!leaseResult.ok) throw leaseResult.fault;
  assert.deepEqual(restReads, [], 'AG-UI hosts do not poll workflow summaries, details or worker prompts via REST');
  assert.deepEqual(authenticatedDemoRequests, [], 'The demo does not send an Authorization header');
  report.checks.push('The official AG-UI client consumes the bounded workflow stream and opens a fresh StateSnapshot run without REST polling');

  const fallbackPage = await browser.newPage();
  fallbackPage.on('pageerror', error => report.errors.push(error.message));
  const legacyWatchRequests = [];
  fallbackPage.on('request', request => {
    if (new URL(request.url()).pathname === '/ag-ui/workflows') legacyWatchRequests.push(request.url());
  });
  await fallbackPage.route('**/ag-ui', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const info = await response.json();
    delete info.features.workflowState;
    delete info.features.workflowDependencies;
    await route.fulfill({ response, json: info });
  });
  await fallbackPage.goto(web.base);
  await openWorkflows(fallbackPage);
  await fallbackPage.locator('#workflow-run').selectOption(workerInputId);
  const legacyOutput = fallbackPage.locator('#workflow-output-json');
  await legacyOutput.filter({ hasText: 'Scope: Tests' }).waitFor();
  assert.deepEqual(JSON.parse(await legacyOutput.textContent()), workerOutput);
  await fallbackPage.locator('#workflow-template').selectOption({ label: `${parentName} · project · JavaScript` });
  await fallbackPage.locator('#workflow-template-dependencies').waitFor({ state: 'hidden' });
  assert.deepEqual(legacyWatchRequests, []);
  await fallbackPage.close();
  report.checks.push('Hosts without the AG-UI workflowState feature still render workflow status using the compatibility endpoint');

  await page.close();
  await web.stop();
  web = await webServer();
  const activityPage = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  browserPage = activityPage;
  activityPage.on('pageerror', error => report.errors.push(error.message));
  await activityPage.goto(web.base);
  await openWorkflows(activityPage);
  await activityPage.locator('#workflow-run').selectOption(workerActionsId);
  await activityPage.locator('#workflow-stages button').filter({ hasText: 'Collect scope' }).click();
  await activityPage.getByText('Attempt history', { exact: true }).click();
  const restoredActivity = activityPage.getByRole('list', { name: 'Attempt activity' });
  await restoredActivity.getByText('StructuredOutput · completed', { exact: true }).waitFor();
  const restoredAttempt = activityPage.getByRole('combobox', { name: 'Attempt', exact: true });
  await restoredAttempt.selectOption({ label: 'Attempt 1 · retried' });
  await restoredActivity.getByText('Question · waiting', { exact: true }).waitFor();
  await capture(activityPage, '22-worker-attempt-history-reopened-web.png', false);
  await activityPage.close();
  await web.stop();
  web = undefined;
  report.checks.push('Restarted Web opens the same completed worker and its retried attempt from the journal');
  await verifyInk(browser, ['Demo workflow', backgroundTitle], 'completed', {
    checkNamedLaunch: true, revision, workerOptions: optionsRun, workerTelemetry: workerTelemetryRun, workerWorktree: { id: worktreeRun.id, retained },
    workerTypes, workerAttempts: { id: workerActionsId }, nestedWorkflow: { id: nestedWorkflowRun.id, source: parentCode },
  });
  report.checks.push('Normal Ink opens the completed workers and reveals the structured JavaScript result from disk');
  report.checks.push('Normal Ink displays the edited run and its source ID, inherited count and revised JSON from the same project journal');
  report.checks.push('The real Ink command approves a scoped JavaScript template once and displays its exact JSON result');
  web = await webServer();
  const savedPage = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  browserPage = savedPage;
  savedPage.on('pageerror', error => report.errors.push(error.message));
  await savedPage.goto(web.base);
  await openWorkflows(savedPage);
  await savedPage.locator('#workflow-template').selectOption({ label: `${inkSavedTemplate} · project · JavaScript` });
  await savedPage.locator('#workflow-template-args').fill(JSON.stringify(nestedArgs));
  await savedPage.getByText('Child workflows (optional)', { exact: true }).click();
  await savedPage.getByRole('checkbox', { name: `${childName} · project`, exact: true }).check();
  await savedPage.getByRole('button', { name: 'Open in chat', exact: true }).click();
  await savedPage.getByRole('button', { name: 'Send', exact: true }).click();
  const savedSourceReview = savedPage.getByRole('region', { name: 'JavaScript source', exact: true });
  await savedSourceReview.waitFor();
  assert.equal(await savedSourceReview.textContent(), parentCode);
  await savedPage.getByRole('button', { name: 'Approve once', exact: true }).click();
  const copiedRun = await completedNamed(inkSavedTemplate);
  await openWorkflows(savedPage);
  await savedPage.locator('#workflow-run').selectOption(copiedRun.id);
  const copiedOutput = savedPage.locator('#workflow-output-json').filter({ hasText: 'Reviewed docs.' });
  await copiedOutput.waitFor();
  assert.deepEqual(JSON.parse(await copiedOutput.textContent()), nestedOutput);
  await capture(savedPage, '23-ink-saved-javascript-template-web.png', false);
  await savedPage.close();
  report.checks.push('Restarted Web launches the scoped JavaScript template saved by Ink with explicit arguments, dependency review and the same result');
  report.ok = report.errors.length === 0;
} catch (error) {
  report.errors.push(error.stack ?? String(error));
  const screen = await browserPage?.locator('body').innerText({ timeout: 1000 }).catch(() => '');
  const hostFailure = web?.failure();
  if (screen || hostFailure) await writeFile(join(output, 'web-failure.txt'), `${screen ?? ''}\n${hostFailure ?? ''}`);
} finally {
  await browser?.close();
  await web?.stop();
  await rm(root, { recursive: true, force: true });
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  if (!report.ok) process.exitCode = 1;
  console.log(JSON.stringify(report, null, 2));
}
