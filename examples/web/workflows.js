import { createInteractionCard, readAgUiHost, requestWebHost, setComposerDraft, startSavedWorkflow, webHostInfo } from './demo.js';

const get = id => document.querySelector(`#${id}`);
const drawer = get('workflow-drawer');
const toggle = get('workflow-toggle');
const closeButton = get('workflow-close');
const runSelect = get('workflow-run');
const detail = get('workflow-detail');
const stageList = get('workflow-stages');
const stageDetail = get('workflow-stage-detail');
const stageOverview = document.createElement('div');
stageDetail.append(stageOverview);
const controls = get('workflow-controls');
const save = get('workflow-save');
const saveName = get('workflow-template-name');
const templateForm = get('workflow-templates');
const templateSelect = get('workflow-template');
const templateReuse = get('workflow-template-reuse');
const templateDependencies = get('workflow-template-dependencies');
const dependencyList = get('workflow-template-dependency-list');
const error = get('workflow-error');
const notice = get('workflow-notice');
const interactionArea = get('workflow-interactions');
const interactionCards = get('workflow-interaction-cards');
const interactionViews = new Map();

let run;
let runId;
let stageId;
let workerHistory;
let retryConfirmation;
let savingSupported = false;
let configuredProject = false;
let dependenciesSupported = false;
let directStartSupported = false;
let dependencyParent;
let templateRefresh;
let refreshPending = false;
let loading = false;
let changing = false;
let shownRuns = '';
let shownStages = '';
let shownControls = '';
let shownStageDetail = '';
let shownJavaScript = '';
let syncError = '';
// Undefined while discovering capabilities. Null selects the compatibility endpoints.
let workflowState;
let workflowWatch;

function openDrawer() {
  if (drawer.open) return;
  drawer.showModal();
  toggle.setAttribute('aria-expanded', 'true');
  closeButton.focus({ preventScroll: true });
  void refreshWorkerHistory();
}

function closeDrawer(focus = toggle) {
  if (!drawer.open) return;
  drawer.close();
  suspendWorkerHistory();
  focus.focus({ preventScroll: true });
}

function onBackdrop(event) {
  if (event.target !== drawer) return false;
  const { left, right, top, bottom } = drawer.getBoundingClientRect();
  return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
}

function showWorkerRequests(count = 0) {
  interactionArea.hidden = count === 0;
  toggle.toggleAttribute('data-pending', count > 0);
  if (count) toggle.title = count === 1 ? '1 worker request needs attention' : `${count} worker requests need attention`;
  else toggle.removeAttribute('title');
}

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function message(node, text) {
  node.textContent = text;
  node.hidden = !text;
}

function clearSyncError() {
  if (syncError && error.textContent === syncError) message(error, '');
  syncError = '';
}

