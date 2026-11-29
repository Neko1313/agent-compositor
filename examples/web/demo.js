const form = document.querySelector('#composer');
const prompt = document.querySelector('#prompt');
const conversation = document.querySelector('#conversation');
const chatSurface = document.querySelector('#chat-surface');
const empty = document.querySelector('#empty');
const jumpToLatest = document.querySelector('#jump-to-latest');
const status = document.querySelector('#status');
const hostError = document.querySelector('#host-error');
const send = document.querySelector('#send');
const stop = document.querySelector('#stop');
const interactions = document.querySelector('#interactions');
const pending = new Map();
let active;
let accessToken;
let lexMarkdown;
let composerRevision=0;
const browserClient = () => import('./ag-ui-client.js');
const markdownReady = browserClient().then(module => { lexMarkdown = module.lexMarkdown; }).catch(() => {});
const signInInstruction = 'Open the full URL printed by compositor --serve in your terminal to connect.';
const accessTokenFormat = /^[A-Za-z0-9_-]{43}$/;
const webSessionKey = 'compositor.webAccessToken';

function readWebSession() {
  try { return sessionStorage.getItem(webSessionKey); }
  catch { return null; }
}

function storeWebSession(token) {
  try {
    if (token) sessionStorage.setItem(webSessionKey, token);
    else sessionStorage.removeItem(webSessionKey);
  } catch { /* The connection can continue in this page when storage is unavailable. */ }
}

