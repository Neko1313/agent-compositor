import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import {
  byAnyName, byName, catalog, resolve, subagentProgressSchema, subagentTypeNameSchema, subagentTypesSchema, subagentWorktreeSchema,
  workflowJavaScriptDependenciesSchema, workflowJavaScriptDependencyRequestsSchema, workflowJavaScriptTemplateActionSchema,
  subagentActivitySchema, workflowWorkerAttemptsSchema, workflowWorkerActivityLimit,
  backgroundTaskControlInputSchema, backgroundTaskDetailSchema, backgroundTaskSummarySchema,
} from "../src/index.js";
import { namespaceOf } from "../src/define.js";

describe("event catalog", () => {
  it('keeps the workflow runtime budget optional and carries the host reader', () => {
    const input = resolve('service.workflow.javascript.run')!.input;
    const request = { code: 'return budget.total;', agent: () => null };
    expect(input.parse(request)).toEqual(request);
    const budget = { total: 300, spent: () => 10 };
    expect(input.parse({ ...request, budget })).toEqual({ ...request, budget });
    expect(input.safeParse({ ...request, budget: { ...budget, total: 99 } }).success).toBe(false);
  });

  it('validates unique reviewed JavaScript dependencies and bounds their retained source', () => {
    const name = { name: 'inspect', scope: 'project' as const };
    const file = { scriptPath: 'review/inspect-child.js' };
    expect(workflowJavaScriptDependencyRequestsSchema.parse([name, file])).toEqual([name, file]);
    expect(workflowJavaScriptDependencyRequestsSchema.safeParse([{ ...name, code: 'return 1;' }]).success).toBe(false);
    expect(workflowJavaScriptDependencyRequestsSchema.safeParse([name, { ...name, scope: 'user' }]).success).toBe(false);
    expect(workflowJavaScriptDependencyRequestsSchema.safeParse([{ scriptPath: 'line\nbreak' }]).success).toBe(false);
    expect(workflowJavaScriptDependenciesSchema.safeParse([name, file]).success).toBe(false);
    expect(workflowJavaScriptDependenciesSchema.parse([{ ...name, code: 'return 1;' }, { ...file, code: 'return 2;' }])).toHaveLength(2);
    const large = '/*' + 'я'.repeat(40_000) + '*/ return 1;';
    expect(workflowJavaScriptDependenciesSchema.safeParse([{ ...name, code: large }, { ...file, code: large }]).success).toBe(false);
    const plugin = { name: 'pack:alias', canonicalName: 'pack:Review', code: 'return 1;' };
    expect(workflowJavaScriptDependenciesSchema.parse([plugin])).toEqual([plugin]);
    expect(workflowJavaScriptDependencyRequestsSchema.safeParse([{ name: plugin.name, canonicalName: plugin.canonicalName }]).success).toBe(false);
    expect(workflowJavaScriptDependenciesSchema.safeParse([{ ...plugin, canonicalName: 'other:Review' }]).success).toBe(false);
    expect(workflowJavaScriptDependenciesSchema.safeParse([plugin, { ...plugin, name: plugin.canonicalName }]).success).toBe(false);
  });

  it('admits only named template references and bounded JSON in the direct user action', () => {
    const request = { type: 'workflow.startTemplate', name: 'review', scope: 'project', args: null, maxTokensTotal: 45_000,
      dependencies: [{ name: 'inspect', scope: 'user' }], resumeFromRunId: '42b8222b-8a5c-4c16-88a3-6d9ebbf9c92e' };
    const { safeParse } = workflowJavaScriptTemplateActionSchema;
    expect(safeParse(request).data).toEqual(request);
    for (const extra of [
      { type: 'tool.invoke' }, { name: '../review' }, { code: 'return 1;' }, { tool: 'write' },
      { args: 'x'.repeat(256 * 1024) }, { resumeRevision: '0'.repeat(64) },
      { maxTokensTotal: 99 }, { maxTokensTotal: 10_000_001 }, { maxTokensTotal: '45000' },
      { dependencies: [{ name: 'inspect', code: 'return 1;' }] },
    ]) expect(safeParse({ ...request, ...extra }).success).toBe(false);
  });

  it('limits worker activity to ordered metadata from the retained attempts', () => {
    const model = { kind: 'model', step: 1 };
    const attempt = { attempt: 1, status: 'completed', events: [model], dropped: 0 };
    expect(workflowWorkerAttemptsSchema.parse([attempt])).toEqual([attempt]);
    expect(subagentActivitySchema.safeParse({ kind: 'tool', tool: 'read', state: 'completed', result: 'Private data' }).success).toBe(false);
    expect(workflowWorkerAttemptsSchema.safeParse([attempt, { ...attempt, status: 'running' }]).success).toBe(false);
    expect(workflowWorkerAttemptsSchema.safeParse([{ ...attempt, status: 'running' }, { ...attempt, attempt: 2 }]).success).toBe(false);
    expect(workflowWorkerAttemptsSchema.safeParse([{ ...attempt, events: Array(workflowWorkerActivityLimit + 1).fill(model) }]).success).toBe(false);
  });

  it('keeps background task broadcast metadata separate from owned results and controls', () => {
    const task = { id: '53b3367d-4da2-43a0-a16e-7ac35e57914c', label: 'Inspect tests', status: 'completed' };
    expect(resolve('task.updated')!.input.parse(task)).toEqual(task);
    expect(backgroundTaskSummarySchema.safeParse({ ...task, output: 'private result' }).success).toBe(false);
    expect(backgroundTaskSummarySchema.safeParse({ ...task, label: 'new\nline' }).success).toBe(false);
    expect(backgroundTaskDetailSchema.parse({ ...task, output: 'Findings', tokens: 12 })).toEqual({ ...task, output: 'Findings', tokens: 12 });
    expect(backgroundTaskDetailSchema.safeParse({ ...task, output: 'x'.repeat(4001) }).success).toBe(false);
    expect(backgroundTaskControlInputSchema.safeParse({ action: 'stop', id: 'not-a-task' }).success).toBe(false);
    expect(backgroundTaskControlInputSchema.safeParse({ action: 'list', id: task.id }).success).toBe(false);
  });

  it("preserves the recorded event contracts and aliases",()=>{
    const baseline=JSON.parse(readFileSync(new URL("./fixtures/catalog-0.17.json",import.meta.url),"utf8"));
    const current=JSON.parse(readFileSync(new URL("../../../schema/events.json",import.meta.url),"utf8"));
    const canonical=(value:any):any=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'
      ?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,value])=>[key,canonical(value)])):value;
    const trigger = {type: 'string', enum: ['manual', 'auto']};
    const promptNotes = {type:'array',maxItems:4,items:{type:'string',maxLength:2048}};
    const lifecycleFields: Record<string, Record<string, unknown>> = {
      'prompt.submit': {additionalContext:promptNotes},
      'session.start': {source: {type: 'string', enum: ['startup', 'resume', 'clear']}, model: {type: 'string'},
        additionalContext:{type:'array',maxItems:4,items:{type:'string',maxLength:2048}},
        initialUserMessage:{type:'string',maxLength:10000}},
      'subagent.start': {agentType: {type: 'string'},additionalContext:{type:'array',maxItems:4,items:{type:'string',maxLength:2048}}},
      'subagent.complete': {agentType: {type: 'string'},stopHooksHandled:{type:'boolean'}},
      'context.compacting': {trigger},
      'context.compacted': {trigger},
      'turn.complete': {stopReason: {type:'string',maxLength:2048},stopHooksHandled:{type:'boolean'}},
      'turn.failed': {errorCode: {type:'string'}, lastAssistantMessage: {type:'string'}},
    };
    for(const [name,old] of Object.entries(baseline.events) as [string,{version:number;aliases:string[];sha256:string}][]) {
      const entry=current.events[name];expect(entry,`Removed frozen event ${name}`).toBeDefined();
      expect(entry.version,`${name}: preserve the published version`).toBe(old.version);
      expect(entry.aliases).toEqual(expect.arrayContaining(old.aliases));
      const signature={input:entry.input,responses:Object.fromEntries(Object.entries(entry.responses).map(([key,response])=>[key,(response as any).schema]))};
      // Older lifecycle emitters may omit the metadata used by compatibility adapters.
      if (lifecycleFields[name]) {
        signature.input = structuredClone(signature.input);
        for (const [key, schema] of Object.entries(lifecycleFields[name])) {
          expect(signature.input.properties[key]).toEqual(schema);
          expect(signature.input.required ?? []).not.toContain(key);
          delete signature.input.properties[key];
        }
      }
      if (name === 'prompt.submit') {
        expect(signature.input.properties.source).toEqual({type: 'string', enum: ['user', 'agent']});
        expect(signature.input.required).not.toContain('source');
        signature.input = structuredClone(signature.input);
        delete signature.input.properties.source;
        const rewrite = structuredClone(signature.responses.text) as any;
        expect(rewrite.properties.additionalContext).toEqual(promptNotes);
        expect(rewrite.required).not.toContain('additionalContext');
        delete rewrite.properties.additionalContext;
        signature.responses.text = rewrite;
        expect(signature.responses.block).toMatchObject({properties:{block:{type:'string'}},required:['block']});
        delete signature.responses.block;
      }
      if (name === 'prompt.submit' || name === 'tool.call') {
        expect(signature.input.properties.turnId).toEqual({ type: 'string' });
        expect(signature.input.required).not.toContain('turnId');
        signature.input = structuredClone(signature.input);
        delete signature.input.properties.turnId;
        if (name === 'tool.call') {
          const next = structuredClone(signature.responses.next) as any;
          expect(next.properties.turnId).toEqual({ type: 'string' });
          expect(next.required).not.toContain('turnId');
          delete next.properties.turnId;
          signature.responses.next = next;
        }
      }
      // Reviewed additive change in 0.19: existing calls omit cwd and keep their
      // original behavior. Check that this is the only change to the old shape.
      if(name==="service.agent.control"){
        expect(signature.input.properties.cwd).toEqual({type:"string",minLength:1});
        expect(signature.input.required??[]).not.toContain("cwd");
        signature.input=structuredClone(signature.input);delete signature.input.properties.cwd;
      }
      if (name === 'service.agent.spawn') {
        expect(signature.input.properties.outputSchema).toEqual({
          type: 'object', propertyNames: {type: 'string'}, additionalProperties: {},
        });
        expect(signature.input.properties.reasoningEffort).toEqual({
          type: 'string', pattern: '^[a-z][a-z0-9_-]{0,31}$',
        });
        expect(signature.input.properties.disallowedTools).toEqual({
          type: 'array', maxItems: 64, items: {type: 'string', minLength: 1, maxLength: 128},
        });
        expect(signature.input.properties.onProgress).toEqual({});
        expect(signature.input.properties.onActivity).toEqual({});
        expect(signature.input.properties.drainOnAbort).toEqual({ type: 'boolean' });
        expect(signature.input.properties.isolation).toEqual({ type: 'string', const: 'worktree' });
        expect(signature.input.properties.onWorktree).toEqual({});
        expect(signature.input.properties.onTokenBudgetExhausted).toEqual({});
        const agentTypeShape = z.toJSONSchema(subagentTypeNameSchema);
        delete agentTypeShape.$schema;
        expect(signature.input.properties.agentType).toEqual(agentTypeShape);
        expect(signature.input.properties.agentTypeRevision).toEqual({ type: 'string', pattern: '^[a-f0-9]{64}$' });
        expect(signature.input.required).not.toContain('outputSchema');
        expect(signature.input.required).not.toContain('reasoningEffort');
        expect(signature.input.required).not.toContain('disallowedTools');
        expect(signature.input.required).not.toContain('onProgress');
        expect(signature.input.required).not.toContain('onActivity');
        expect(signature.input.required).not.toContain('drainOnAbort');
        expect(signature.input.required).not.toContain('isolation');
        expect(signature.input.required).not.toContain('onWorktree');
        expect(signature.input.required).not.toContain('onTokenBudgetExhausted');
        expect(signature.input.required).not.toContain('agentType');
        expect(signature.input.required).not.toContain('agentTypeRevision');
        signature.input = structuredClone(signature.input);
        delete signature.input.properties.outputSchema;
        delete signature.input.properties.reasoningEffort;
        delete signature.input.properties.disallowedTools;
        delete signature.input.properties.onProgress;
        delete signature.input.properties.onActivity;
        delete signature.input.properties.drainOnAbort;
        delete signature.input.properties.isolation;
        delete signature.input.properties.onWorktree;
        delete signature.input.properties.onTokenBudgetExhausted;
        delete signature.input.properties.agentType;
        delete signature.input.properties.agentTypeRevision;
      }
      // Reviewed additive change in 0.20: omitted completion retains the
      // service shape; the workflows plugin owns the new delivery policy.
      if(name==='service.workflow.run'){
        expect(signature.input.properties.completion).toEqual({type:'string',enum:['wake','notify','none']});
        expect(signature.input.properties.resumeFromRunId).toEqual({type:'string',minLength:1,maxLength:64});
        expect(signature.input.required??[]).not.toContain('completion');
        expect(signature.input.required??[]).not.toContain('resumeFromRunId');
        signature.input=structuredClone(signature.input);
        delete signature.input.properties.completion;
        delete signature.input.properties.resumeFromRunId;
      }
      // Reviewed additive change in 0.22: user operations carry optional audit
      // correlation; omitted identifiers retain the original model-turn shape.
      if(['tool.call','tool.check','tool.result','model.usage'].includes(name)){
        expect(signature.input.properties.operationId).toEqual({type:'string'});
        expect(signature.input.required??[]).not.toContain('operationId');
        signature.input=structuredClone(signature.input);delete signature.input.properties.operationId;
        if(name==='tool.call'){
          const next=signature.responses.next as any;
          expect(next.properties.operationId).toEqual({type:'string'});
          expect(next.required??[]).not.toContain('operationId');
          signature.responses.next=structuredClone(next);delete (signature.responses.next as any).properties.operationId;
        }
      }
      // 0.32 adds a write precondition. Removing this optional field must
      // leave every previously frozen field and response unchanged.
      if (name === 'service.file.write') {
        expect(signature.input.properties.expectedHash).toEqual({anyOf: [
          {type: 'string', pattern: '^[a-f0-9]{64}$'}, {type: 'null'},
        ]});
        expect(signature.input.required).not.toContain('expectedHash');
        signature.input = structuredClone(signature.input);
        delete signature.input.properties.expectedHash;
      }
      if (name === 'service.file.read') {
        expect(signature.input.properties.format).toEqual({type: 'string', enum: ['text', 'image', 'notebook', 'notebook-outputs', 'notebook-image']});
        expect(signature.input.required).not.toContain('format');
        expect(signature.input.required).not.toContain('output');
        signature.input = structuredClone(signature.input);
        delete signature.input.properties.format;
        delete signature.input.properties.output;
      }
      if (name === 'service.file.readText') {
        expect(signature.input.properties.maxBytes).toEqual({type: 'integer', minimum: 1, maximum: 2 * 1024 * 1024});
        expect(signature.input.required).not.toContain('maxBytes');
        signature.input = structuredClone(signature.input);
        delete signature.input.properties.maxBytes;
      }
      // Reviewed additive 0.31: explicit model text preserves structured output
      // and exact replay; old records retain their existing reconstruction.
      if(name==='tool.result'){
        expect(signature.input.properties.modelText).toEqual({type:'string'});
        expect(signature.input.properties.input).toBeDefined();
        expect(signature.input.properties.additionalContext).toMatchObject({type:'array',maxItems:4,items:{type:'string',maxLength:2048}});
        expect(signature.input.properties.replacementModelText).toEqual({type:'string'});
        signature.input=structuredClone(signature.input);
        for (const field of ['modelText','input','additionalContext','replacementModelText']) {
          expect(signature.input.required??[]).not.toContain(field);
          delete signature.input.properties[field];
        }
      }
      // Reviewed additive change in 0.23: omitted profile retains the selected
      // model; auxiliary callers may resolve their own profile's hard capacity.
      if(name==='service.model.capabilities'){
        expect(signature.input.properties.profile).toEqual({type:'string'});
        expect(signature.input.required??[]).not.toContain('profile');
        signature.input=structuredClone(signature.input);delete signature.input.properties.profile;
      }
      // 0.34 adds the turn-local tool names. Direct callers may still omit them.
      // A missing marker still denotes an ordinary standalone policy check.
      if (name === 'tool.check') {
        expect(signature.input.properties.prepared).toEqual({type: 'boolean'});
        expect(signature.input.required ?? []).not.toContain('prepared');
        signature.input = structuredClone(signature.input);
        delete signature.input.properties.prepared;
      }
      if (name === 'service.agent.instructions') {
        expect(signature.input.properties.toolNames).toEqual({type: 'array', items: {type: 'string'}});
        expect(signature.input.required ?? []).not.toContain('toolNames');
        signature.input = structuredClone(signature.input);
        delete signature.input.properties.toolNames;
      }
      // Reviewed additive 0.29: finish policies can distinguish permission
      // refusal from execution failure; old callers may omit this evidence.
      if(name==='service.agent.finish'){
        const tool=signature.input.properties.tools.items;
        expect(tool.properties.denied).toEqual({type:'boolean'});
        expect(tool.required??[]).not.toContain('denied');
        signature.input=structuredClone(signature.input);delete signature.input.properties.tools.items.properties.denied;
      }
      // Reviewed additive change in 0.24: omitted scrollKeys preserves the
      // existing input/non-input key routes; only an explicit mode changes them.
      if(name==='service.ui.view'){
        expect(signature.input.properties.view.properties.scrollKeys).toEqual({type:'string',enum:['host','plugin']});
        expect(signature.input.properties.view.required??[]).not.toContain('scrollKeys');
        signature.input=structuredClone(signature.input);delete signature.input.properties.view.properties.scrollKeys;
        // Reviewed additive 0.27: absent table preserves every old text view.
        expect(signature.input.properties.view.required??[]).not.toContain('table');
        expect(signature.input.properties.view.properties.table.type).toBe('object');
        delete signature.input.properties.view.properties.table;
        // Reviewed additive 0.28: omitted tabs preserve existing view behavior.
        expect(signature.input.properties.view.required??[]).not.toContain('tabs');
        expect(signature.input.properties.view.properties.tabs.type).toBe('array');
        delete signature.input.properties.view.properties.tabs;
        // Reviewed additive 0.33: clients opt in to an advertised input action;
        // old views omit it and retain their original schema and behavior.
        const input=signature.input.properties.view.properties.input;
        expect(input.properties.submitAction).toEqual({type:'string',minLength:1,maxLength:64});
        expect(input.required??[]).not.toContain('submitAction');
        delete input.properties.submitAction;
      }
      expect(createHash('sha256').update(JSON.stringify(canonical(signature))).digest('hex'),
        `${name}: changed a frozen schema; preserve the old contract or explicitly review an additive baseline update`).toBe(old.sha256);
    }
  });

  it('normalizes reasoning effort and validates bounded, case-sensitive spawn tool names', () => {
    const input = resolve('service.agent.spawn')!.input;
    const prompt = 'Worker task';
    expect(input.parse({ prompt, reasoningEffort: '  X-HIGH ', disallowedTools: ['exec', 'Exec', 'exec'] })).toEqual({
      prompt, reasoningEffort: 'x-high', disallowedTools: ['exec', 'Exec', 'exec'],
    });
    for (const reasoningEffort of [' ', '9high', 'high two', 'x'.repeat(33), 4]) {
      expect(input.safeParse({ prompt, reasoningEffort }).success).toBe(false);
    }
    for (const disallowedTools of [[''], [' tool'], ['tool\n'], ['tool\u202E'], ['x'.repeat(129)], Array(65).fill('exec'), 'exec']) {
      expect(input.safeParse({ prompt, disallowedTools }).success).toBe(false);
    }
  });

  it('bounds worker progress to metadata and leaves observers in process', () => {
    const report = { tokens: 17, toolCalls: 2, currentTool: 'mcp__fixture.read', lastTool: { name: 'exec', ok: false } };
    expect(subagentProgressSchema.parse(report)).toEqual(report);
    expect(subagentProgressSchema.parse({ tokens: 0, toolCalls: 0 })).toEqual({ tokens: 0, toolCalls: 0 });
    for (const update of [{ tokens: -1 }, { tokens: Number.MAX_SAFE_INTEGER + 1 }, { toolCalls: 0.5 },
      { currentTool: 'exec\n' }, { currentTool: 'x'.repeat(129) }, { prompt: 'private' },
      { lastTool: { name: 'exec', ok: true, output: 'private' } }]) {
      expect(subagentProgressSchema.safeParse({ ...report, ...update }).success).toBe(false);
    }
    const onProgress = () => {};
    expect(resolve('service.agent.spawn')!.input.parse({ prompt: 'Work', onProgress })).toEqual({ prompt: 'Work', onProgress });
  });

  it('describes worktree leases using bounded metadata and an explicit isolation mode', () => {
    const state = { cwd: '/work/worktree', branch: 'compositor/worker', status: 'active' };
    expect(subagentWorktreeSchema.parse(state)).toEqual(state);
    for (const extra of [{ cwd: 'relative' }, { cwd: '/work/\nother' }, { branch: 'x'.repeat(256) },
      { status: 'deleted' }, { close() {} }]) {
      expect(subagentWorktreeSchema.safeParse({ ...state, ...extra }).success).toBe(false);
    }
    const schema = resolve('service.agent.spawn')!.input;
    const onWorktree = () => {};
    expect(schema.parse({ prompt: 'Work', isolation: 'worktree', onWorktree })).toEqual({ prompt: 'Work', isolation: 'worktree', onWorktree });
    expect(schema.safeParse({ prompt: 'Work', isolation: 'remote' }).success).toBe(false);
  });

  it('validates named subagents and their bounded configuration', () => {
    const role = { description: 'A test role', instructions: 'Do focused reviews.', allowedTools: ['read'], reasoningEffort: ' HIGH ' };
    expect(subagentTypesSchema.parse({ 'code-review': role })['code-review']).toEqual({ ...role, reasoningEffort: 'high' });
    for (const name of ['Code-review', 'x--y', 'x_', 'constructor', 'prototype', 'x'.repeat(65),
      'pack:constructor', 'pack:../review', 'pack::review', 'pack:review/', 'x'.repeat(251) + ':review']) {
      expect(subagentTypesSchema.safeParse({ [name]: role }).success).toBe(false);
    }
    for (const alternate of [{ instructions: '  ' }, { instructions: 'x'.repeat(16001) }, { allowedTools: Array(65).fill('read') },
      { viewInstructions: true }, { maxSteps: 129 }, { maxTokens: 1000001 }]) {
      expect(subagentTypesSchema.safeParse({ review: { ...role, ...alternate } }).success).toBe(false);
    }
    expect(subagentTypesSchema.safeParse(Object.fromEntries(Array.from({ length: 65 }, (_value, index) => [`role-${index}`, role]))).success).toBe(false);
    expect(resolve('service.agent.type')?.input.parse({ agentType: 'code-review' })).toEqual({ agentType: 'code-review' });
    const agentType = '@team/review-kit:security:code-review';
    expect(resolve('service.agent.type')?.input.parse({ agentType })).toEqual({ agentType });
    expect(resolve('service.agent.spawn')?.input.parse({ prompt: 'Review', agentType }))
      .toEqual({ prompt: 'Review', agentType });
  });
  it("has unique canonical names", () => {
    const names = catalog.map((e) => e.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("has unique aliases, and aliases never shadow canonical names", () => {
    const aliases = catalog.flatMap((e) => e.aliases ?? []);
    expect(new Set(aliases).size).toBe(aliases.length);
    for (const a of aliases) expect(byName.has(a)).toBe(false);
  });

  it("canonical name resolves to itself; alias resolves to its event", () => {
    expect(resolve("tool.call")?.name).toBe("tool.call");
    expect(resolve("classic.PreToolUse")?.name).toBe("tool.call");
    expect(resolve("nope.missing")).toBeUndefined();
  });

  it("namespace matches the name prefix", () => {
    for (const e of catalog) {
      expect(namespaceOf(e.name)).toBe(e.name.slice(0, e.name.indexOf(".")));
    }
  });

  it("every event is frozen and carries a since version", () => {
    for (const e of catalog) {
      expect(e.frozen).toBe(true);
      expect(e.since).toMatch(/^\d+\.\d+\.\d+$/);
      expect(e.version).toBeGreaterThanOrEqual(1);
    }
  });

  it("input and response schemas parse sample payloads", () => {
    for (const e of catalog) {
      const sample = e.input.parse(minimalSample(e.input));
      expect(sample).toBeDefined();
      for (const response of e.responses) {
        expect(response.schema.safeParse(minimalSample(response.schema)).success,
          `${e.name} response ${response.kind}`).toBe(true);
      }
    }
  });

  it("preserves omitted unknown payloads and primitive defaults without weakening typed fields", () => {
    expect(byName.get("service.model.complete")!.input.parse({plugin:"test"})).toEqual({plugin:"test"});
    expect(byName.get("tool.call")!.responses.find(r=>r.kind==="result")!.schema.parse({})).toEqual({});
    expect(byName.get("service.storage.read")!.input.parse({plugin:"test",key:"item"})).toEqual({plugin:"test",key:"item",scope:"project"});
    expect(byName.get("service.storage.read")!.input.safeParse({plugin:"test"}).success).toBe(false);
    expect(byName.get("service.storage.read")!.input.safeParse({plugin:"test",key:"item",scope:"invalid"}).success).toBe(false);
  });

  it("publishes actual JSON Schema constraints instead of opaque placeholders", () => {
    const generated=JSON.parse(readFileSync(new URL("../../../schema/events.json",import.meta.url),"utf8"));
    const read=generated.events["service.storage.read"].input;
    expect(read.type).toBe("object");
    expect(read.required).toEqual(expect.arrayContaining(["plugin","key"]));
    expect(read.properties.scope.default).toBe("project");
    expect(read.properties.key.minLength).toBe(1);
    const questionnaire=generated.events["service.ui.questionnaire"].input;
    expect(questionnaire.properties.questions).toMatchObject({type:"array",minItems:1,maxItems:8});
    expect(generated.events["service.ui.view"].input.properties.view.properties.input.properties.label.maxLength).toBe(60);
    expect(JSON.stringify(generated)).not.toContain('"note":"opaque"');
  });

  it("every alias and every canonical name is reachable via byAnyName", () => {
    expect(byAnyName.size).toBe(catalog.length + catalog.flatMap((e) => e.aliases ?? []).length);
  });
});

/** Generate structural samples through the public JSON Schema API, then let
 * Zod validate every sample (including refinements); unsupported kinds fail. */
function minimalSample(schema: z.ZodType): unknown {
  let serial = 0;
  function sample(node: z.core.JSONSchema.JSONSchema): unknown {
    if ("default" in node) return node.default;
    if ("const" in node) return node.const;
    if (node.enum) return node.enum[0];
    if (node.anyOf) return sample(node.anyOf[0]);
    if (node.oneOf) return sample(node.oneOf[0]);
    if (Array.isArray(node.type)) return sample({...node,type:node.type[0]});
    switch (node.type) {
      case "object": return Object.fromEntries((node.required ?? []).map(key =>
        [key, sample(node.properties![key] as z.core.JSONSchema.JSONSchema)]));
      case "string":
        if (node.format === 'uuid') return '53b3367d-4da2-43a0-a16e-7ac35e57914c';
        if (node.pattern === '^[1-9]\\d*$') return String(++serial);
        return node.pattern === '^[a-f0-9]{64}$' ? 'a'.repeat(64) : `sample${++serial}`.padEnd(node.minLength ?? 0,"x");
      case "integer": case "number": return Math.max(node.minimum ?? 1, typeof node.exclusiveMinimum === "number" ? node.exclusiveMinimum + 1 : 1);
      case "boolean": return false;
      case "null": return null;
      case "array": return Array.from({length:node.minItems ?? 0},()=>sample(node.items as z.core.JSONSchema.JSONSchema));
      case undefined: return null; // unknown/any are JSON-unconstrained.
      default: throw Error(`Add a sample generator for ${node.type}`);
    }
  }
  return sample(z.toJSONSchema(schema,{io:"input",unrepresentable:"any"}));
}
