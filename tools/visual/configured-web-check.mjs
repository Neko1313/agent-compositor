import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';
import { closeWorkflows, openWorkflows, verifyClosedChatLayout } from './web-chat-layout.mjs';

const repository = resolve(import.meta.dirname, '../..');
const output = resolve(process.env.VISUAL_OUTPUT ?? 'dist/visual-configured-web');
const binary = process.env.VISUAL_EXECUTABLE ? resolve(process.env.VISUAL_EXECUTABLE) : undefined;
const root = await mkdtemp(join(tmpdir(), 'compositor-configured-web-proof-'));
const project = join(root, 'project');
const report = { ok: false, mode: binary ? 'native' : 'source', checks: [], screenshots: [], errors: [] };
const modelRequests = [];
const chatRequest = 'Confirm the configured model\nconnection.';
const answer = 'Connected to the configured fixture model.';
const progressPrompt = 'Check the progress of the local fixture.';
const stopProgressPrompt = 'Stop the local fixture while it sends progress.';
const code = 'const ready = true;';
const literalHtml = '<span data-visual-probe>Literal markup</span>';
const scrollLines = Array.from({ length: 30 }, (_, index) => `Conversation checkpoint ${index + 1} preserves scroll position.`);
const finalParagraph = 'The configured reply is complete.';
const workflowName = 'project-review';
const childName = 'review-item';
const savedWorkflowName = 'saved-project-review';
const args = { item: 'sample task' };
const dependency = { name: childName, scope: 'project' };
const workflowAction = {
  type: 'workflow.startTemplate', scope: 'project', name: workflowName,
  args, dependencies: [dependency],
};
const parentSource = 'return await workflow("review-item", args);';
const childSource = [
  'const schema = {type:"object",properties:{review:{type:"string"}},required:["review"],additionalProperties:false};',
  'return await agent("CONFIGURED_WORKER_REVIEW " + args.item, {label:"Verify project input",schema});',
].join('\n');
const expected = { review: 'Reviewed the sample task.' };
const releaseStream = Promise.withResolvers();
const finishStream = Promise.withResolvers();
const waitingForAddress = /http:\/\/127\.0\.0\.1:\d+\/#[A-Za-z0-9_-]{43}/u;
const redact = text => text.replace(/(?:#|Bearer )[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gu, '[redacted]');
await mkdir(output, { recursive: true });

function modelEvent(response, delta, finishReason = null) {
  response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] })}\n\n`);
}

function toolDelta(id, name, args) {
  return { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}

const model = createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/session-probe') {
    const carriesCredential = request.headers.authorization || request.headers.cookie;
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end(carriesCredential ? 'Unexpected credential' : 'No credential received');
    return;
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404).end();
    return;
  }
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { model, messages, tools } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    assert.equal(model, 'configured-visual-fixture');
    const latest = messages.at(-1);
    const user = messages.findLast(message => message.role === 'user')?.content;
    let delta;
    let finishReason = 'stop';
    if (user === chatRequest && latest.role === 'user') {
      modelRequests.push('chat');
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      modelEvent(response, { content: 'Connected to ' });
      await releaseStream.promise;
      modelEvent(response, { content: [
        'the configured fixture model.', '**Configured project** with [reference](https://example.invalid/fixture).',
        `\`\`\`js\n${code}\n\`\`\``, literalHtml, '[Unsafe link](javascript:alert%281%29)', ...scrollLines,
      ].join('\n\n') });
      await finishStream.promise;
      modelEvent(response, { content: `\n\n${finalParagraph}` }, finishReason);
      response.end('data: [DONE]\n\n');
      return;
    } else if (typeof user === 'string' && user.includes(`CONFIGURED_WORKER_REVIEW ${args.item}`)) {
      modelRequests.push('worker');
      assert.ok(tools.some(tool => tool.function?.name === 'StructuredOutput'));
      delta = toolDelta('configured-worker-result', 'StructuredOutput', expected);
      finishReason = 'tool_calls';
    } else if (user === progressPrompt || user === stopProgressPrompt) {
      const runTool = (id, name) => toolDelta(id, 'mcp_call', { action: 'call', server: 'local', tool: name });
      if (latest.role === 'user') {
        delta = runTool('progress-first', user === stopProgressPrompt ? 'hold' : 'first');
      } else if (latest.tool_call_id === 'progress-first') {
        delta = toolDelta('progress-question', 'ask_questions', {
          title: 'Continue the fixture?', questions: [{ id: 'next', question: 'Choose the next step', options: ['Continue', 'Finish'] }],
        });
      } else if (latest.tool_call_id === 'progress-question') {
        delta = runTool('progress-resumed', 'resumed');
      } else {
        assert.equal(latest.tool_call_id, 'progress-resumed');
        delta = { content: 'The progress fixture completed.' };
      }
      finishReason = delta.tool_calls ? 'tool_calls' : 'stop';
    } else {
      throw Error('The configured model received an unexpected request.');
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    modelEvent(response, delta, finishReason);
    response.end('data: [DONE]\n\n');
  } catch (error) {
    report.errors.push(error.message);
    if (!response.headersSent) response.writeHead(500);
    response.end();
  }
});