export async function requestWebHost(url, init = {}) {
  const target = new URL(url, location.origin);
  if (target.origin !== location.origin) throw Error('The Compositor host must be on this origin.');
  const token = accessToken;
  if (!token) return fetch(target, init);
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${token}`);
  const response = await fetch(target, { ...init, headers, credentials: 'omit', redirect: 'error' });
  if (response.status === 401 && accessToken === token) {
    accessToken = undefined;
    storeWebSession(undefined);
  }
  return response;
}

export async function readAgUiHost(signal) {
  const response = await requestWebHost('/ag-ui', { headers: { accept: 'application/json' }, cache: 'no-store', signal });
  if (response.status === 401) throw Object.assign(Error(signInInstruction), { status: 401 });
  if (response.status === 404 || response.status === 405) return;
  if (!response.ok) throw Error('Host discovery failed.');
  const info = await response.json();
  if (info?.protocol === 'ag-ui' && typeof info.threadId === 'string' && info.threadId) return info;
  throw Error('Invalid host discovery response.');
}

async function initializeWebHost() {
  const token = location.hash.slice(1);
  if (accessTokenFormat.test(token)) {
    history.replaceState(history.state, '', location.pathname + location.search);
    const authentication = await fetch('/auth', {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: token,
      cache: 'no-store', credentials: 'omit', redirect: 'error',
    });
    if (!authentication.ok) throw Error(signInInstruction);
    accessToken = token;
    storeWebSession(token);
    return readAgUiHost();
  }
  try {
    return await readAgUiHost();
  } catch (error) {
    const stored = readWebSession();
    if (error.status !== 401 || !stored || !accessTokenFormat.test(stored)) throw error;
    accessToken = stored;
    return readAgUiHost();
  }
}

addEventListener('hashchange', () => {
  if (accessTokenFormat.test(location.hash.slice(1))) location.reload();
});

export const webHostInfo = initializeWebHost().catch(error => {
  status.textContent = 'Disconnected';
  hostError.textContent = error.message === signInInstruction ? signInInstruction : 'Could not connect to the Compositor host.';
  hostError.hidden = false;
  return null;
});

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

const taskStatuses = new Map([
  ['running', 'Running'], ['stopping', 'Stopping'], ['completed', 'Completed'], ['failed', 'Failed'], ['stopped', 'Stopped'],
]);

function readBackgroundTask(task) {
  if (!task || typeof task.id !== 'string' || !task.id || typeof task.label !== 'string' || !taskStatuses.has(task.status)) {
    throw Error('Invalid task summary.');
  }
  return task;
}

function createTaskMonitor(showResults, showContinuation) {
  const toggle = document.querySelector('#task-toggle');
  const panel = document.querySelector('#task-monitor');
  const count = document.querySelector('#task-active-count');
  const list = document.querySelector('#task-list');
  const loadError = document.querySelector('#task-load-error');
  const stopError = document.querySelector('#task-stop-error');
  const rows = new Map();
  const stopping = new Set();
  let current = new Map();
  let loading;
  let timer;
  let review;
  let result;
  let followupDraft;

  function closeResult() {
    if (!result) return;
    result.controller.abort();
    result.node.remove();
    result.button.setAttribute('aria-expanded', 'false');
    result = undefined;
  }

  async function openResult(task, button, entry) {
    if (result?.id === task.id) { closeResult(); return; }
    closeResult();
    closeReview();
    const controller = new AbortController();
    const node = element('section');
    node.className = 'task-result';
    node.setAttribute('aria-label', `Task result: ${task.label}`);
    const feedback = element('div', 'Loading result…');
    feedback.setAttribute('role', 'status');
    node.append(feedback);
    entry.append(node);
    button.setAttribute('aria-expanded', 'true');
    result = { id: task.id, button, controller, node };
    try {
      const response = await requestWebHost(`/ag-ui/tasks/${encodeURIComponent(task.id)}`, {
        cache: 'no-store', signal: controller.signal,
      });
      if (!response.ok) throw Error('Could not load task result.');
      const detail = readBackgroundTask((await response.json()).task);
      if (detail.id !== task.id || detail.status !== task.status) throw Error('Unexpected task result.');
      if (controller.signal.aborted) return;
      if (detail.status === 'completed') {
        const output = typeof detail.output === 'string' ? detail.output : '';
        if (output.trim()) node.append(element('pre', output));
        feedback.textContent = Number.isSafeInteger(detail.tokens) && detail.tokens >= 0 ? `${detail.tokens.toLocaleString()} tokens` : '';
        if (!output.trim()) feedback.textContent = [feedback.textContent, 'No output.'].filter(Boolean).join(' · ');
      } else {
        feedback.textContent = typeof detail.error === 'string' && detail.error ? detail.error : 'No result was recorded.';
      }
      if (showContinuation && current.get(task.id)?.resumable === true) addFollowupForm(task, button, entry, node);
    } catch {
      if (!controller.signal.aborted) feedback.textContent = 'Could not load the result. Reopen it to retry.';
    }
  }

  function addFollowupForm(task, button, entry, node) {
    const followup = element('form');
    followup.className = 'task-followup';
    const label = element('label', 'Follow-up instructions');
    const instructions = element('textarea');
    instructions.rows = 3;
    instructions.required = true;
    instructions.maxLength = 32_000;
    const submit = element('button', 'Continue task');
    submit.type = 'submit';
    const error = element('p');
    error.setAttribute('role', 'alert');
    const draft = followupDraft?.id === task.id ? followupDraft : undefined;
    instructions.value = draft?.text ?? '';
    error.textContent = draft?.error ?? '';
    error.hidden = !error.textContent;
    label.append(instructions);
    followup.append(label, error, submit);
    node.append(followup);
    if (draft?.error) instructions.focus({ preventScroll: true });
    instructions.addEventListener('input', () => { followupDraft = { id: task.id, text: instructions.value }; });
    followup.addEventListener('submit', async event => {
      event.preventDefault();
      const text = instructions.value.trim();
      if (!text || submit.disabled) return;
      submit.disabled = true;
      error.hidden = true;
      try {
        await startTaskContinuation(task.id, text, () => panel.hidePopover());
        if (followupDraft?.id === task.id) followupDraft = undefined;
      } catch (failure) {
        followupDraft = { id: task.id, text, error: failure.message };
        if (followup.isConnected) {
          error.textContent = failure.message;
          error.hidden = false;
        } else if (current.get(task.id)?.resumable === true) {
          if (!panel.matches(':popover-open')) panel.showPopover();
          void openResult(current.get(task.id), button, entry);
        }
      } finally { submit.disabled = false; }
    });
  }

  function closeReview(restoreFocus = false) {
    if (!review) return;
    const { id, node, controller, button } = review;
    review = undefined;
    controller.abort();
    node.remove();
    button.setAttribute('aria-expanded', 'false');
    const pending = current.get(id)?.pending ?? 0;
    button.textContent = `Review requests (${pending})`;
    button.hidden = !pending || current.get(id)?.status !== 'running';
    if (restoreFocus && !button.hidden) button.focus();
  }

  async function refreshReview() {
    const view = review;
    if (!view || view.loading) return;
    view.loading = true;
    const { id, controller, cards, node, feedback } = view;
    const path = `/ag-ui/tasks/${encodeURIComponent(id)}/interactions`;
    try {
      const response = await requestWebHost(path, { cache: 'no-store', signal: controller.signal });
      if (response.status === 404 && review === view) { closeReview(true); return; }
      if (!response.ok) throw Error('Could not load task requests.');
      const { interactions } = await response.json();
      if (review !== view) return;
      const pending = new Set(interactions.map(item => item.requestId));
      feedback.textContent = pending.size ? '' : 'No pending requests.';
      for (const [key, entry] of cards) {
        if (pending.has(key)) continue;
        entry.controller.abort();
        entry.widget.card.remove();
        cards.delete(key);
      }
      for (const key of view.answered) if (!pending.has(key)) view.answered.delete(key);
      for (const item of interactions) {
        const key = item.requestId;
        if (cards.has(key) || view.answered.has(key)) continue;
        const entry = new AbortController();
        const signal = AbortSignal.any([controller.signal, entry.signal]);
        const url = `${path}/${encodeURIComponent(key)}`;
        const widget = createInteractionCard(item, {
          signal, headingLevel: 3,
          async submitAnswer(answer) {
            const response = await requestWebHost(`${url}/answer`, {
              method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ answer }), signal,
            });
            if (!response.ok && response.status !== 404) throw Error('Could not submit this answer.');
          },
          requestDocument: signal => requestWebHost(`${url}/document`, { method: 'POST', cache: 'no-store', signal }),
          onSettled() {
            view.answered.add(key);
            entry.abort();
            widget.card.remove();
            cards.delete(key);
            void refresh();
          },
        });
        cards.set(key, { controller: entry, widget });
        node.append(widget.card);
        widget.open(view.focus);
        view.focus = false;
      }
    } catch {
      if (review === view) feedback.textContent = 'Could not load task requests.';
    } finally { view.loading = false; }
  }

  function render() {
    let activeCount = 0;
    for (const task of current.values()) {
      if (task.status === 'running' || task.status === 'stopping') activeCount++;
      let row = rows.get(task.id);
      if (!row) {
        const entry = element('li');
        const detail = element('div');
        const label = element('strong');
        label.className = 'task-label';
        const status = element('span');
        status.className = 'task-state';
        status.tabIndex = -1;
        status.setAttribute('aria-live', 'polite');
        const control = element('button', 'Stop');
        control.className = 'task-stop';
        control.type = 'button';
        control.addEventListener('click', () => { void stopTask(task.id); });
        const requests = element('button', 'Review requests');
        requests.type = 'button';
        requests.setAttribute('aria-expanded', 'false');
        requests.addEventListener('click', () => {
          if (review?.id === task.id) { closeReview(true); return; }
          closeReview();
          closeResult();
          const node = element('div');
          node.className = 'task-requests';
          const feedback = element('p', 'Loading requests…');
          feedback.setAttribute('role', 'status');
          node.append(feedback);
          entry.append(node);
          requests.setAttribute('aria-expanded', 'true');
          requests.textContent = 'Close requests';
          review = { id: task.id, node, feedback, button: requests, controller: new AbortController(), cards: new Map(), answered: new Set(), focus: true };
          void refreshReview();
        });
        const output = element('button', 'View result');
        output.type = 'button';
        output.setAttribute('aria-expanded', 'false');
        output.addEventListener('click', () => {
          const selected = current.get(task.id);
          if (selected && !output.hidden) void openResult(selected, output, entry);
        });
        detail.append(label, status, requests, output);
        entry.append(detail, control);
        list.append(entry);
        row = { entry, label, status, control, requests, output };
        rows.set(task.id, row);
      }
      if (row.label.textContent !== task.label) {
        row.label.textContent = task.label;
        row.control.setAttribute('aria-label', `Stop task: ${task.label}`);
      }
      if (row.status.dataset.status !== task.status) {
        row.status.dataset.status = task.status;
        row.status.textContent = taskStatuses.get(task.status);
      }
      const outputLabel = task.status === 'completed' ? 'View result' : 'View details';
      if (row.output.textContent !== outputLabel) row.output.textContent = outputLabel;
      const outputName = `${outputLabel}: ${task.label}`;
      if (row.output.getAttribute('aria-label') !== outputName) row.output.setAttribute('aria-label', outputName);
      row.output.hidden = !showResults || task.status === 'running' || task.status === 'stopping';
      if (result?.id === task.id && row.output.hidden) closeResult();
      if (task.status !== 'running' && document.activeElement === row.control) row.status.focus({ preventScroll: true });
      row.control.hidden = task.status !== 'running';
      row.control.disabled = stopping.has(task.id);
      const pending = Number.isSafeInteger(task.pending) && task.pending > 0 ? task.pending : 0;
      row.requests.textContent = review?.id === task.id ? 'Close requests' : `Review requests (${pending})`;
      row.requests.hidden = task.status !== 'running' || (!pending && review?.id !== task.id);
      if (review?.id === task.id && task.status !== 'running') closeReview();
    }
    for (const [id, row] of rows) {
      if (current.has(id)) continue;
      if (review?.id === id) closeReview();
      if (result?.id === id) closeResult();
      rows.delete(id);
      row.entry.remove();
    }
    if (!current.size && panel.matches(':popover-open')) panel.hidePopover();
    toggle.hidden = current.size === 0;
    count.hidden = activeCount === 0;
    count.textContent = activeCount ? String(activeCount) : '';
    return activeCount;
  }

  async function refresh() {
    clearTimeout(timer);
    loading?.abort();
    const controller = new AbortController();
    loading = controller;
    try {
      const response = await requestWebHost('/ag-ui/tasks', { cache: 'no-store', signal: controller.signal });
      controller.signal.throwIfAborted();
      if (response.status === 401) {
        current.clear();
        return;
      }
      if (!response.ok) throw Error('Task request failed.');
      const { tasks } = await response.json();
      if (!Array.isArray(tasks)) throw Error('Invalid task list.');
      controller.signal.throwIfAborted();
      current = new Map(tasks.map(readBackgroundTask).map(task => [task.id, task]));
      loadError.hidden = true;
    } catch {
      if (!controller.signal.aborted) loadError.hidden = false;
    } finally {
      if (loading === controller) {
        loading = undefined;
        if (render() && !document.hidden) timer = setTimeout(refresh, 1500);
        if (!document.hidden && panel.matches(':popover-open')) void refreshReview();
      }
    }
  }

  async function stopTask(id) {
    if (current.get(id)?.status !== 'running' || stopping.has(id)) return;
    stopping.add(id);
    stopError.hidden = true;
    render();
    try {
      const response = await requestWebHost(`/ag-ui/tasks/${encodeURIComponent(id)}/stop`, { method: 'POST' });
      if (!response.ok) throw Error('Task stop failed.');
      const task = readBackgroundTask((await response.json()).task);
      if (task.id !== id) throw Error('Unexpected task stop result.');
      if (current.get(id)?.status === 'running') current.set(id, task);
    } catch {
      stopError.hidden = false;
    } finally {
      stopping.delete(id);
      render();
      void refresh();
    }
  }

  panel.addEventListener('toggle', event => {
    if (event.newState === 'open') void refresh();
    else { closeReview(); closeResult(); }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refresh();
    else clearTimeout(timer);
  });
  return refresh;
}

let refreshBackgroundTasks;
let refreshPlanTasks;

function createPlanTaskMonitor() {
  const panel = document.querySelector('#plan-task-monitor');
  const list = document.querySelector('#plan-task-list');
  const count = document.querySelector('#plan-task-count');
  const error = document.querySelector('#plan-task-error');
  const labels = {pending:'Pending',in_progress:'In progress',completed:'Completed'};
  let active = false;
  let refreshAgain = false;

  function render(tasks) {
    const items = tasks.map(task => {
      const item = document.createElement('li');
      const title = document.createElement('span');
      title.className = 'plan-task-title';
      title.textContent = `#${task.id} ${task.subject}`;
      const status = document.createElement('span');
      status.className = 'plan-task-status';
      status.dataset.status = task.status;
      status.textContent = labels[task.status] ?? task.status;
      item.append(title,status);
      if (task.blockedBy.length) {
        const blockers = document.createElement('span');
        blockers.className = 'plan-task-blockers';
        blockers.textContent = 'Blocked by '+task.blockedBy.map(id=>'#'+id).join(', ');
        item.append(blockers);
      }
      return item;
    });
    list.replaceChildren(...items);
    const summary = `${tasks.filter(task=>task.status==='completed').length} of ${tasks.length} complete`;
    if (count.textContent !== summary) count.textContent = summary;
    error.hidden = true;
    panel.hidden = tasks.length === 0;
  }

  async function refresh() {
    if (active) { refreshAgain = true; return; }
    active = true;
    try {
      do {
        refreshAgain = false;
        try {
          const response = await requestWebHost('/ag-ui/plan-tasks',{cache:'no-store'});
          if (!response.ok) throw Error('Plan unavailable.');
          const {tasks} = await response.json();
          if (!refreshAgain) render(tasks);
        } catch {
          if (!refreshAgain) { error.hidden = false; panel.hidden = false; }
        }
      } while (refreshAgain);
    } finally { active = false; }
  }
  panel.addEventListener('toggle',()=>{if (panel.open && !panel.hidden) void refresh();});
  document.addEventListener('visibilitychange',()=>{if (!document.hidden) void refresh();});
  return refresh;
}

