import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import type { CoreHumanRequestContext } from '../src/human-requests.js';
import { AgentCore } from '../src/loop.js';
import { ScriptedProvider } from '../src/provider.js';
import { createAgentWebInteractions, type AgentWebInteractionEvent } from '../src/web-interactions.js';

function fixture() {
  const core = new AgentCore({ cwd: process.cwd(), provider: new ScriptedProvider([]), tools: [] });
  const abort = new AbortController();
  const turnId = 'approval-turn';
  const replyOwner = {};
  const context: CoreHumanRequestContext = {
    instance: core,
    host: core.host,
    origin: { sessionId: 'session', depth: 0 },
    root: { instance: core, host: core.host, signal: abort.signal },
    invocationOrigin: undefined,
    attachmentTurnId: turnId,
    signal: abort.signal,
  };
  const request = { tool: 'record_draft', descriptor: { tool: 'record_draft' } };
  return { core, abort, turnId, replyOwner, context, request };
}

it('uses a stable receipt scoped to the owner of a pending document approval', async () => {
  const { core, turnId, replyOwner, context, request } = fixture();
  const document = '\ufeffReview this private draft: café 📝\n';
  const interactions = createAgentWebInteractions({ previewApproval: () => ({ preview: 'Review the draft.', document }) });
  const events: AgentWebInteractionEvent[] = [];
  const detach = interactions.attach(core, turnId, event => events.push(event), replyOwner, true);
  try {
    const result = interactions.callbacks.onApproval(request, context);
    const requestId = events[0].requestId;
    const expected = Buffer.from(document);
    expect(events[0]).toEqual({ type: 'interaction.request', turnId, requestId, request: {
      kind: 'approval', tool: 'record_draft', preview: 'Review the draft.',
      document: { bytes: expected.byteLength, sha256: createHash('sha256').update(expected).digest('hex') },
    } });
    expect(interactions.respond(core, turnId, requestId, true, replyOwner)).toBe('invalid');
    expect(interactions.respond(core, turnId, requestId, { approved: true, receipt: '' }, replyOwner)).toBe('invalid');
    expect(interactions.approvalDocument(core, turnId, requestId, {})).toBeUndefined();
    expect(interactions.approvalDocument(core, 'other-turn', requestId, replyOwner)).toBeUndefined();

    const response = interactions.approvalDocument(core, turnId, requestId, replyOwner)!;
    expect(Buffer.from(response.bytes)).toEqual(expected);
    response.bytes[0] = 0;
    const retry = interactions.approvalDocument(core, turnId, requestId, replyOwner);
    expect(retry).toEqual({ bytes: Uint8Array.from(expected), receipt: response.receipt });
    const accepted = { approved: true, receipt: response.receipt };
    expect(interactions.respond(core, turnId, requestId, { ...accepted, scope: 'project' }, replyOwner)).toBe('invalid');
    expect(interactions.respond(core, turnId, requestId, accepted, {})).toBe('missing');
    expect(interactions.respond(core, turnId, requestId, accepted, replyOwner)).toBe('accepted');
    expect(await result).toBe(true);
    expect(interactions.approvalDocument(core, turnId, requestId, replyOwner)).toBeUndefined();
    expect(interactions.respond(core, turnId, requestId, accepted, replyOwner)).toBe('missing');
    expect(events[1]).toEqual({ type: 'interaction.closed', turnId, requestId });
  } finally {
    detach();
    await core.close();
  }
});