async function startHost({ continuing = false } = {}) {
  const parameters = ['--serve', '--port', '0', '--cwd', project, ...(continuing ? ['--continue'] : [])];
  const child = spawn(binary ?? 'bun', binary ? parameters : [
    'packages/app/src/bin.ts', ...parameters, '--plugins', join(repository, 'plugins/workflows'),
    '--plugins', join(repository, 'plugins/mcp'),
  ], {
    cwd: repository, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH, HOME: join(root, 'home'), AGENT_HOME: join(root, 'home'),
      XDG_CONFIG_HOME: join(root, 'xdg'), LANG: process.env.LANG,
    },
  });
  const lines = createInterface({ input: child.stdout });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const done = once(child, 'close');
  const address = Promise.withResolvers();
  lines.on('line', line => {
    const url = line.match(waitingForAddress)?.[0];
    if (url) address.resolve(url);
  });
  const timeout = setTimeout(() => address.reject(Error('The configured host never printed its browser URL.')), 20_000);
  try {
    const url = await Promise.race([
      address.promise,
      done.then(([code]) => { throw Error(`The configured host exited (${code}). ${redact(stderr)}`); }),
    ]);
    return {
      url,
      base: new URL(url).origin,
      async stop() {
        child.kill('SIGTERM');
        await done;
      },
    };
  } catch (error) {
    child.kill('SIGTERM');
    await done.catch(() => {});
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function capture(page, name, fullPage = true) {
  await page.screenshot({ path: join(output, name), fullPage });
  report.screenshots.push(name);
}

let browser;
let host;
let page;
try {
  if (binary) {
    const hash = createHash('sha256');
    for await (const bytes of createReadStream(binary)) hash.update(bytes);
    report.executableSha256 = hash.digest('hex');
  }
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const templates = join(project, '.agent-compositor', 'workflow-templates');
  await mkdir(templates, { recursive: true });
  const mcpFixture = join(project, 'mcp-progress-fixture.cjs');
  await writeFile(mcpFixture, `const {createInterface}=require('node:readline');
const {existsSync}=require('node:fs');
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line);
  if(id===undefined)return;
  const send=message=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\\n');
  if(method==='initialize')return send({id,result:{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}});
  const resumed=params.name==='resumed';
  const message=resumed?'Checking the second item':'Indexing <span data-progress-probe>local</span> files';
  const progress=(value,message)=>send({method:'notifications/progress',params:{progressToken:params._meta.progressToken,progress:value,...(resumed?{}:{total:2}),message}});
  progress(resumed?3:1,message);
  if(params.name==='hold')return;
  let advanced=false;
  const timer=setInterval(()=>{
    if(!resumed&&!advanced&&existsSync('first.advance')){
      advanced=true;
      progress(2,'Indexed local files');
    }
    if(!existsSync(params.name+'.release'))return;
    clearInterval(timer);
    send({id,result:{content:[{type:'text',text:'Fixture tool returned'}]}});
  },25);
});`);
  await writeFile(join(project, '.agent-compositor', 'mcp.json'), JSON.stringify({
    mcpServers: { local: { command: process.execPath, args: [mcpFixture], cwd: project } },
  }));
  await writeFile(join(project, 'agent-compositor.json'), JSON.stringify({
    enabledPlugins: ['workflows', 'mcp'],
    providers: { default: { type: 'openai-compat', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, model: 'configured-visual-fixture' } },
    agent: { skills: false, projectContext: false, fileReferences: false },
    permissions: { rules: [{ tool: 'mcp_call', decision: 'allow' }] },
  }));
  await writeFile(join(templates, `${workflowName}.js`), parentSource);
  await writeFile(join(templates, `${childName}.js`), childSource);
  host = await startHost();
  browser = await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE } : {});
  const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
  page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.on('pageerror', error => report.errors.push(redact(error.message)));
  const button = name => page.getByRole('button', { name, exact: true });
  const conversation = page.getByRole('region', { name: 'Conversation', exact: true });
  const prompt = page.getByRole('textbox', { name: 'Message', exact: true });
  const traffic = [];
  const directStarts = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === host.base && /^\/(?:auth$|ag-ui(?:\/|$)|workflows(?:\/|$))/.test(url.pathname)) {
      traffic.push({ path: url.pathname, method: request.method(),
        authorized: request.headers().authorization === `Bearer ${new URL(host.url).hash.slice(1)}` });
    }
    if (url.pathname === '/ag-ui' && request.method() === 'POST') {
      const body = request.postDataJSON();
      const action = body.forwardedProps?.compositor?.action;
      if (action) directStarts.push({ action, messages: body.messages });
    }
  });
  const requestsFor = path => traffic.filter(request => request.path === path);
  const workerHistory = page.locator('#workflow-stage-detail .worker-attempt-history');
  const inspectWorkerHistory = async () => {
    await workerHistory.getByText('Attempt history', { exact: true }).click();
    const events = workerHistory.getByRole('list', { name: 'Attempt activity', exact: true });
    await events.getByText('StructuredOutput · completed', { exact: true }).waitFor();
    assert.ok(await events.getByText('StructuredOutput · started', { exact: true }).isVisible());
    assert.ok(await events.getByText('Model step 1', { exact: true }).isVisible());
  };

  await page.goto(host.base);
  await page.getByRole('alert').getByText('Open the full URL printed by compositor --serve in your terminal to connect.').waitFor();
  assert.ok(await button('Send').isDisabled());
  await page.goto(host.url);
  await page.getByText('Ready', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(requestsFor('/auth').length, 1);
  assert.ok(!requestsFor('/auth')[0].authorized);
  assert.equal(await page.getByRole('button', { name: /^Try / }).count(), 0);
  await page.getByRole('heading', { name: 'Compositor', exact: true }).waitFor();
  report.checks.push('The real CLI serves a configured UI after the printed browser URL authenticates and removes its fragment');
  await verifyClosedChatLayout(page);
  await capture(page, 'configured-chat-desktop.png');
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    mobile.on('pageerror', error => report.errors.push(redact(error.message)));
    await mobile.goto(host.url);
    await mobile.getByText('Ready', { exact: true }).waitFor();
    await verifyClosedChatLayout(mobile);
    await capture(mobile, 'configured-chat-mobile.png');
    await openWorkflows(mobile);
    await mobile.getByRole('heading', { name: 'Workflows', exact: true }).waitFor();
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await capture(mobile, 'configured-workflows-mobile.png');
    await closeWorkflows(mobile);
    await mobile.waitForFunction(() => document.activeElement?.id === 'workflow-toggle');
  } finally { await mobile.close(); }
  const draft = 'Draft retained while browsing Workflows.';
  await prompt.fill(draft);
  await openWorkflows(page);
  await page.keyboard.press('Escape');
  await page.locator('#workflow-drawer').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.id === 'workflow-toggle');
  assert.equal(await prompt.inputValue(), draft);
  report.checks.push('Chat opens with Workflows closed on desktop and mobile, and dismissing the modal restores focus');

  const [firstLine, secondLine] = chatRequest.split('\n');
  await prompt.fill(firstLine);
  await prompt.press('End');
  await prompt.press('Shift+Enter');
  await page.keyboard.insertText(secondLine);
  assert.equal(await prompt.inputValue(), chatRequest);
  assert.deepEqual(modelRequests, []);
  await prompt.press('Enter');
  await page.waitForFunction(() => document.querySelector('#conversation article[data-role="assistant"] p')?.textContent === 'Connected to ');
  assert.ok(await button('Send').isDisabled());
  releaseStream.resolve();
  await page.waitForFunction(line => {
    const panel = document.querySelector('#conversation');
    return panel.textContent.includes(line) && panel.scrollHeight - panel.clientHeight > 250;
  }, scrollLines.at(-1));
  await openWorkflows(page);
  await page.locator('#workflow-template').selectOption({ label: `${workflowName} · project · JavaScript` });
  await button('Start template').click();
  await page.getByText('Finish the active chat or workflow review before starting another workflow.', { exact: true }).waitFor();
  assert.deepEqual(directStarts, []);
  assert.deepEqual(modelRequests, ['chat']);
  await closeWorkflows(page);
  await conversation.hover();
  await page.mouse.wheel(0, -5000);
  const jump = page.locator('#jump-to-latest');
  await jump.waitFor({ state: 'visible' });
  finishStream.resolve();
  await conversation.getByText(finalParagraph, { exact: true }).waitFor();
  assert.ok(await conversation.evaluate(panel => panel.scrollHeight - panel.clientHeight - panel.scrollTop > 200),
    'Streaming new text preserves the reader’s scroll position');
  await capture(page, 'configured-chat-reading.png');
  await jump.click();
  await jump.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => {
    const panel = document.querySelector('#conversation');
    return panel.scrollHeight - panel.clientHeight - panel.scrollTop < 3;
  });
  await conversation.getByText(answer, { exact: true }).waitFor();
  await conversation.locator('strong').filter({ hasText: 'Configured project' }).waitFor();
  assert.equal(await conversation.getByRole('link', { name: 'reference', exact: true }).getAttribute('href'), 'https://example.invalid/fixture');
  assert.equal((await conversation.locator('pre code').textContent()).trim(), code);
  await conversation.getByText(literalHtml, { exact: true }).waitFor();
  assert.equal(await conversation.locator('[data-visual-probe], [href^="javascript:"]').count(), 0);
  await capture(page, 'configured-chat-streamed.png');
  report.checks.push('Main streams through official AG-UI using the model configured in the project');
  report.checks.push('Shift+Enter inserts a newline, Enter sends, Markdown renders safely, and Jump to latest restores the live position');

  await page.getByText('Complete', { exact: true }).waitFor();
  await prompt.fill(draft);
  const previousMessages = await conversation.locator('article').allTextContents();
  await openWorkflows(page);
  await page.locator('#workflow-template').selectOption({ label: `${workflowName} · project · JavaScript` });
  await page.locator('#workflow-template-args').fill(JSON.stringify(args));
  await page.getByText('Child workflows (optional)', { exact: true }).click();
  await page.getByRole('checkbox', { name: `${childName} · project`, exact: true }).check();
  const approval = page.getByRole('form', { name: 'Approve workflow_run?', exact: true });
  const parent = approval.getByRole('region', { name: 'JavaScript source', exact: true });
  const child = approval.getByRole('region', { name: `Dependency · project/${childName}`, exact: true });
  const runSelect = page.locator('#workflow-run');
  const startReview = async (action = workflowAction, requests = ['chat']) => {
    const count = directStarts.length;
    await button('Start template').click();
    await page.locator('#workflow-drawer').waitFor({ state: 'hidden' });
    await child.waitFor();
    assert.deepEqual(directStarts.slice(count), [{ action, messages: [] }]);
    assert.equal(await parent.textContent(), parentSource);
    assert.equal(await child.textContent(), childSource);
    assert.equal(await prompt.inputValue(), draft);
    assert.deepEqual(modelRequests, requests);
  };
  await startReview();
  assert.ok(requestsFor('/ag-ui/approval-document').some(request => request.authorized));
  await capture(page, 'configured-workflow-approval.png');
  await approval.getByRole('button', { name: 'Deny', exact: true }).click();
  await page.getByText('Workflow not approved', { exact: true }).waitFor();
  await approval.waitFor({ state: 'hidden' });
  await openWorkflows(page);
  assert.deepEqual(await runSelect.locator('option').allTextContents(), ['No runs yet']);
  await startReview();
  await button('Stop').click();
  await page.getByText('Workflow launch stopped', { exact: true }).waitFor();
  await approval.waitFor({ state: 'hidden' });
  await openWorkflows(page);
  assert.deepEqual(await runSelect.locator('option').allTextContents(), ['No runs yet']);
  report.checks.push('Direct launch waits for active chat, and denial and cancellation leave the draft, model traffic and workflow journal untouched');

  await startReview();
  await approval.getByRole('button', { name: 'Approve once', exact: true }).click();
  await page.getByText('Workflow started', { exact: true }).waitFor();
  assert.equal(await prompt.inputValue(), draft);
  assert.deepEqual(await conversation.locator('article').allTextContents(), previousMessages);
  await openWorkflows(page);
  await page.getByRole('region', { name: `Workflow: ${childName}`, exact: true })
    .getByRole('button', { name: /Verify project input/ }).click();
  const workflowOutput = page.locator('#workflow-output-json');
  await workflowOutput.filter({ hasText: expected.review }).waitFor();
  assert.deepEqual(JSON.parse(await workflowOutput.textContent()), expected);
  const startedRunId = await runSelect.inputValue();
  assert.match(startedRunId, /^[a-f0-9-]{36}$/);
  assert.ok(requestsFor('/ag-ui/workflows').some(request => request.authorized));
  assert.deepEqual(modelRequests, ['chat', 'worker']);
  await capture(page, 'configured-workflow-result.png');
  report.checks.push('Direct AG-UI launch reviews parent and child source, calls only the approved worker, and keeps the result separate from chat');

  assert.ok(!traffic.some(request => request.path.endsWith('/activity')));
  await inspectWorkerHistory();
  const activityRequests = traffic.filter(request => request.path.startsWith(`/workflows/${startedRunId}/workers/`) && request.path.endsWith('/activity'));
  assert.ok(activityRequests.length > 0 && activityRequests.every(request => request.method === 'GET' && request.authorized));
  await capture(page, 'configured-worker-attempt.png');
  await workerHistory.getByText('Attempt history', { exact: true }).click();

  await page.getByRole('checkbox', { name: 'Reuse results from the selected run', exact: true }).check();
  await startReview({ ...workflowAction, resumeFromRunId: startedRunId }, ['chat', 'worker']);
  await approval.getByRole('button', { name: 'Approve once', exact: true }).click();
  await page.getByText('Workflow started', { exact: true }).waitFor();
  assert.equal(await prompt.inputValue(), draft);
  await openWorkflows(page);
  await page.locator('#workflow-run-source-id').getByText(startedRunId, { exact: true }).waitFor();
  await page.getByText('completed · 1 resolved · 1 replayed · 1 from source run', { exact: true }).waitFor();
  await workflowOutput.filter({ hasText: expected.review }).waitFor();
  assert.deepEqual(JSON.parse(await workflowOutput.textContent()), expected);
  const revisedRunId = await runSelect.inputValue();
  assert.match(revisedRunId, /^[a-f0-9-]{36}$/);
  assert.notEqual(revisedRunId, startedRunId);
  assert.deepEqual(modelRequests, ['chat', 'worker']);
  await capture(page, 'configured-workflow-revision.png');
  report.checks.push('Direct launch links a new run to the selected source and reuses its unchanged worker without another model call');

  await writeFile(join(templates, `${workflowName}.js`), 'return "Changed on disk after approval";');
  await runSelect.selectOption(startedRunId);
  await page.locator('#workflow-run-source').waitFor({ state: 'hidden' });
  const saveTemplate = page.locator('#workflow-save');
  await saveTemplate.getByText('Save as template', { exact: true }).click();
  await saveTemplate.getByLabel('Name', { exact: true }).fill(savedWorkflowName);
  await saveTemplate.getByLabel('Scope', { exact: true }).selectOption('project');
  await capture(page, 'configured-workflow-save-template.png');
  const savePath = `/workflows/${startedRunId}/save-template`;
  const savedResponse = page.waitForResponse(response => new URL(response.url()).pathname === savePath);
  await saveTemplate.getByRole('button', { name: 'Save template', exact: true }).click();
  const saved = await savedResponse;
  assert.equal(saved.status(), 201);
  assert.deepEqual(await saved.json(), { template: { name: savedWorkflowName, scope: 'project', kind: 'javascript' } });
  await page.getByText(`Saved template ${savedWorkflowName}.`, { exact: true }).waitFor();
  assert.deepEqual(await readFile(join(templates, `${savedWorkflowName}.js`)), Buffer.from(parentSource));
  assert.ok(requestsFor(savePath).some(request => request.method === 'POST' && request.authorized));
  assert.deepEqual(modelRequests, ['chat', 'worker']);

  await page.reload();
  await conversation.getByText(answer, { exact: true }).waitFor();
  await openWorkflows(page);
  await runSelect.selectOption(revisedRunId);
  await page.locator('#workflow-run-source-id').getByText(startedRunId, { exact: true }).waitFor();
  await workflowOutput.filter({ hasText: expected.review }).waitFor();
  assert.equal(await runSelect.inputValue(), revisedRunId);
  assert.equal(requestsFor('/auth').length, 1);
  const reloadedTab = await context.newPage();
  try {
    await reloadedTab.goto(host.base);
    await reloadedTab.getByText('Open the full URL printed by compositor --serve in your terminal to connect.', { exact: true }).waitFor();
    await reloadedTab.goto(host.url);
    await reloadedTab.getByText(answer, { exact: true }).waitFor();
    assert.equal(new URL(reloadedTab.url()).hash, '');
  } finally {
    await reloadedTab.close();
  }
  await page.goto(`http://127.0.0.1:${model.address().port}/session-probe`);
  await page.getByText('No credential received', { exact: true }).waitFor();
  assert.ok(!await page.evaluate(() => sessionStorage.getItem('compositor.webAccessToken') !== null));
  await page.goto(host.base);
  await conversation.getByText(answer, { exact: true }).waitFor();
  assert.equal(requestsFor('/auth').length, 1);
  assert.ok((await context.cookies()).length === 0);
  const protectedPaths = ['/ag-ui/history', '/ag-ui/workflows', '/ag-ui/approval-document', '/workflows/templates'];
  for (const path of protectedPaths) {
    const observed = requestsFor(path);
    assert.ok(observed.length > 0 && observed.every(request => request.authorized), `${path} uses the expected bearer`);
  }
  const chatSegments = requestsFor('/ag-ui').filter(request => request.method === 'POST');
  assert.ok(chatSegments.length >= 3 && chatSegments.every(request => request.authorized));
  report.checks.push('Bearer authentication is limited to the active tab and origin, persists across reload, and leaves no cookie for a sibling port');

  await host.stop();
  host = await startHost({ continuing: true });
  await page.goto(host.url);
  await conversation.getByText(answer, { exact: true }).waitFor();
  await prompt.fill(draft);
  await openWorkflows(page);
  await runSelect.selectOption(revisedRunId);
  await page.locator('#workflow-run-source-id').getByText(startedRunId, { exact: true }).waitFor();
  await workflowOutput.filter({ hasText: expected.review }).waitFor();
  assert.deepEqual(JSON.parse(await workflowOutput.textContent()), expected);
  assert.equal(await runSelect.inputValue(), revisedRunId);
  await runSelect.selectOption(startedRunId);
  await workflowOutput.filter({ hasText: expected.review }).waitFor();
  assert.deepEqual(JSON.parse(await workflowOutput.textContent()), expected);
  await page.locator('#workflow-run-source').waitFor({ state: 'hidden' });
  await page.getByRole('region', { name: `Workflow: ${childName}`, exact: true })
    .getByRole('button', { name: /Verify project input/ }).click();
  await inspectWorkerHistory();
  report.checks.push('Worker attempts are fetched only in their authorized detail view and remain available after restarting the configured host');
  await capture(page, 'configured-web-resumed.png');
  report.checks.push('Composer history and workflow output reopen after a real CLI --continue');

  await page.locator('#workflow-template').selectOption({ label: `${savedWorkflowName} · project · JavaScript` });
  await page.locator('#workflow-template-args').fill(JSON.stringify(args));
  const children = page.getByText('Child workflows (optional)', { exact: true });
  const dependencyChoice = page.getByRole('checkbox', { name: `${childName} · project`, exact: true });
  if (!(await dependencyChoice.isVisible())) await children.click();
  await dependencyChoice.check();
  await startReview({ ...workflowAction, name: savedWorkflowName }, ['chat', 'worker']);
  await approval.getByRole('button', { name: 'Approve once', exact: true }).click();
  await page.getByText('Workflow started', { exact: true }).waitFor();
  await openWorkflows(page);
  await workflowOutput.filter({ hasText: expected.review }).waitFor();
  assert.deepEqual(JSON.parse(await workflowOutput.textContent()), expected);
  assert.ok(![startedRunId, revisedRunId].includes(await runSelect.inputValue()));
  assert.deepEqual(modelRequests, ['chat', 'worker', 'worker']);
  report.checks.push('Save as template copies the approved JavaScript source despite an on-disk edit and launches it after restart with a fresh approval');

  await closeWorkflows(page);
  await prompt.fill(progressPrompt);
  await prompt.press('Enter');
  const activity = conversation.getByRole('status').filter({ hasText: /^MCP · / });
  await activity.getByText('MCP · Indexing <span data-progress-probe>local</span> files · 1 / 2', { exact: true }).waitFor();
  assert.equal(await conversation.locator('[data-progress-probe]').count(), 0);
  await writeFile(join(project, 'first.advance'), '');
  await activity.getByText('MCP · Indexed local files · 2 / 2', { exact: true }).waitFor();
  await capture(page, 'configured-chat-tool-progress.png', false);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await activity.isVisible());
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await capture(page, 'configured-chat-tool-progress-mobile.png', false);
  await writeFile(join(project, 'first.release'), '');
  const questionnaire = page.getByRole('form', { name: 'Continue the fixture?', exact: true });
  await questionnaire.waitFor();
  assert.equal(await activity.count(), 0);
  await questionnaire.getByText('Continue', { exact: true }).click();
  await questionnaire.getByRole('button', { name: 'Send answers', exact: true }).click();
  await activity.getByText('MCP · Checking the second item · 3', { exact: true }).waitFor();
  await writeFile(join(project, 'resumed.release'), '');
  await conversation.getByText('The progress fixture completed.', { exact: true }).waitFor();
  await page.getByText('Complete', { exact: true }).waitFor();
  assert.equal(await activity.count(), 0);
  await prompt.fill(stopProgressPrompt);
  await prompt.press('Enter');
  await activity.waitFor();
  await button('Stop').click();
  await conversation.getByText('Reply stopped.', { exact: true }).waitFor();
  assert.equal(await activity.count(), 0);
  report.checks.push('Live stdio MCP progress renders as plain text, clears during an AG-UI interruption, resumes with fresh updates, and disappears on completion or Stop');
  report.ok = report.errors.length === 0;
} catch (error) {
  report.errors.push(redact(error.stack ?? String(error)));
  if (page && !page.isClosed()) await capture(page, 'failure.png').catch(() => {});
} finally {
  releaseStream.resolve();
  finishStream.resolve();
  await browser?.close();
  await host?.stop();
  if (model.listening) {
    model.closeAllConnections();
    await new Promise(resolve => model.close(resolve));
  }
  await rm(root, { recursive: true, force: true });
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  if (!report.ok) process.exitCode = 1;
  console.log(JSON.stringify(report, null, 2));
}