const markdownElements = new Map([
  ['strong', 'strong'], ['em', 'em'], ['del', 'del'], ['paragraph', 'p'], ['blockquote', 'blockquote'],
]);
const characterReferences = new Map([
  ['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"], ['nbsp', '\u00a0'],
]);

function proseText(text) {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#x[0-9a-f]+|#\d+);/gi, (match, entity) => {
    const name = entity.toLowerCase();
    if (name[0] !== '#') return characterReferences.get(name) ?? match;
    const point = name[1] === 'x' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : '\ufffd';
  });
}

function markdownLink(href) {
  try {
    const url = new URL(href);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}

function markdownToken(token, depth) {
  const text = token.text ?? token.raw ?? '';
  if (depth > 32) return text;
  const children = (tag, tokens = token.tokens) => {
    const node = element(tag);
    node.append(...(tokens ? markdownNodes(tokens, depth + 1) : [proseText(text)]));
    return node;
  };
  const tag = markdownElements.get(token.type);
  if (tag) return children(tag);
  switch (token.type) {
    case 'heading': return children(`h${Math.min(6, token.depth + 2)}`);
    case 'codespan': return element('code', text);
    case 'code': {
      const pre = element('pre');
      pre.className = 'message-code';
      pre.tabIndex = 0;
      pre.append(element('code', text));
      return pre;
    }
    case 'br': return element('br');
    case 'hr': return element('hr');
    case 'link': {
      const href = markdownLink(token.href);
      const node = children(href ? 'a' : 'span');
      if (href) {
        node.href = href;
        node.target = '_blank';
        node.rel = 'noopener noreferrer';
      }
      return node;
    }
    case 'image': return proseText(text);
    case 'list': {
      const list = element(token.ordered ? 'ol' : 'ul');
      if (token.ordered && Number.isSafeInteger(token.start)) list.start = token.start;
      list.append(...token.items.map(item => children('li', item.tokens)));
      return list;
    }
    case 'checkbox': return token.checked ? '☑ ' : '☐ ';
    case 'table': {
      const wrapper = element('div');
      wrapper.className = 'message-table';
      const table = element('table');
      const addRow = (cells, row, tag) => row.append(...cells.map(cell => children(tag, cell.tokens)));
      addRow(token.header, table.createTHead().insertRow(), 'th');
      const body = table.createTBody();
      for (const row of token.rows) addRow(row, body.insertRow(), 'td');
      wrapper.append(table);
      return wrapper;
    }
    case 'text': return token.tokens ? markdownNodes(token.tokens, depth + 1) : proseText(text);
    case 'html': return text;
    default: return proseText(text);
  }
}

function markdownNodes(tokens, depth = 0) {
  return tokens.filter(token => token.type !== 'space').flatMap(token => markdownToken(token, depth));
}

function buildQuestion(question, requestId) {
  const field = element('fieldset');
  field.append(element('legend', question.question));
  const options = question.options ?? [];
  const inputs = options.map((option, index) => {
    const details = typeof option === 'string' ? { label: option } : option;
    const label = element('label');
    const choice = element('input');
    choice.type = question.multi ? 'checkbox' : 'radio';
    choice.name = question.id;
    choice.value = details.label;
    label.append(choice, details.label);
    field.append(label);
    const description = [details.recommended ? 'Recommended.' : '', details.description].filter(Boolean).join(' ');
    if (description) {
      const detail = element('small', description);
      detail.id = `choice-${requestId}-${question.id}-${index}`;
      choice.setAttribute('aria-describedby', detail.id);
      field.append(detail);
    }
    return choice;
  });
  let custom;
  if (!options.length || question.allowOther !== false) {
    const label = element('label', options.length ? 'Custom answer' : 'Your answer');
    custom = element('textarea');
    custom.rows = 2;
    custom.maxLength = 4000;
    label.append(custom);
    field.append(label);
    if (!question.multi) {
      custom.addEventListener('input', () => { if (custom.value) for (const input of inputs) input.checked = false; });
      for (const input of inputs) input.addEventListener('change', () => { custom.value = ''; });
    }
  }
  return { field, answer: () => {
    const selected = inputs.filter(input => input.checked).map(input => input.value);
    const text = custom?.value.trim();
    if (!selected.length && !text) throw Error(`Answer “${question.question}” before submitting.`);
    return { id: question.id, selected, ...(text ? { text } : {}) };
  } };
}

async function fetchApprovalDocument(requestDocument, expected, signal) {
  const { bytes, sha256 } = expected;
  if (!requestDocument || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > 1024 * 1024 ||
    !/^[a-f0-9]{64}$/.test(sha256) || !crypto.subtle) throw Error('Invalid approval document.');
  const response = await requestDocument(signal);
  const receipt = response.headers.get('X-Compositor-Approval-Receipt');
  if (response.status !== 200 || !response.body || !receipt || !/^[A-Za-z0-9_-]{1,256}$/.test(receipt) ||
    response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'text/plain') {
    await response.body?.cancel().catch(() => {});
    throw Error('Approval document is unavailable.');
  }
  const reader = response.body.getReader();
  const content = new Uint8Array(bytes);
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > bytes - length) throw Error('Approval document size does not match.');
      content.set(value, length);
      length += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (length !== bytes) throw Error('Approval document size does not match.');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', content));
  if ([...digest].map(byte => byte.toString(16).padStart(2, '0')).join('') !== sha256) {
    throw Error('Approval document digest does not match.');
  }
  signal.throwIfAborted();
  return { receipt, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content) };
}