async function request(path, method = 'GET', body, signal) {
  const response = await requestWebHost(`/workflows${path}`, {
    method, signal,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    throw Object.assign(Error(problem.error || `Workflow request failed (${response.status}).`), { status: response.status });
  }
  if (response.status !== 204) return response.json();
}

function action(label, handler) {
  const button = element('button', label);
  button.type = 'button';
  button.addEventListener('click', handler);
  return button;
}

function renderRuns(runs) {
  const signature = JSON.stringify(runs);
  if (signature !== shownRuns) {
    shownRuns = signature;
    runSelect.replaceChildren(...runs.map(item => {
      const option = element('option', `${item.title}${item.kind === 'javascript' ? ' · JavaScript' : ''} · ${item.status}`);
      option.value = item.id;
      return option;
    }));
    if (!runs.length) runSelect.replaceChildren(element('option', 'No runs yet'));
    runSelect.disabled = !runs.length;
  }
  if (!runs.some(item => item.id === runId)) selectRun(runs[0]?.id);
  if (runId) runSelect.value = runId;
  for (const id of interactionViews.keys()) {
    if (!runs.some(item => item.id === id && ['running', 'paused'].includes(item.status))) discardInteractions(id);
  }
}

function selectRun(id) {
  if (runId === id) return;
  runId = id;
  stageId = undefined;
  discardWorkerHistory();
  retryConfirmation = undefined;
  templateReuse.checked = false;
  save.open = false;
  saveName.value = '';
  get('workflow-log').open = false;
  get('workflow-log-text').scrollTop = 0;
  showWorkerRequests();
  interactionCards.replaceChildren();
}

function discardInteraction(view, requestId) {
  const card = view.cards.get(requestId);
  if (!card) return;
  view.cards.delete(requestId);
  card.controller.abort();
  card.widget.close();
}

function discardInteractions(id) {
  const view = interactionViews.get(id);
  if (view) {
    for (const requestId of view.cards.keys()) discardInteraction(view, requestId);
    interactionViews.delete(id);
  }
  if (id === runId) showWorkerRequests();
}

function renderInteractions(id, items) {
  let view = interactionViews.get(id);
  if (!view) {
    view = { node: element('div'), cards: new Map(), answered: new Set() };
    interactionViews.set(id, view);
  }
  const pending = new Set(items.map(item => item.requestId));
  for (const requestId of view.cards.keys()) if (!pending.has(requestId)) discardInteraction(view, requestId);
  for (const requestId of view.answered) if (!pending.has(requestId)) view.answered.delete(requestId);
  for (const item of items) {
    const { requestId } = item;
    if (view.cards.has(requestId) || view.answered.has(requestId)) continue;
    const path = `/${encodeURIComponent(id)}/interactions/${encodeURIComponent(requestId)}`;
    const controller = new AbortController();
    const widget = createInteractionCard(item, {
      headingLevel: 4,
      signal: controller.signal,
      async submitAnswer(answer) {
        try { await request(`${path}/answer`, 'POST', { answer }, controller.signal); }
        catch (error) { if (error.status !== 404) throw error; }
      },
      requestDocument: signal => requestWebHost(`/workflows${path}/document`, {
        method: 'POST', headers: { accept: 'text/plain' }, cache: 'no-store', redirect: 'error', signal,
      }),
      onSettled() {
        view.answered.add(requestId);
        discardInteraction(view, requestId);
        if (id === runId) showWorkerRequests(view.cards.size);
        if (!workflowState) void refresh();
      },
    });
    view.cards.set(requestId, { widget, controller });
    view.node.append(widget.card);
  }
  if (view.node.parentElement !== interactionCards) interactionCards.replaceChildren(view.node);
  showWorkerRequests(view.cards.size);
  for (const { widget } of view.cards.values()) widget.open();
}

async function refreshInteractions(next) {
  if (next.canInteract !== true) {
    discardInteractions(next.id);
    return;
  }
  try {
    const { interactions } = await request(`/${encodeURIComponent(next.id)}/interactions`);
    if (!changing && next.id === runId) renderInteractions(next.id, interactions);
  } catch (error) {
    if (next.id === runId) showWorkerRequests();
    if (error.status === 404) discardInteractions(next.id);
    else throw error;
  }
}

function renderRun(next) {
  run = next;
  renderTemplateRevision();
  renderTemplateSave();
  detail.hidden = !run;
  if (!run) {
    discardWorkerHistory();
    showWorkerRequests();
    return;
  }
  if (run.canInteract !== true) discardInteractions(run.id);
  const isJavaScript = run.kind === 'javascript';
  const staged = run.stages.filter(stage => ['completed', 'skipped'].includes(stage.status)).length;
  const active = run.stages.filter(stage => stage.status === 'running').length;
  const replayed = run.javascript?.replayed ?? 0;
  const source = isJavaScript ? run.resumedFromRunId : undefined;
  const inherited = source ? run.reusedStages ?? run.javascript?.inherited : undefined;
  get('workflow-run-status').textContent = isJavaScript
    ? `${run.status} · ${staged} resolved${active ? ` · ${active} active` : ''}${replayed ? ` · ${replayed} replayed` : ''}${inherited === undefined ? '' : ` · ${inherited} from source run`}`
    : `${run.status} · ${staged}/${run.total} stages resolved`;
  get('workflow-run-source').hidden = !source;
  get('workflow-run-source-id').textContent = source ?? '';
  get('workflow-stages-title').textContent = isJavaScript ? 'Workers' : 'Stages';
  const progress = get('workflow-progress');
  progress.hidden = isJavaScript;
  progress.max = Math.max(1, run.total);
  progress.value = staged;
  message(get('workflow-run-error'), run.error || '');
  get('workflow-run-owner').hidden = run.canControl !== false;
  renderControls();
  renderStages();
  renderStageDetail();
  renderJavaScript();
}

function renderControls() {
  const buttons = [];
  const isJavaScript = run.kind === 'javascript';
  if (run.canControl !== false) {
    if (run.status === 'running') buttons.push(['pause', isJavaScript ? 'Pause run' : 'Pause scheduling']);
    if (isJavaScript ? ['paused', 'stopped', 'failed'].includes(run.status)
      : ['paused', 'stopped'].includes(run.status) && !run.stages.some(stage => stage.status === 'failed')) {
      buttons.push(['resume', 'Resume run']);
    }
    if (['running', 'paused'].includes(run.status)) buttons.push(['stop', 'Stop run']);
  }
  const signature = JSON.stringify([run.id, buttons]);
  if (signature === shownControls) return;
  shownControls = signature;
  const id = run.id;
  controls.replaceChildren(...buttons.map(([type, label]) => action(label, () => {
    void change(`/${encodeURIComponent(id)}/${type}`);
  })));
}

function renderStages() {
  const stages = run.stages.map(({ id, title, phase, status, progress }) => ({
    id, title, phase, status,
    usage: status === 'running' && progress ? `${progress.tokens} tokens · ${progress.toolCalls} tool ${progress.toolCalls === 1 ? 'call' : 'calls'}` : undefined,
  }));
  const declared = run.kind === 'javascript' ? run.javascript?.phases ?? [] : [];
  const signature = JSON.stringify([run.kind, run.status, stageId, declared, stages]);
  if (signature === shownStages) return;
  shownStages = signature;
  const focusedStage = document.activeElement?.dataset.stageId;
  const phases = new Map(declared.map(phase => [phase, []]));
  const group = stage => {
    const phase = stage.phase || '';
    if (!phases.has(phase)) phases.set(phase, []);
    phases.get(phase).push(stage);
  };
  for (const stage of stages) if (stage.phase || run.kind !== 'javascript') group(stage);
  if (run.kind === 'javascript') for (const stage of stages) if (!stage.phase) group(stage);
  stageList.replaceChildren();
  if (!phases.size && run.kind === 'javascript') {
    const empty = element('p', run.status === 'completed' ? 'The script finished without worker calls.' : 'No worker calls yet.');
    empty.className = 'workflow-phase';
    stageList.append(empty);
  }
  let restoreFocus;
  for (const [index, [phase, items]] of [...phases].entries()) {
    let container = stageList;
    if (phase || phases.size > 1) {
      const heading = element('h4', phase || 'Unassigned');
      heading.className = 'workflow-phase';
      heading.id = `workflow-phase-${index}`;
      container = element('section');
      container.setAttribute('aria-labelledby', heading.id);
      container.append(heading);
      stageList.append(container);
    }
    if (!items.length) {
      const empty = element('p', 'No worker calls.');
      empty.className = 'workflow-phase-empty';
      container.append(empty);
      continue;
    }
    const list = element('ul');
    list.className = 'workflow-stage-list';
    for (const stage of items) {
      const row = element('li');
      const button = action(undefined, () => {
        stageId = stageId === stage.id ? undefined : stage.id;
        retryConfirmation = undefined;
        renderStages();
        renderStageDetail();
      });
      button.dataset.stageId = stage.id;
      button.setAttribute('aria-expanded', String(stage.id === stageId));
      button.setAttribute('aria-controls', 'workflow-stage-detail');
      const state = element('span', stage.status);
      state.className = 'stage-state';
      state.dataset.state = stage.status;
      const caption = element('span', stage.title || stage.id);
      if (stage.usage) {
        const usage = element('small', stage.usage);
        usage.className = 'stage-usage';
        caption.append(usage);
      }
      button.append(caption, state);
      row.append(button);
      list.append(row);
      if (stage.id === focusedStage) restoreFocus = button;
    }
    container.append(list);
  }
  restoreFocus?.focus({ preventScroll: true });
}

function renderWorkerWorktrees(worktrees) {
  const section = element('section');
  section.className = 'worker-worktrees';
  const heading = element('h5', worktrees.length === 1 ? 'Worktree' : 'Worktrees');
  heading.id = 'workflow-worker-worktrees';
  section.setAttribute('aria-labelledby', heading.id);
  const list = element('ul');
  for (const { status, cwd, branch } of worktrees) {
    const item = element('li');
    const state = element('p', { active: 'Active', removed: 'Removed', retained: 'Retained' }[status]);
    state.className = 'worktree-state';
    item.append(state);
    if (status !== 'removed') {
      const facts = element('dl');
      for (const [label, value] of [['Branch', branch], ['Path', cwd]]) {
        const detail = element('dd');
        detail.append(element('code', value));
        facts.append(element('dt', label), detail);
      }
      item.append(facts);
    }
    list.append(item);
  }
  section.append(heading, list);
  return section;
}

function workerEventText(event) {
  switch (event.kind) {
    case 'model': return `Model step ${event.step}`;
    case 'tool': return `${event.tool} · ${event.state}`;
    case 'input': return `${event.request === 'approval' ? 'Approval' : 'Question'} · ${event.state}`;
  }
}

function renderWorkerAttempt(history) {
  const { attempts, select, events, omitted, empty } = history;
  const attempt = attempts.find(entry => entry.attempt === history.selected) ?? attempts.at(-1);
  const signature = JSON.stringify(attempts.map(entry => [entry.attempt, entry.status]));
  if (signature !== history.optionSignature) {
    history.optionSignature = signature;
    select.replaceChildren(...attempts.map(entry => {
      const option = element('option', `Attempt ${entry.attempt} · ${entry.status}`);
      option.value = String(entry.attempt);
      return option;
    }));
  }
  select.parentElement.hidden = !attempt;
  if (attempt) select.value = String(attempt.attempt);
  const dropped = attempt?.dropped ?? 0;
  message(omitted, dropped ? `${dropped} earlier ${dropped === 1 ? 'event' : 'events'} omitted` : '');
  const captions = (attempt?.events ?? []).map(workerEventText).filter(Boolean);
  const eventSignature = JSON.stringify([attempt?.attempt, captions]);
  if (eventSignature !== history.eventSignature) {
    const switched = history.renderedAttempt !== attempt?.attempt;
    history.eventSignature = eventSignature;
    history.renderedAttempt = attempt?.attempt;
    events.replaceChildren(...captions.map(text => element('li', text)));
    if (switched) events.scrollTop = 0;
  }
  events.hidden = captions.length === 0;
  empty.hidden = captions.length > 0 || history.attempts.length === 0;
}

function suspendWorkerHistory() {
  const pending = workerHistory?.pending;
  if (!pending) return;
  workerHistory.pending = undefined;
  pending.abort();
}

function discardWorkerHistory() {
  suspendWorkerHistory();
  workerHistory?.disclosure.remove();
  workerHistory = undefined;
}

async function refreshWorkerHistory() {
  const history = workerHistory;
  if (!history || !drawer.open || !history.disclosure.open || history.pending || history.loaded === history.version) return;
  const version = history.version;
  const controller = new AbortController();
  history.pending = controller;
  const visible = () => workerHistory === history && !controller.signal.aborted && drawer.open && history.disclosure.open;
  history.retry.hidden = true;
  if (!history.attempts.length) message(history.feedback, 'Loading attempt history…');
  try {
    const { attempts } = await request(history.path, 'GET', undefined, controller.signal);
    if (!visible()) return;
    if (!Array.isArray(attempts)) throw Error('Invalid attempt history.');
    history.attempts = attempts;
    message(history.feedback, attempts.length ? '' : 'No recorded activity.');
    renderWorkerAttempt(history);
  } catch {
    if (!visible()) return;
    message(history.feedback, 'Could not load attempt history.');
    history.retry.hidden = false;
  } finally {
    if (history.pending === controller) {
      history.pending = undefined;
      if (visible()) history.loaded = version;
      if (history.version !== version) void refreshWorkerHistory();
    }
  }
}

function createWorkerHistory(path) {
  const disclosure = element('details');
  disclosure.className = 'worker-attempt-history';
  const summary = element('summary', 'Attempt history');
  const label = element('label', 'Attempt');
  const select = element('select');
  label.append(select);
  label.hidden = true;
  const feedback = element('p');
  feedback.setAttribute('role', 'status');
  feedback.hidden = true;
  const omitted = element('p');
  omitted.hidden = true;
  const empty = element('p', 'No recorded activity.');
  empty.hidden = true;
  const events = element('ol');
  events.setAttribute('aria-label', 'Attempt activity');
  events.tabIndex = 0;
  events.hidden = true;
  const history = { path, disclosure, select, feedback, omitted, empty, events, attempts: [] };
  const retry = action('Reload attempt history', () => {
    history.loaded = undefined;
    void refreshWorkerHistory();
  });
  retry.hidden = true;
  history.retry = retry;
  select.addEventListener('change', () => {
    history.selected = Number(select.value);
    renderWorkerAttempt(history);
  });
  disclosure.addEventListener('toggle', () => {
    if (workerHistory !== history) return;
    if (disclosure.open) void refreshWorkerHistory();
    else suspendWorkerHistory();
  });
  disclosure.append(summary, feedback, retry, label, omitted, empty, events);
  stageDetail.append(disclosure);
  return history;
}

function updateWorkerHistory(stage) {
  if (run.kind !== 'javascript' || typeof stage?.activityVersion !== 'string' || !stage.activityVersion) {
    discardWorkerHistory();
    return;
  }
  const path = `/${encodeURIComponent(run.id)}/workers/${encodeURIComponent(stage.id)}/activity`;
  if (workerHistory?.path !== path) {
    discardWorkerHistory();
    workerHistory = createWorkerHistory(path);
  }
  workerHistory.version = stage.activityVersion;
  void refreshWorkerHistory();
}

function renderStageDetail() {
  const stage = run.stages.find(item => item.id === stageId);
  stageDetail.hidden = !stage;
  updateWorkerHistory(stage);
  const workerControls = run.kind === 'javascript' && run.status === 'running' && run.canControlWorkers === true;
  const active = workerControls && stage?.status === 'running' && !stage.workerAction && typeof stage.canRetry === 'boolean' &&
    Number.isSafeInteger(stage.attempts) && stage.attempts > 0;
  const attemptKey = active ? JSON.stringify([run.id, stage.id, stage.attempts]) : undefined;
  if (retryConfirmation !== attemptKey || stage?.canRetry !== true) retryConfirmation = undefined;
  const confirming = retryConfirmation !== undefined;
  const signature = JSON.stringify([run.id, run.status, run.canControl, workerControls, stage, confirming]);
  if (!stage || signature === shownStageDetail) return;
  shownStageDetail = signature;
  const focusedAction = stageDetail.contains(document.activeElement) ? document.activeElement.dataset.workerAction : undefined;
  const currentTool = stage.status === 'running' ? stage.progress?.currentTool : undefined;
  const lastTool = stage.progress?.lastTool;
  const repeatsLastTool = lastTool && stage.activity === `${lastTool.name} · ${lastTool.ok ? 'done' : 'failed'}`;
  const facts = element('dl');
  for (const [label, value] of [
    ['Status', stage.status], ['Attempts', stage.attempts ?? 0],
    ['Agent type', stage.agentType],
    ['Profile', stage.profile ?? (run.kind === 'javascript' ? 'workflow default' : undefined)],
    ['Reasoning effort', stage.reasoningEffort],
    ['Isolation', stage.isolation === 'worktree' ? 'Git worktree' : undefined],
    ['Tokens used', stage.progress?.tokens],
    ['Tool calls', stage.progress?.toolCalls],
    ['Current tool', currentTool],
    ['Last tool', lastTool && `${lastTool.name} · ${lastTool.ok ? 'succeeded' : 'failed'}`],
    ['Accounted tokens', stage.tokens],
    ['Depends on', stage.dependsOn?.map(id => run.stages.find(item => item.id === id)?.title || id).join(', ')],
    [stage.status === 'running' ? 'Activity' : 'Last activity', currentTool || repeatsLastTool ? undefined : stage.activity],
    ['Reused from', stage.reusedFromRunId],
  ]) {
    if (value === undefined || value === '') continue;
    facts.append(element('dt', label), element('dd', value));
  }
  stageOverview.replaceChildren(element('h4', stage.title || stage.id), facts);
  if (stage.isolation === 'worktree' && stage.worktrees?.length) stageOverview.append(renderWorkerWorktrees(stage.worktrees));
  if (stage.error) stageOverview.append(element('pre', stage.error));
  if (stage.output) stageOverview.append(element('pre', stage.output));
  if (run.kind === 'javascript' && run.status === 'running' && stage.workerAction) {
    const progress = element('p', stage.workerAction === 'retry' ? 'Retrying worker…' : 'Skipping worker…');
    progress.setAttribute('role', 'status');
    stageOverview.append(progress);
  } else if (active) {
    const path = `/${encodeURIComponent(run.id)}/workers/${encodeURIComponent(stage.id)}`;
    const attempt = stage.attempts;
    const sendAction = kind => {
      retryConfirmation = undefined;
      void change(`${path}/${kind}`, { attempt });
    };
    const choices = element('div');
    choices.className = 'workflow-controls';
    const buttonFor = (key, label, handler) => {
      const button = action(label, handler);
      button.dataset.workerAction = key;
      choices.append(button);
    };
    if (confirming) {
      const warning = element('p', 'Retry starts a new attempt and may repeat actions already taken.');
      warning.className = 'worker-retry-confirmation';
      stageOverview.append(warning);
      buttonFor('cancel', 'Cancel', () => {
        retryConfirmation = undefined;
        renderStageDetail();
        stageDetail.querySelector('[data-worker-action="retry"]')?.focus({ preventScroll: true });
      });
      buttonFor('confirm', 'Confirm retry', () => sendAction('retry'));
    } else {
      if (stage.canRetry === true) buttonFor('retry', 'Retry worker', () => {
        retryConfirmation = attemptKey;
        renderStageDetail();
        stageDetail.querySelector('[data-worker-action="cancel"]')?.focus({ preventScroll: true });
      });
      buttonFor('skip', 'Skip worker', () => sendAction('skip'));
    }
    stageOverview.append(choices);
  }
  if (run.kind !== 'javascript' && run.canControl !== false && ['failed', 'stopped'].includes(stage.status) && run.status !== 'running') {
    const id = run.id;
    stageOverview.append(action('Retry stage', () => {
      void change(`/${encodeURIComponent(id)}/retry`, { stageId: stage.id });
    }));
  }
  if (focusedAction) {
    const nextFocus = stageDetail.querySelector(`[data-worker-action="${focusedAction}"]`) ?? stageList.querySelector('[aria-expanded="true"]');
    nextFocus?.focus({ preventScroll: true });
  }
}

function renderJavaScript() {
  const javascript = run.kind === 'javascript' ? run.javascript : undefined;
  const signature = JSON.stringify([run.id, javascript]);
  if (signature === shownJavaScript) return;
  shownJavaScript = signature;
  const output = javascript?.output;
  get('workflow-output').hidden = output === undefined;
  get('workflow-output-json').textContent = output === undefined ? '' : JSON.stringify(output, null, 2);
  const logs = javascript?.logs ?? [];
  const log = get('workflow-log');
  const text = get('workflow-log-text');
  log.hidden = !logs.length;
  const contents = logs.join('\n');
  if (text.textContent !== contents) {
    const following = log.open && text.scrollHeight - text.scrollTop - text.clientHeight <= 2;
    text.textContent = contents;
    if (following) text.scrollTop = text.scrollHeight;
  }
}

function refresh() {
  if (workflowState) return restartWorkflowWatch();
  if (workflowState === null) return refreshRest();
}

async function refreshRest() {
  if (loading || changing) {
    refreshPending = true;
    return;
  }
  loading = true;
  let requested;
  try {
    const { runs } = await request('');
    if (changing) return;
    renderRuns(runs);
    if (!runId) renderRun(undefined);
    else {
      requested = runId;
      const { run: next } = await request(`/${encodeURIComponent(requested)}`);
      if (!changing && requested === runId) {
        renderRun(next);
        await refreshInteractions(next);
      }
    }
    clearSyncError();
  } catch (failure) {
    if ((requested === undefined || requested === runId) && !changing) {
      syncError = failure.message;
      message(error, syncError);
    }
  } finally {
    loading = false;
    if (!changing && refreshPending) {
      refreshPending = false;
      void refresh();
    }
  }
}

function restartWorkflowWatch() {
  const previous = workflowWatch;
  previous?.controller.abort();
  const controller = new AbortController();
  workflowWatch = { controller, done: watchWorkflows(runId, controller, previous?.done) };
}

function waitForRetry(ms, signal) {
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function watchWorkflows(selected, controller, previous) {
  await previous;
  const { signal } = controller;
  let retryMs = 500;
  let rediscover = false;
  while (!signal.aborted) {
    try {
      if (rediscover) {
        const info = await readAgUiHost(signal);
        if (info?.features?.workflowState !== true) throw Error('Workflow state is unavailable.');
        workflowState.threadId = info.threadId;
      }
      signal.throwIfAborted();
      const agent = new workflowState.HttpAgent({ url: '/ag-ui/workflows', threadId: workflowState.threadId, fetch: requestWebHost });
      let finished = false;
      let received = false;
      await agent.runAgent({
        abortController: controller,
        runId: crypto.randomUUID(),
        forwardedProps: { compositor: selected ? { workflowId: selected } : {} },
      }, {
        onStateSnapshotEvent({ event }) {
          if (signal.aborted) return;
          const snapshot = event.snapshot;
          if (!Array.isArray(snapshot?.runs)) throw Error('Invalid workflow state.');
          received = true;
          clearSyncError();
          if (changing) return;
          renderRuns(snapshot.runs);
          if (runId !== selected) {
            renderRun(undefined);
            restartWorkflowWatch();
            return;
          }
          const next = snapshot.run?.id === selected ? snapshot.run : undefined;
          renderRun(next);
          if (next?.canInteract === true && Array.isArray(snapshot.interactions)) renderInteractions(next.id, snapshot.interactions);
        },
        onRunFinishedEvent() { finished = true; },
      });
      if (!received || !finished) throw Error('Workflow state disconnected.');
      rediscover = false;
      retryMs = 500;
    } catch {
      if (signal.aborted) return;
      syncError = 'Workflow updates disconnected. Reconnecting…';
      if (!changing) message(error, syncError);
      await waitForRetry(retryMs, signal);
      retryMs = Math.min(retryMs * 2, 8000);
      rediscover = true;
    }
  }
}

async function connectWorkflows() {
  const info = await webHostInfo;
  if (info === null || (info?.features?.configuredProject === true && info.features.workflowState === false)) return;
  configuredProject = info?.features?.configuredProject === true;
  get('workflows').hidden = false;
  toggle.hidden = false;
  dependenciesSupported = info?.features?.workflowDependencies === true;
  directStartSupported = info?.features?.workflowDirectStart === true;
  renderTemplateInput();
  void refreshTemplates();
  if (info?.features?.workflowState === true) {
    try {
      const { HttpAgent } = await import('./ag-ui-client.js');
      workflowState = { HttpAgent, threadId: info.threadId };
      restartWorkflowWatch();
    } catch {
      message(error, 'Could not load AG-UI workflow updates.');
    }
    return;
  }
  workflowState = null;
  void refresh();
  setInterval(() => { if (!document.hidden) void refresh(); }, 1500);
}

function renderTemplateInput() {
  const selected = templateSelect.selectedOptions[0];
  const javascript = selected?.dataset.kind === 'javascript';
  const description = get('workflow-template-description');
  const usage = get('workflow-template-usage');
  description.textContent = selected?.dataset.description ?? '';
  usage.textContent = selected?.dataset.whenToUse ?? '';
  description.hidden = !description.textContent;
  usage.hidden = !usage.textContent;
  get('workflow-template-graph-input').hidden = javascript;
  get('workflow-template-javascript-input').hidden = !javascript;
  get('workflow-template-start').textContent = javascript && !directStartSupported ? 'Open in chat' : 'Start template';
  renderTemplateRevision();
  renderTemplateDependencies();
}

function renderTemplateDependencies() {
  const selected = templateSelect.selectedOptions[0];
  const parent = dependenciesSupported && selected?.dataset.kind === 'javascript'
    ? `${selected.dataset.scope}/${selected.value}` : undefined;
  const kept = parent === dependencyParent ? new Set([...dependencyList.querySelectorAll('input:checked')].map(input => input.value)) : new Set();
  if (parent !== dependencyParent) templateDependencies.open = false;
  dependencyParent = parent;
  const candidates = parent ? [...templateSelect.options].filter(option => option !== selected && option.dataset.kind === 'javascript') : [];
  templateDependencies.hidden = candidates.length === 0;
  const checks = [];
  dependencyList.replaceChildren(...candidates.map(option => {
    const input = element('input');
    const { scope } = option.dataset;
    const name = option.value;
    input.type = 'checkbox';
    input.value = `${scope}/${name}`;
    input.dataset.name = name;
    input.dataset.scope = scope;
    input.checked = kept.has(input.value);
    input.addEventListener('change', () => {
      if (input.checked) for (const other of checks) if (other !== input && other.dataset.name === name) other.checked = false;
    });
    checks.push(input);
    const label = element('label');
    label.append(input, `${name} · ${scope}`);
    return label;
  }));
}

function renderTemplateRevision() {
  const available = templateSelect.selectedOptions[0]?.dataset.kind === 'javascript' && run?.canRevise === true;
  get('workflow-template-revision').hidden = !available;
  if (!available) templateReuse.checked = false;
}

function renderTemplateSave() {
  const javascript = run?.kind === 'javascript';
  const available = savingSupported && run && (javascript ? run.canSaveTemplate === true : run.canSaveTemplate !== false);
  save.hidden = !available;
  if (!available) save.open = false;
  get('workflow-save-script-help').hidden = !javascript;
}

async function refreshTemplates() {
  templateRefresh?.abort();
  const controller = new AbortController();
  templateRefresh = controller;
  try {
    const { templates } = await request('/templates', 'GET', undefined, controller.signal);
    if (controller.signal.aborted) return;
    const selected = templateSelect.selectedOptions[0];
    templateSelect.replaceChildren(...templates.map(({ name, scope, kind, title, description, whenToUse }) => {
      const suffix = kind === 'javascript' ? ' · JavaScript' : '';
      const label = title && title !== name ? `${title} · ${scope}/${name}` : `${name} · ${scope}${suffix}`;
      const option = element('option', label);
      option.value = name;
      option.dataset.scope = scope;
      if (kind === 'javascript') option.dataset.kind = kind;
      if (description) option.dataset.description = description;
      if (whenToUse) option.dataset.whenToUse = whenToUse;
      return option;
    }));
    const index = [...templateSelect.options].findIndex(option => selected && option.value === selected.value &&
      option.dataset.scope === selected.dataset.scope && option.dataset.kind === selected.dataset.kind);
    if (index >= 0) templateSelect.selectedIndex = index;
    renderTemplateInput();
    savingSupported = true;
    templateForm.hidden = false;
    get('workflow-templates-empty').hidden = Boolean(templates.length);
    get('workflow-template-controls').hidden = !templates.length;
    renderTemplateSave();
  } catch (failure) {
    if (!controller.signal.aborted && failure.status !== 503) message(error, failure.message);
  } finally {
    if (templateRefresh === controller) templateRefresh = undefined;
  }
}

async function change(path, body, after) {
  if (changing) return;
  changing = true;
  message(error, '');
  message(notice, '');
  const disable = [...get('workflows').querySelectorAll('button, select, input, textarea')]
    .filter(input => !input.disabled && input !== closeButton && !interactionArea.contains(input));
  for (const control of disable) control.disabled = true;
  try {
    const result = await request(path, 'POST', body);
    if (result.run) {
      const previous = runId;
      selectRun(result.run.id);
      if (!workflowState) renderRun(result.run);
      else if (previous !== runId) renderRun(undefined);
    }
    await after?.(result);
  } catch (failure) {
    message(error, failure.message);
  } finally {
    for (const control of disable) control.disabled = false;
    changing = false;
    refreshPending = false;
    void refresh();
  }
}

let pressedBackdrop = false;
toggle.addEventListener('click', openDrawer);
closeButton.addEventListener('click', () => closeDrawer());
drawer.addEventListener('pointerdown', event => { pressedBackdrop = event.button === 0 && onBackdrop(event); });
drawer.addEventListener('pointercancel', () => { pressedBackdrop = false; });
drawer.addEventListener('click', event => {
  if (pressedBackdrop && onBackdrop(event)) closeDrawer();
  pressedBackdrop = false;
});
drawer.addEventListener('close', () => {
  if (drawer.open) return;
  suspendWorkerHistory();
  pressedBackdrop = false;
  toggle.setAttribute('aria-expanded', 'false');
  if (document.activeElement === document.body || drawer.contains(document.activeElement)) toggle.focus({ preventScroll: true });
});

get('workflow-refresh').addEventListener('click', () => {
  message(error, '');
  void refresh();
  void refreshTemplates();
});
runSelect.addEventListener('change', () => {
  selectRun(runSelect.value);
  renderRun(undefined);
  void refresh();
});
get('workflow-save-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!run || run.id !== runId || save.hidden || !save.open) return;
  const name = saveName.value;
  const scope = get('workflow-template-scope').value;
  const restoreFocus = save.contains(document.activeElement);
  void change(`/${encodeURIComponent(run.id)}/save-template`, { name, scope }, async ({ template }) => {
    save.open = false;
    saveName.value = '';
    message(notice, `Saved template ${template?.name ?? name}.`);
    await refreshTemplates();
    if (restoreFocus && drawer.open && !save.hidden) save.querySelector('summary')?.focus({ preventScroll: true });
  });
});
templateSelect.addEventListener('change', renderTemplateInput);

async function startJavaScriptTemplate(settings) {
  try {
    const id = await startSavedWorkflow(settings, closeDrawer);
    if (!id) return;
    selectRun(id);
    renderRun(undefined);
    message(notice, `Started ${settings.name}.`);
    void refresh();
  } catch (failure) {
    openDrawer();
    message(error, failure.message);
    error.tabIndex = -1;
    error.focus({ preventScroll: true });
  }
}

templateForm.addEventListener('submit', event => {
  event.preventDefault();
  const template = templateSelect.selectedOptions[0];
  if (!template) return;
  if (template.dataset.kind === 'javascript') {
    message(error, '');
    message(notice, '');
    const args = get('workflow-template-args');
    const json = args.value.trim();
    let input;
    if (json) {
      try { input = JSON.parse(json); }
      catch {
        message(error, 'Enter valid JSON arguments.');
        args.focus();
        return;
      }
    }
    const source = run?.canRevise === true && templateReuse.checked ? run.id : undefined;
    const dependencies = [...dependencyList.querySelectorAll('input:checked')].map(({ dataset }) => ({ name: dataset.name, scope: dataset.scope }));
    const { scope } = template.dataset;
    const settings = {
      scope, name: template.value,
      ...(json ? { args: input } : {}), ...(dependencies.length ? { dependencies } : {}),
      ...(source ? { resumeFromRunId: source } : {}),
    };
    if (directStartSupported) {
      void startJavaScriptTemplate(settings);
      return;
    }
    const prompt = get('prompt');
    const dependencyLine = dependencies.length ? `\nWorkflow dependencies: ${JSON.stringify(dependencies)}` : '';
    const text = configuredProject
      ? `Start the saved JavaScript workflow by calling workflow_run with these arguments.\n${JSON.stringify({
        action: 'start', language: 'javascript', completion: 'none', ...settings,
      }, null, 2)}`
      : `Start saved JavaScript workflow ${scope}/${template.value}${source ? ` from ${source}` : ''}${dependencyLine}${json ? `\n${json}` : ''}`;
    if (prompt.value.trim() && prompt.value !== text) {
      message(error, 'Send or clear the existing chat draft before opening this workflow.');
      error.tabIndex = -1;
      error.focus();
      return;
    }
    setComposerDraft(text);
    closeDrawer(prompt);
    return;
  }
  const input = get('workflow-template-input').value.trim();
  void change(`/templates/${encodeURIComponent(template.value)}/start`, { scope: template.dataset.scope, ...(input ? { input } : {}) });
});

void connectWorkflows();