it('requires a private receipt for the exact tool review and honors host preview opt-in', async () => {
  const { core, turnId, replyOwner, context, request } = fixture();
  const review = { summary: 'Review the implementation plan.', document: '# Private plan 🧪\r\n\tFixture details.\r\n' };
  const events: AgentWebInteractionEvent[] = [];
  let approvedPreview = false;
  const interactions = createAgentWebInteractions({ previewApproval: supplied => {
    if (!approvedPreview) return ' ';
    supplied.review!.summary = 'Wrong summary';
    supplied.review!.document = 'Substitute document';
    return { preview: 'Host allows receipt access', document: 'Wrong host document' };
  } });
  const attach = (documents: boolean) => interactions.attach(core, turnId, event => events.push(event), replyOwner, documents);
  try {
    const detachLegacy = attach(false);
    try {
      approvedPreview = true;
      expect(await interactions.callbacks.onApproval({ ...request, onceOnly: true, review: { ...review } }, context)).toBe(false);
    } finally { detachLegacy(); }
    const detach = attach(true);
    try {
      approvedPreview = false;
      expect(await interactions.callbacks.onApproval({ ...request, onceOnly: true, review: { ...review } }, context)).toBe(false);
      expect(events).toEqual([]);
      approvedPreview = true;
      const accepted = interactions.callbacks.onApproval({ ...request, onceOnly: true, review: { ...review } }, context);
      const event = events[0];
      const bytes = Buffer.from(review.document);
      expect(event).toMatchObject({ type: 'interaction.request', request: { preview: review.summary,
        document: { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
      } });
      expect(JSON.stringify(event)).not.toMatch(/Private plan|Wrong|Substitute/);
      expect(interactions.respond(core, turnId, event.requestId, true, replyOwner)).toBe('invalid');
      const response = interactions.approvalDocument(core, turnId, event.requestId, replyOwner)!;
      expect(Buffer.from(response.bytes)).toEqual(bytes);
      expect(interactions.respond(core, turnId, event.requestId, { approved: true, receipt: response.receipt }, replyOwner))
        .toBe('accepted');
      expect(await accepted).toBe(true);
    } finally { detach(); }
  } finally { await core.close(); }
});

it('declines detached documents outside an opted-in owned turn and applies UTF-8 byte budgets', async () => {
  const { core, turnId, replyOwner, context, request } = fixture();
  const maxSize = 1024 * 1024;
  let document = 'é';
  const interactions = createAgentWebInteractions({ previewApproval: () => ({ preview: 'Review the draft.', document }) });
  const events: AgentWebInteractionEvent[] = [];
  const publish = (event: AgentWebInteractionEvent) => events.push(event);
  const detachLegacy = interactions.attach(core, turnId, publish, replyOwner);
  try {
    expect(await interactions.callbacks.onApproval(request, context)).toBe(false);
    expect(events).toEqual([]);
  } finally {
    detachLegacy();
  }

  const detach = interactions.attach(core, turnId, publish, replyOwner, true);
  try {
    document = 'é'.repeat(maxSize / 2 + 1);
    expect(await interactions.callbacks.onApproval(request, context)).toBe(false);
    document = '\ud800';
    expect(await interactions.callbacks.onApproval(request, context)).toBe(false);
    expect(events).toEqual([]);

    document = 'é'.repeat(maxSize / 2);
    for (const answer of [false, null, false, null]) {
      const result = interactions.callbacks.onApproval(request, context);
      const event = events.at(-1)!;
      expect(event).toMatchObject({ type: 'interaction.request', request: { document: { bytes: maxSize } } });
      expect(interactions.respond(core, turnId, event.requestId, answer, replyOwner)).toBe('accepted');
      expect(await result).toBe(false);
    }
    expect(await interactions.callbacks.onApproval(request, context)).toBe(false);
    expect(events).toHaveLength(8);
  } finally {
    detach();
    await core.close();
  }
});

it('discards the snapshot when its request is aborted', async () => {
  const { core, abort, turnId, replyOwner, context, request } = fixture();
  const interactions = createAgentWebInteractions({ previewApproval: () => ({ preview: 'Review the draft.', document: 'A draft.' }) });
  const events: AgentWebInteractionEvent[] = [];
  const detach = interactions.attach(core, turnId, event => events.push(event), replyOwner, true);
  try {
    const result = interactions.callbacks.onApproval(request, context);
    const requestId = events[0].requestId;
    expect(interactions.approvalDocument(core, turnId, requestId, replyOwner)).toBeDefined();
    abort.abort();
    expect(await result).toBe(false);
    expect(interactions.approvalDocument(core, turnId, requestId, replyOwner)).toBeUndefined();
    expect(events[1]).toEqual({ type: 'interaction.closed', turnId, requestId });
  } finally {
    detach();
    await core.close();
  }
});