function visibleReviewText(text) {
  return text.replace(/\r\n|[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, character => {
    if (character === '\t' || character === '\n' || character === '\r\n') return character;
    const codepoint = character.codePointAt(0).toString(16);
    return character.length === 1 ? '\\u' + codepoint.padStart(4, '0') : `\\u{${codepoint}}`;
  });
}

function renderApprovalDocument(content, headingId, headingLevel, tool, text) {
  function reviewBlock(label, value) {
    const id = label ? `${headingId}-${content.children.length}` : headingId;
    if (label) {
      const title = element(`h${headingLevel + 1}`, label);
      title.className = 'approval-document-section';
      title.id = id;
      content.append(title);
    }
    const block = element('pre', value);
    block.tabIndex = 0;
    block.setAttribute('role', 'region');
    block.setAttribute('aria-labelledby', id);
    content.append(block);
  }

  if (tool === 'workflow' || tool === 'workflow_run') {
    try {
      const snapshot = JSON.parse(text);
      if (snapshot?.language === 'javascript' && typeof snapshot.code === 'string') {
        const { code, dependencies, ...args } = snapshot;
        if (dependencies !== undefined && !Array.isArray(dependencies)) throw Error('Invalid JavaScript dependencies.');
        const children = (dependencies ?? []).map(dependency => {
          const { code, ...selector } = dependency;
          const reference = typeof selector.name === 'string'
            ? [selector.scope, selector.name].filter(Boolean).join('/')
            : selector.scriptPath;
          if (typeof reference !== 'string' || typeof code !== 'string') throw Error('Invalid JavaScript dependency.');
          return { selector, reference, code };
        });
        if (dependencies !== undefined) args.dependencies = children.map(child => child.selector);
        const effective = visibleReviewText(JSON.stringify(args));
        reviewBlock('Effective arguments', effective);
        reviewBlock('JavaScript source', visibleReviewText(code));
        for (const child of children) reviewBlock(`Dependency · ${visibleReviewText(child.reference)}`, visibleReviewText(child.code));
        return;
      }
    } catch {
      // An opaque document has no workflow fields to present separately.
    }
  }
  reviewBlock(undefined, visibleReviewText(text));
}

function buildApprovalDocument(requestId, headingLevel, tool, details, requestDocument, signal, onReady) {
  const root = element('section');
  root.className = 'approval-document';
  const heading = element(`h${headingLevel}`, 'Approval document');
  heading.className = 'approval-document-title';
  heading.id = `approval-document-${requestId}`;
  const status = element('p');
  status.setAttribute('role', 'status');
  const content = element('div');
  const retry = element('button', 'Retry document');
  retry.type = 'button';
  retry.hidden = true;
  root.append(heading, status, content, retry);
  let receipt;
  let controller;

  async function load() {
    if (controller || receipt || signal.aborted) return;
    const loading = new AbortController();
    controller = loading;
    const fetchSignal = AbortSignal.any([signal, loading.signal]);
    retry.hidden = true;
    status.textContent = 'Loading document…';
    try {
      const snapshot = await fetchApprovalDocument(requestDocument, details, fetchSignal);
      fetchSignal.throwIfAborted();
      renderApprovalDocument(content, heading.id, headingLevel, tool, snapshot.text);
      status.hidden = true;
      receipt = snapshot.receipt;
      onReady();
    } catch {
      if (!fetchSignal.aborted) {
        status.textContent = 'Could not verify the approval document.';
        retry.hidden = false;
      }
    } finally {
      if (controller === loading) controller = undefined;
    }
  }

  retry.addEventListener('click', () => { void load(); });
  return {
    root, load, get receipt() { return receipt; },
    close() {
      controller?.abort();
      receipt = undefined;
      content.replaceChildren();
    },
  };
}

export function createInteractionCard({ requestId, request, agentLabel }, {
  signal, submitAnswer, notice, requestDocument, onSettled, headingLevel = 2,
}) {
  const card = element('form');
  const title = element(`h${headingLevel}`, request.kind === 'approval' ? `Approve ${request.tool}?` : request.title ?? 'Question from Compositor');
  title.className = 'interaction-title';
  title.id = `heading-${requestId}`;
  title.tabIndex = -1;
  card.setAttribute('aria-labelledby', title.id);
  card.append(title);
  if (agentLabel && agentLabel !== title.textContent) {
    const worker = element('p', agentLabel);
    worker.className = 'interaction-worker';
    card.append(worker);
  }
  if (request.kind === 'approval') card.append(element('p', request.preview));
  const questions = request.kind === 'questions' ? request.questions.map(question => buildQuestion(question, requestId)) : [];
  for (const { field } of questions) card.append(field);
  const attachment = request.kind === 'approval' && request.document !== undefined
    ? buildApprovalDocument(requestId, headingLevel + 1, request.tool, request.document, requestDocument, signal, updateAccept) : undefined;
  if (attachment) card.append(attachment.root);
  const actions = element('div');
  actions.className = 'actions';
  const error = element('p', notice);
  error.setAttribute('role', 'alert');
  if (notice) {
    error.id = `error-${requestId}`;
    title.setAttribute('aria-describedby', error.id);
  }
  card.addEventListener('input', () => { error.textContent = ''; });
  const decline = element('button', request.kind === 'approval' ? 'Deny' : 'Skip');
  decline.type = 'button';
  const accept = element('button', request.kind === 'approval' ? 'Approve once' : 'Send answers');
  accept.type = 'submit';
  actions.append(error, decline, accept);
  card.append(actions);
  let responding = false;
  function updateAccept() {
    accept.disabled = responding || (attachment !== undefined && !attachment.receipt);
  }
  updateAccept();

  async function respond(answer) {
    if (responding || signal.aborted) return;
    responding = true;
    const enabled = [...card.elements].filter(control => !control.disabled);
    for (const control of enabled) control.disabled = true;
    error.textContent = '';
    try {
      await submitAnswer(answer);
      onSettled();
    } catch (failure) {
      if (!signal.aborted && card.isConnected) {
        responding = false;
        error.textContent = failure.message;
        for (const control of enabled) control.disabled = false;
        updateAccept();
      }
    }
  }

  decline.addEventListener('click', () => { void respond(request.kind === 'approval' ? false : null); });
  card.addEventListener('submit', event => {
    event.preventDefault();
    if (accept.disabled) return;
    try {
      void respond(request.kind === 'approval'
        ? attachment ? { approved: true, receipt: attachment.receipt } : true
        : { answers: questions.map(question => question.answer()) });
    } catch (failure) {
      error.textContent = failure.message;
    }
  });
  let opened = false;
  return {
    card,
    open(focus = false) {
      card.hidden = false;
      if (focus) title.focus();
      if (!opened) {
        opened = true;
        void attachment?.load();
      }
    },
    close() {
      attachment?.close();
      card.remove();
    },
  };
}

function showInteraction({ requestId, request }, signal, submitAnswer, notice, documentOwner) {
  if (pending.has(requestId)) return;
  const first = pending.size === 0;
  const widget = createInteractionCard({ requestId, request }, {
    signal, submitAnswer, notice, onSettled: () => closeInteraction(requestId),
    requestDocument: documentOwner && (signal => requestWebHost('/ag-ui/approval-document', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/plain' },
      cache: 'no-store', redirect: 'error', signal, body: JSON.stringify(documentOwner),
    })),
  });
  pending.set(requestId, widget);
  interactions.append(widget.card);
  widget.card.hidden = !first;
  if (first) {
    interactions.hidden = false;
    status.textContent = 'Waiting for you';
    widget.open(true);
  }
}

async function sendInteractionAnswer({ turnId, requestId }, signal, answer) {
  const response = await requestWebHost('/turn', {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ type: 'interaction.response', turnId, requestId, answer }),
  });
  if (response.status !== 204) {
    const body = await response.json().catch(() => null);
    throw Error(body?.error || 'The host could not accept your response.');
  }
}

function closeInteraction(requestId) {
  const entry = pending.get(requestId);
  if (!entry) return;
  const { card } = entry;
  const wasVisible = !card.hidden;
  pending.delete(requestId);
  entry.close();
  if (!wasVisible) return;
  const next = pending.values().next().value;
  if (next) {
    next.open(true);
  } else {
    interactions.hidden = true;
    if (active && !active.controller.signal.aborted && !active.stopping) status.textContent = 'Receiving…';
  }
}

const latestThreshold = 48;
let followingLatest = true;

function nearLatest() {
  return conversation.scrollHeight - conversation.clientHeight - conversation.scrollTop <= latestThreshold;
}

function updateScrollControl() {
  followingLatest = nearLatest();
  if (jumpToLatest) jumpToLatest.hidden = followingLatest || !empty.hidden;
}

function scrollToLatest() {
  conversation.scrollTop = conversation.scrollHeight;
  updateScrollControl();
}

function updateConversation(change) {
  const scrollTop = conversation.scrollTop;
  const wasNearLatest = nearLatest();
  change();
  if (wasNearLatest) scrollToLatest();
  else {
    conversation.scrollTop = scrollTop;
    updateScrollControl();
  }
}

function updateChatState() {
  chatSurface?.classList.toggle('chat-empty', !empty.hidden);
  chatSurface?.classList.toggle('chat-busy', Boolean(active));
}

function resizeComposer() {
  if (getComputedStyle(prompt).fieldSizing === 'content') return;
  prompt.style.height = 'auto';
  prompt.style.height = `${prompt.scrollHeight + prompt.offsetHeight - prompt.clientHeight}px`;
}

export function setComposerDraft(value) {
  composerRevision++;
  prompt.value = value;
  resizeComposer();
}

async function offerInitialUserMessage(info, revision) {
  if (!info?.features?.initialDraft || prompt.value || composerRevision !== revision) return;
  try {
    const response = await requestWebHost('/ag-ui/initial-draft',{method:'POST',cache:'no-store'});
    if (!response.ok) return;
    const {text} = await response.json();
    if (typeof text === 'string' && text && !prompt.value && composerRevision === revision)
      setComposerDraft(text);
  } catch { /* The composer remains available when a draft offer cannot be loaded. */ }
}

function renderAssistant(content, text) {
  if (!text) {
    content.replaceChildren();
    return;
  }
  try {
    if (lexMarkdown) {
      content.replaceChildren(...markdownNodes(lexMarkdown(text)));
      return;
    }
  } catch { /* A malformed response can still be shown as text. */ }
  content.replaceChildren(element('p', text));
}

function addMessage(role, text) {
  const article = document.createElement('article');
  article.dataset.role = role;
  article.className = `message message-${role}`;
  const title = document.createElement('h2');
  title.className = 'message-author';
  title.textContent = role === 'user' ? 'You' : 'Compositor';
  const content = element('div');
  content.className = 'message-content';
  if (role === 'user') content.append(element('p', text));
  else renderAssistant(content, text);
  article.append(title, content);
  updateConversation(() => {
    empty.hidden = true;
    updateChatState();
    conversation.append(article);
  });
  return content;
}

function addReply() {
  const content = addMessage('assistant', '');
  const article = content.parentElement;
  article.dataset.streaming = 'true';
  const activity = element('p');
  activity.className = 'message-activity';
  activity.setAttribute('role', 'status');
  article.append(activity);
  let text = '';
  let rendered = '';
  let frame;
  function clearActivity() {
    if (activity.textContent) updateConversation(() => { activity.textContent = ''; });
  }
  function draw() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    if (text === rendered) return;
    rendered = text;
    updateConversation(() => renderAssistant(content, text));
  }
  return {
    get text() { return text; },
    showProgress(event) {
      const { progress, total, tool, message } = event;
      if (!Number.isFinite(progress) || progress < 0 || typeof tool !== 'string' || !tool) return;
      const amount = Number.isFinite(total) && total > 0 ? `${progress} / ${total}` : String(progress);
      const label = typeof message === 'string' ? message.slice(0, 240).trim() : '';
      const name = tool === 'mcp_call' ? 'MCP' : tool.slice(0, 120);
      const text = [name, label, amount].filter(Boolean).join(' · ');
      if (activity.textContent !== text) updateConversation(() => { activity.textContent = text; });
    },
    clearActivity,
    append(delta) {
      clearActivity();
      text += delta;
      frame ??= requestAnimationFrame(draw);
    },
    replace(next) {
      text = next;
      draw();
    },
    notice(note) {
      clearActivity();
      draw();
      const message = element('p', note);
      message.className = 'message-notice';
      updateConversation(() => content.append(message));
    },
    finish() {
      clearActivity();
      draw();
      activity.remove();
      delete article.dataset.streaming;
    },
  };
}

async function loadConversation() {
  const response = await requestWebHost('/ag-ui/history', { headers: { accept: 'application/json' }, cache: 'no-store' });
  if (!response.ok) throw Error('History is unavailable.');
  const { messages } = await response.json();
  if (!Array.isArray(messages)) throw Error('Invalid history.');
  for (const message of messages) {
    if ((message?.role === 'user' || message?.role === 'assistant') && typeof message.content === 'string') {
      addMessage(message.role, message.content);
    }
  }
}

async function startTurn(text, signal) {
  const capability = await requestWebHost('/ag-ui', {
    headers: { accept: 'application/json' }, cache: 'no-store', signal,
  });
  if (capability.status === 404 || capability.status === 405) {
    const response = await requestWebHost('/turn', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }), signal,
    });
    return { response };
  }
  if (capability.status === 401) throw Error(signInInstruction);
  const info = await capability.json().catch(() => null);
  if (!capability.ok || info?.protocol !== 'ag-ui' || typeof info.threadId !== 'string' || !info.threadId) {
    throw Error(info?.error || 'The host could not identify the chat transport.');
  }
  return {
    input: {
      threadId: info.threadId,
      runId: crypto.randomUUID(),
      messages: [{ id: crypto.randomUUID(), role: 'user', content: text }],
      nativeInterrupts: info.interruptMode === 'resume',
    },
  };
}

function fromAgUi(event) {
  switch (event.type) {
    case 'RUN_STARTED': return { type: 'turn.start' };
    case 'TEXT_MESSAGE_CONTENT': return { type: 'assistant.delta', delta: event.delta };
    case 'RUN_FINISHED':
      if (event.outcome?.type === 'interrupt') return {
        type: 'turn.pause', threadId: event.threadId, runId: event.runId, interrupts: event.outcome.interrupts,
      };
      if (event.result?.status === 'interrupted' || event.outcome?.type === 'cancelled') return { type: 'turn.interrupted' };
      if (event.result?.status === 'dropped') return { type: 'turn.dropped' };
      return { type: 'turn.complete', text: event.result?.text, action: event.result?.action,
        stopReason: event.result?.stopReason };
    case 'RUN_ERROR':
      if (event.code === 'turn_dropped') return { type: 'turn.dropped', reason: event.message };
      return { type: 'turn.failed', error: event.message || 'The host could not complete the reply.' };
    case 'CUSTOM':
      if (event.name === 'compositor.tool.progress' && event.value?.type === 'tool.progress') return event.value;
      if (event.name === 'compositor.plan.tasks.updated' && event.value?.type === 'plan.tasks.updated') return event.value;
      if (event.name === 'compositor.interaction.request' && event.value?.type === 'interaction.request') return event.value;
      if (event.name === 'compositor.interaction.closed' && event.value?.type === 'interaction.closed') return event.value;
  }
}

async function consumeAgUi(input, controller, onEvent) {
  const { threadId, runId, parentRunId, messages, resume, forwardedProps, nativeInterrupts } = input;
  const { HttpAgent } = await browserClient();
  controller.signal.throwIfAborted();
  const agent = new HttpAgent({ url: '/ag-ui', threadId, initialMessages: messages, fetch: requestWebHost });
  let terminal;
  try {
    await agent.runAgent({ runId, resume, forwardedProps, abortController: controller }, {
      onRunInitialized({ input }) {
        if (nativeInterrupts === false) delete input.protocolVersion;
        // HttpAgent's run parameters do not expose the parent segment ID.
        if (parentRunId !== undefined) input.parentRunId = parentRunId;
      },
      onEvent({ event }) {
        const received = fromAgUi(event);
        if (!received) return;
        if (event.type === 'RUN_FINISHED' || event.type === 'RUN_ERROR') terminal = received;
        else onEvent(received);
      },
    });
  } catch (error) {
    if (terminal?.type === 'turn.failed' || terminal?.type === 'turn.dropped') return terminal;
    if (!Number.isInteger(error?.status)) throw error;
    throw Object.assign(Error(error.payload?.error || 'The host could not accept the request.'), { status: error.status });
  }
  if (!terminal) throw Error('The connection closed before the reply completed.');
  return terminal;
}

async function consumeTurn(response, onEvent) {
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw Error(data?.error || 'The host could not accept your prompt.');
  }
  if (!response.body) throw Error('The host returned an empty reply.');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let finished = false;
  try {
    while (!finished) {
      const { value = '', done } = await reader.read();
      buffer += value;
      const trailingCarriage = !done && buffer.endsWith('\r');
      const lines = (trailingCarriage ? buffer.slice(0, -1) : buffer).split(/\r\n|\r|\n/);
      buffer = lines.pop() + (trailingCarriage ? '\r' : '');
      for (const line of lines) {
        if (line) finished = onEvent(JSON.parse(line));
        if (finished) break;
      }
      if (done) break;
    }
    if (!finished) throw Error('The connection closed before the reply completed.');
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function collectInterruptAnswers({ threadId, runId }, interrupts, turn, notice) {
  if (!Array.isArray(interrupts) || !interrupts.length) throw Error('The host paused without requesting input.');
  const requests = new Map();
  for (const interrupt of interrupts) {
    const { id, metadata, expiresAt } = interrupt ?? {};
    const request = metadata?.compositor;
    if (typeof id !== 'string' || !id || requests.has(id) ||
      (request?.kind !== 'approval' && request?.kind !== 'questions')) {
      throw Error('The host sent an interaction this chat could not display.');
    }
    requests.set(id, { request, expiresAt });
  }
  const cancelled = [...requests.keys()].map(interruptId => ({ interruptId, status: 'cancelled' }));
  if (turn.stopping) return cancelled;

  const signal = turn.controller.signal;
  const deadlines = [...requests.values()].map(({ expiresAt }) => Date.parse(expiresAt)).filter(Number.isFinite);
  const deadline = deadlines.length ? Math.min(...deadlines) : Infinity;
  const expired = () => Error('The request expired. Send your prompt again.');
  if (deadline <= Date.now()) throw expired();

  let expiryTimer;
  try {
    return await new Promise((resolve, reject) => {
      const answers = new Map();
      turn.cancelWait = () => {
        if (deadline <= Date.now()) {
          reject(expired());
          return;
        }
        turn.stopping = true;
        status.textContent = 'Stopping…';
        stop.disabled = true;
        resolve(cancelled);
      };
      if (deadline !== Infinity) expiryTimer = setTimeout(() => reject(expired()), deadline - Date.now());
      for (const [requestId, { request }] of requests) {
        showInteraction({ requestId, request }, signal, answer => {
          if (deadline <= Date.now()) throw expired();
          answers.set(requestId, answer === null
            ? { interruptId: requestId, status: 'cancelled' }
            : { interruptId: requestId, status: 'resolved', payload: answer });
          if (answers.size === requests.size) resolve([...requests.keys()].map(id => answers.get(id)));
        }, notice, { threadId, runId, interruptId: requestId });
        notice = undefined;
      }
    });
  } finally {
    clearTimeout(expiryTimer);
    turn.cancelWait = undefined;
    for (const id of requests.keys()) closeInteraction(id);
  }
}

async function resumeTurn(pause, turn, consume) {
  let notice;
  while (true) {
    const resume = await collectInterruptAnswers(pause, pause.interrupts, turn, notice);
    const continuation = {
      threadId: pause.threadId, runId: crypto.randomUUID(), parentRunId: pause.runId,
      messages: [], resume,
      ...(turn.stopping ? { forwardedProps: { compositor: { cancelRun: true } } } : {}),
    };
    try {
      const result = await consume(continuation);
      turn.declined = resume.some(answer => answer.status === 'resolved' && answer.payload === false);
      return result;
    } catch (error) {
      if (error.status !== 400 || turn.stopping) throw error;
      notice = error.message;
    }
  }
}

async function runNativeTurn(input, turn, onEvent) {
  const consume = async segment => {
    const terminal = await consumeAgUi(segment, turn.controller, onEvent);
    if (terminal.type === 'turn.pause' && (terminal.threadId !== segment.threadId || terminal.runId !== segment.runId)) {
      throw Error('The host paused an unexpected run.');
    }
    return terminal;
  };
  let terminal = await consume(input);
  while (terminal.type === 'turn.pause') {
    onEvent(terminal);
    terminal = await resumeTurn(terminal, turn, consume);
  }
  return terminal;
}

async function receiveTurn({ response, input }, turn, reply, accepted) {
  const signal = turn.controller.signal;
  const onEvent = event => {
    if (event.type === 'plan.tasks.updated') { void refreshPlanTasks?.(); return false; }
    if (turn.stopping && event.type !== 'turn.failed') {
      if (!['turn.complete', 'turn.interrupted', 'turn.dropped'].includes(event.type)) return false;
      status.textContent = 'Stopped';
      if (!reply.text) reply.notice('Reply stopped.');
      return true;
    }
    switch (event.type) {
      case 'turn.start':
        accepted?.();
        accepted = undefined;
        status.textContent = 'Receiving…';
        return false;
      case 'interaction.request':
        reply.clearActivity();
        showInteraction(event, signal, answer => sendInteractionAnswer(event, signal, answer));
        return false;
      case 'interaction.closed': closeInteraction(event.requestId); return false;
      case 'tool.progress': reply.showProgress(event); return false;
      case 'turn.pause': reply.clearActivity(); return false;
      case 'assistant.delta':
        reply.append(event.delta);
        return false;
      case 'turn.complete':
        if (typeof event.stopReason === 'string' && event.stopReason) {
          reply.notice(event.stopReason);
          status.textContent = 'Stopped';
          return true;
        }
        reply.replace((event.text ?? reply.text) || 'No text returned.');
        status.textContent = 'Complete';
        return true;
      case 'turn.interrupted':
        status.textContent = 'Stopped';
        if (!reply.text) reply.notice('Reply stopped.');
        return true;
      case 'turn.dropped':
        status.textContent = 'Skipped';
        reply.notice(event.reason || 'The host skipped this prompt.');
        return true;
      case 'turn.failed': throw Error(event.error);
      default: throw Error('The host sent an unknown turn event.');
    }
  };
  if (response) return consumeTurn(response, onEvent);
  onEvent(await runNativeTurn(input, turn, onEvent));
}

function beginTurn(label) {
  if (active || send.disabled) return;
  const turn = { controller: new AbortController(), cancelWait: undefined, stopping: false };
  active = turn;
  updateChatState();
  send.disabled = true;
  stop.disabled = false;
  status.textContent = label;
  return turn;
}

function finishTurn() {
  active = undefined;
  updateChatState();
  for (const entry of pending.values()) entry.close();
  pending.clear();
  interactions.replaceChildren();
  interactions.hidden = true;
  send.disabled = false;
  stop.disabled = true;
  void refreshBackgroundTasks?.();
  void refreshPlanTasks?.();
  if (document.activeElement === document.body || document.activeElement === stop) prompt.focus({ preventScroll: true });
}

const workflowBusy = 'Finish the active chat or workflow review before starting another workflow.';

async function startTaskContinuation(id, instructions, hidePanel) {
  const busy = 'Finish the active chat or review before continuing a task.';
  const turn = beginTurn('Starting task follow-up…');
  if (!turn) throw Error(busy);
  try {
    const info = await webHostInfo;
    if (info?.features?.backgroundTaskContinue !== true || info.interruptMode !== 'resume') {
      throw Error('Task continuation is unavailable. Refresh the page and try again.');
    }
    turn.controller.signal.throwIfAborted();
    hidePanel();
    const terminal = await runNativeTurn({
      threadId: info.threadId, runId: crypto.randomUUID(), messages: [],
      forwardedProps: { compositor: { action: { type: 'task.continue', id, prompt: instructions } } },
    }, turn, () => {});
    if (terminal.type === 'turn.complete' && typeof terminal.action?.id === 'string') {
      status.textContent = 'Task follow-up started';
      return;
    }
    if (turn.declined) throw Error('Task follow-up was declined.');
    if (terminal.type === 'turn.dropped') throw Error(busy);
    throw Error(terminal.error || 'The host could not start this task follow-up.');
  } catch (failure) {
    const stopped = turn.stopping || turn.controller.signal.aborted;
    status.textContent = stopped ? 'Task follow-up stopped' : 'Task follow-up not started';
    throw stopped ? Error('Task follow-up was stopped.') : failure.status === 409 ? Error(busy) : failure;
  } finally { finishTurn(); }
}

export async function startSavedWorkflow(settings, showReview) {
  const turn = beginTurn('Preparing workflow…');
  if (!turn) throw Error(workflowBusy);
  const { signal } = turn.controller;
  try {
    const info = await readAgUiHost(signal);
    if (info?.features?.workflowDirectStart !== true || info.interruptMode !== 'resume') {
      throw Error('Direct workflow launch is unavailable. Refresh Workflows and try again.');
    }
    signal.throwIfAborted();
    showReview();
    const terminal = await runNativeTurn({
      threadId: info.threadId, runId: crypto.randomUUID(), messages: [],
      forwardedProps: { compositor: { action: { type: 'workflow.startTemplate', ...settings } } },
    }, turn, () => {});
    if (terminal.type === 'turn.complete' && typeof terminal.action?.id === 'string' && terminal.action.id) {
      status.textContent = 'Workflow started';
      return terminal.action.id;
    }
    if (turn.stopping || terminal.type === 'turn.interrupted') {
      status.textContent = 'Workflow launch stopped';
      return;
    }
    if (turn.declined) {
      status.textContent = 'Workflow not approved';
      return;
    }
    if (terminal.type === 'turn.dropped') throw Error(workflowBusy);
    throw Error(terminal.error || 'The host did not return a workflow run.');
  } catch (failure) {
    if (signal.aborted) {
      status.textContent = 'Workflow launch stopped';
      return;
    }
    status.textContent = 'Workflow launch failed';
    throw failure.status === 409 ? Error(workflowBusy) : failure;
  } finally {
    finishTurn();
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const text = prompt.value.trim();
  if (!text) return;
  const turn = beginTurn('Starting…');
  if (!turn) return;
  const { signal } = turn.controller;
  addMessage('user', text);
  const reply = addReply();
  scrollToLatest();
  prompt.focus({ preventScroll: true });

  try {
    const start = await startTurn(text, signal);
    await receiveTurn(start, turn, reply, () => {
      if (prompt.value.trim() === text) setComposerDraft('');
    });
  } catch (error) {
    const stopped = signal.aborted;
    status.textContent = stopped ? 'Stopped' : 'Error';
    const note = stopped ? 'Reply stopped.' : error.message;
    reply.notice(note);
  } finally {
    reply.finish();
    finishTurn();
    if (text === '/clear') {
      const revision=composerRevision;
      void webHostInfo.then(info=>offerInitialUserMessage(info,revision));
    }
  }
});

stop.addEventListener('click', () => {
  if (active?.cancelWait) active.cancelWait();
  else active?.controller.abort();
});
for (const example of document.querySelectorAll('[data-prompt]')) {
  example.addEventListener('click', () => {
    setComposerDraft(example.dataset.prompt);
    prompt.focus();
  });
}
const backgroundJavaScriptExample = document.querySelector('#background-javascript-example');
void webHostInfo.then(async info => {
  if (info === null) return;
  if (info?.features?.backgroundTasks === true) {
    refreshBackgroundTasks = createTaskMonitor(info.features.backgroundTaskDetails === true, info.features.backgroundTaskContinue === true);
    void refreshBackgroundTasks();
  }
  if (info?.features?.planTasks === true) {
    refreshPlanTasks = createPlanTaskMonitor();
    void refreshPlanTasks();
  }
  await markdownReady;
  if (info?.features?.configuredProject === true) {
    try { await loadConversation(); }
    catch {
      hostError.textContent = 'Could not load previous messages.';
      hostError.hidden = false;
    }
  } else {
    document.title = 'Compositor Web Host';
    document.querySelector('#host-title').textContent = document.title;
    document.querySelector('#demo-description').hidden = false;
    document.querySelector('#demo-examples').hidden = false;
    backgroundJavaScriptExample.hidden = info?.features?.backgroundJavaScript !== true;
  }
  await offerInitialUserMessage(info,0);
  status.textContent = 'Ready';
  send.disabled = false;
});

conversation.addEventListener('scroll', updateScrollControl, { passive: true });
jumpToLatest?.addEventListener('click', () => {
  scrollToLatest();
  conversation.focus({ preventScroll: true });
});
const resizeConversation = new ResizeObserver(() => {
  if (followingLatest) scrollToLatest();
  else updateScrollControl();
});
resizeConversation.observe(conversation);
updateScrollControl();
updateChatState();

prompt.addEventListener('input', () => {
  composerRevision++;
  resizeComposer();
});
addEventListener('resize', resizeComposer, { passive: true });
resizeComposer();
let composing = false;
prompt.addEventListener('compositionstart', () => { composing = true; });
prompt.addEventListener('compositionend', () => { composing = false; });
prompt.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing || composing || event.keyCode === 229) return;
  if ((event.shiftKey || event.altKey) && !event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  if (!send.disabled && prompt.value.trim()) form.requestSubmit();
});
