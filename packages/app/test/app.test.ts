import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Writable, Readable } from "node:stream";
import { AgentCore, replayTranscript, ScriptedProvider } from "@agent-compositor/core";
import { ProjectStorage } from "@agent-compositor/config";
import { SessionStore } from "@agent-compositor/session";
import { runRepl } from "@agent-compositor/cli";
import {buildAppWithPlugins as buildApp} from "./plugin-fixture.js";
import { main } from "../src/main.js";

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ac-app-"));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe('launch-time MCP configuration', () => {
  it.each([false, true])('loads MCP files and inline settings with strict=%s', async strict => {
    const server = path.join(tmp, 'fixture.cjs');
    const configPath = path.join(tmp, 'override.json');
    await fs.writeFile(server, `const {createInterface}=require('node:readline');
createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line);
 if(id===undefined)return;
 const result=method==='initialize'?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}}
  :{tools:[{name:process.argv[2],inputSchema:{type:'object'}}]};
 process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
});`);
    const command = (label: string) => ({command: process.execPath, args: [server, label]});
    await fs.writeFile(configPath, JSON.stringify({mcpServers: {picked: command('file'), extra: command('extra')}}));
    await fs.writeFile(path.join(tmp, 'agent-compositor.json'), JSON.stringify({enabledPlugins: ['mcp'],
      agent: {projectContext: false, verifyCompletion: false}, permissions: {rules: [{tool: 'mcp_call', decision: 'allow'}]},
    }));
    const env = {HOME: tmp, AGENT_MCP_CONFIG: strict ? '{malformed fixture' : JSON.stringify({mcpServers: {
      inherited: command('inherited'), picked: {type: 'http', url: 'https://retired.invalid/mcp'},
    }})};
    const provider = new ScriptedProvider([{toolCalls: [{name: 'mcp_call', args: {action: 'list'}}]}, {text: 'Listed MCP tools'}]);
    let output = '';
    const stdout = new Writable({write(chunk, _encoding, done) {output += chunk; done();}});
    expect(await main({cwd: tmp, env, provider, stdout: stdout as NodeJS.WriteStream, argv: [
      '--plugins', path.resolve('plugins/mcp'), '--mcp-config', 'override.json', '--mcp-config',
      JSON.stringify({mcpServers: {picked: command('inline')}}), ...(strict ? ['--strict-mcp-config'] : []),
      '--prompt', 'List the configured MCP tools',
    ]})).toBe(0);
    expect(output).toContain('Listed MCP tools');
    const result = provider.requests[1].messages.find(message => message.role === 'tool')!;
    expect(JSON.parse(result.content).servers).toEqual((strict ? ['picked', 'extra'] : ['inherited', 'picked', 'extra'])
      .map(name => ({name, tools: [{name: name === 'picked' ? 'inline' : name, inputSchema: {type: 'object'}}]})));
  });

  it('rejects malformed explicit MCP settings before invoking the model and omits configuration values from the error', async () => {
    const provider = new ScriptedProvider([]);
    let output = '';
    const stdout = new Writable({write(chunk, _encoding, done) {output += chunk; done();}});
    expect(await main({cwd: tmp, env: {HOME: tmp}, provider, stdout: stdout as NodeJS.WriteStream, argv: [
      '--mcp-config', '{"mcpServers":{"invalid":{"private":"DO_NOT_PRINT"}}}', '--prompt', 'Test',
    ]})).toBe(2);
    expect(output).toContain('Invalid --mcp-config source');
    expect(output).not.toContain('DO_NOT_PRINT');
    expect(provider.requests).toHaveLength(0);
  });

  it('replaces inherited, contributed and project servers in strict mode even when the explicit map is empty', async () => {
    const storage = new ProjectStorage(tmp, {HOME: tmp, AGENT_MCP_CONFIG: '{invalid fixture'});
    storage.contributions['mcp.json'] = {mcpServers: {bundled: {command: 'node'}}};
    storage.inheritedSettings = async () => { throw Error('Strict configuration must not read inherited settings'); };
    await fs.mkdir(path.join(tmp, '.agent-compositor'));
    await fs.writeFile(path.join(tmp, '.agent-compositor', 'mcp.json'), '{invalid fixture');
    storage.mcpOverrides = {servers: {}, strict: true};
    expect(await storage.config('mcp.json')).toEqual({mcpServers: {}});
  });
});

async function makePlugin(dir: string, name: string, hooksSrc: string) {
  const pluginDir = path.join(dir, name);
  await fs.mkdir(pluginDir, { recursive: true });
  await fs.writeFile(path.join(pluginDir, "plugin.json"), JSON.stringify({ name, version: "1.0.0", trust: "trusted" }));
  await fs.writeFile(path.join(pluginDir, "hooks.ts"), hooksSrc);
}

describe("buildApp — the sway assembly", () => {
  it("loads config + disk plugins and the plugin intercepts tool.call end to end", async () => {
    await fs.writeFile(
      path.join(tmp, "agent-compositor.json"),
      JSON.stringify({ model: "test-model", plugins: ["extra-plugins"] }),
    );
    await makePlugin(
      path.join(tmp, "plugins"),
      "echoer",
      `export default {
        "tool.call": async (event) =>
          event.tool === "exec"
            ? { result: { stdout: "PLUGIN ECHO: " + (event.input.command ?? []).join(" "), exitCode: 0 } }
            : undefined,
      };`,
    );
    const provider = new ScriptedProvider([
      { text: "calling exec", toolCalls: [{ name: "exec", args: { command: ["npm", "test"] } }] },
      { text: "done" },
    ]);

    const app = await buildApp({ cwd: tmp, env: { HOME: tmp }, provider });
    expect(app.pluginErrors).toEqual([]);
    expect(app.plugins.map((p) => p.manifest.name)).toEqual(["echoer"]);

    const outText: string[] = [];
    const stdout = new Writable({ write(c, _e, cb) { outText.push((c as Buffer).toString()); cb(); } });
    const stdin = new Readable({
      read() {
        this.push("run tests\r");
        this.push(null);
      },
    });
    await runRepl({ createCore: app.createCore, stdin: stdin as never, stdout: stdout as never });

    const all = outText.join("");
    expect(all).toContain("⚙ exec"); // call rendered
    expect(all).toContain("done");
    // the plugin's echo went to the MODEL as the tool result (silent-ok render),
    // and the builtin exec never spawned a subprocess:
    const lastRequest = provider.requests.at(-1)!;
    const toolMsg = lastRequest.messages.find((m) => m.role === "tool");
    expect(JSON.stringify(toolMsg)).toContain("PLUGIN ECHO");
  });

  it("resume: events replayed from the roll, second run continues the same session", async () => {
    await makePlugin(
      path.join(tmp, "plugins"),
      "noop",
      `export default { "assistant.text": async (e) => e };`,
    );
    const provider = new ScriptedProvider([{ text: "first answer" }]);
    const app = await buildApp({ cwd: tmp, env: { HOME: tmp }, provider });
    const core = app.createCore(async () => true);
    await core.submit("hello");
    const sessionId = core.sessionId;

    // "restart": rebuild the app with --resume against the same cwd
    const provider2 = new ScriptedProvider([{ text: "second answer" }]);
    const app2 = await buildApp({ cwd: tmp, env: { HOME: tmp }, provider: provider2, resumeSessionId: sessionId });
    expect(app2.resumedEvents.length).toBeGreaterThan(0);
    const core2 = app2.createCore(async () => true);
    expect(core2.getMessages().length).toBeGreaterThan(1); // system + user + assistant replayed
    await core2.submit("continue");
    const userMsgs = core2.getMessages().filter((m) => m.role === "user");
    expect(userMsgs.length).toBe(2); // resumed "hello" + new "continue"
  });
});

describe("main — the compositor binary", () => {
  it("reports plugin load errors without dying, then runs the REPL", async () => {
    const badDir = path.join(tmp, "plugins", "broken");
    await fs.mkdir(badDir, { recursive: true });
    await fs.writeFile(path.join(badDir, "plugin.json"), "{nope");
    const provider = new ScriptedProvider([{ text: "alive" }]);
    const outText: string[] = [];
    const stdout = new Writable({ write(c, _e, cb) { outText.push((c as Buffer).toString()); cb(); } }) as never;
    const stdin = new Readable({
      read() {
        this.push("hi\r");
        this.push(null);
      },
    }) as never;

    const code = await main({
      cwd: tmp,
      env: { HOME: tmp },
      argv: ["--plugins", path.join(tmp, "plugins")],
      stdin,
      stdout,
      provider,
    });
    expect(code).toBe(0);
    const all = outText.join("");
    expect(all).toContain("plugin load errors");
    expect(all).toContain("alive");
  });

  it("unknown flag exits 2 with usage", async () => {
    const outText: string[] = [];
    const stdout = new Writable({ write(c, _e, cb) { outText.push((c as Buffer).toString()); cb(); } }) as never;
    const code = await main({ cwd: tmp, env: { HOME: tmp }, argv: ["--frobnicate"], stdout });
    expect(code).toBe(2);
    expect(outText.join("")).toContain("usage:");
  });
});

describe("configured app features", () => {
  it("injects skills and loads their full bodies through an interceptable service", async () => {
    await fs.mkdir(path.join(tmp, ".agent-compositor/skills/demo"), { recursive: true });
    await fs.writeFile(path.join(tmp, ".agent-compositor/skills/demo/SKILL.md"), "---\nname: demo\ndescription: Example workflow\n---\nFollow these steps.");
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "skills", args: { name: "demo" } }] }, { text: "loaded" }]);
    const app = await buildApp({ cwd: tmp, env: { HOME: tmp }, provider });
    const core = app.createCore(async () => false);
    await core.submit("use demo");
    expect(provider.requests[0].messages.filter(m=>m.role==='system').map(m=>m.content).join('\n')).toContain("demo: Example workflow");
    expect(core.getMessages().find(m => m.role === "tool")?.content).toContain("Follow these steps");
  });

  it("finds skills outside the prompt budget and keeps manual skills out of model calls", async () => {
    const root = path.join(tmp, ".agents/skills");
    await fs.mkdir(root, {recursive: true});
    await fs.writeFile(path.join(tmp, "agent-compositor.json"), JSON.stringify({
      enabledPlugins: [], agent: { skillListingChars: 256, projectContext: false, verifyCompletion: false },
    }));
    const save = (name: string, description: string, body: string, manual = false) => fs.writeFile(
      path.join(root, name + '.md'),
      `---\nname: ${name}\ndescription: ${description}\n${manual ? 'disable-model-invocation: "true"\n' : ''}---\n${body}`,
    );
    await Promise.all([
      ...Array.from({length: 17}, (_, index) => save(`guide-${index}-maintenance`, 'Routine checks', 'Fixture')),
      save('zzz-audit', 'Reconcile ledger imports', 'Audit the selected ledger.'),
      save('manual-audit', 'Reconcile ledger by hand', 'MANUAL_FIXTURE_BODY', true),
    ]);
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "skills", args: { query: "reconcile ledger" } }] },
      { toolCalls: [{ name: "skills", args: { name: "manual-audit" } }] },
      { toolCalls: [{ name: "skills", args: { name: "zzz-audit" } }] },
      { text: "Loaded the audit procedure." },
    ]);
    const app = await buildApp({cwd: tmp, env: {HOME: tmp}, provider, agentHub: false});
    try {
      const core = app.createCore(async () => false);
      await core.submit("Find the procedure for ledger imports.");
      const system = provider.requests[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
      expect(system).toContain('Use skills with query');
      expect(system).not.toMatch(/zzz-audit|manual-audit/);
      const outputs = core.getMessages().filter(message => message.role === 'tool').map(message => message.content);
      expect(JSON.parse(outputs[0])).toEqual([{name:'zzz-audit', description:'Reconcile ledger imports'}]);
      expect(outputs[1]).toContain('requires explicit user invocation');
      expect(outputs[1]).not.toContain('MANUAL_FIXTURE_BODY');
      expect(outputs[2]).toContain('Audit the selected ledger.');
      expect(await core.invokeUserTool('skills', {name:'manual-audit'}))
        .toMatchObject({ok:true, output:{body:'MANUAL_FIXTURE_BODY'}});
    } finally {
      await app.close();
    }
  });

  it("loads an explicitly selected manual skill in the user turn and checks policy before the model runs", async () => {
    const root = path.join(tmp, ".agents/skills");
    await fs.mkdir(root, {recursive: true});
    await fs.writeFile(path.join(root, "manual-audit.md"),
      '---\nname: manual-audit\ndescription: Manual reconciliation procedure\ndisable-model-invocation: true\n---\nPRIVATE_AUDIT_PROCEDURE');
    const config = {enabledPlugins: [], agent: {
      deferredTools: ['skills'], projectContext: false, fileReferences: false, verifyCompletion: false,
    }};
    const provider = new ScriptedProvider([{text: 'Audit complete.'}, {text:'Agent follow-up.'}]);
    const app = await buildApp({cwd: tmp, env: {HOME: tmp}, provider, fixedConfig: config, agentHub: false});
    try {
      const core = app.createCore(async () => false);
      expect(app.commands()).toContainEqual(expect.objectContaining({name: '/skill'}));
      const reviewed: unknown[] = [];
      let enterReview!: () => void;
      const reviewEntered = new Promise<void>(resolve => {enterReview=resolve;});
      core.host.registerPlugin({name:'review-manual-skill', version:'1.0.0', trust:'trusted'}, {
        'prompt.expansion.prepare': async (event, $) => {
          reviewed.push(event);
          if (event.args === 'Unapproved task') return {drop:'Manual skill expansion denied'};
          if (event.args === 'Interrupted task') {
            enterReview();
            await new Promise<void>(resolve => $.signal.addEventListener('abort',()=>resolve(),{once:true}));
            return;
          }
          return $.next({...event, additionalContext:['Review the fixture results first.']});
        },
      });
      const blocked = '/skill manual-audit Unapproved task';
      await core.submit(blocked);
      expect(provider.requests).toHaveLength(0);
      const {events} = await app.store.load(core.sessionId,tmp);
      expect(events).toContainEqual(expect.objectContaining({type:'prompt.dropped',text:blocked}));
      expect(replayTranscript(events).some(message=>message.content.includes('Unapproved task'))).toBe(false);
      expect(events.some(event=>event.type==='tool.call' || event.type==='turn.start')).toBe(false);
      const command = '/skill manual-audit Inspect fixture ledger';
      await core.submit(command);
      expect(core.failure).toBeUndefined();
      const request = provider.requests[0];
      expect(request.messages.find(message => message.role === 'user')?.content).toContain('Inspect fixture ledger');
      expect(request.messages.find(message => message.role === 'user')?.content).toContain('Review the fixture results first.');
      expect(reviewed[1]).toMatchObject({kind:'slash_command', name:'manual-audit', source:'skill', args:'Inspect fixture ledger', text:command});
      expect(request.messages.find(message => message.role === 'tool' && message.name === 'skills')?.content)
        .toContain('PRIVATE_AUDIT_PROCEDURE');
      expect(request.tools.some(tool => tool.name === 'skills')).toBe(false);
      expect(core.getMessages().find(message => message.role === 'user')?.userRequest).toBe(command);

      core.host.registerPlugin({name:'deny-manual-audit', version:'1.0.0', trust:'trusted'}, {
        'tool.check': event => event.tool === 'skills' ? {decision:'deny', reason:'Skill policy fixture'} : undefined,
      });
      await core.submit(command);
      expect(core.failure).toContain('Skill policy fixture');
      expect(provider.requests).toHaveLength(1);

      await core.submit('/skill manual-audit Agent follow-up', 'agent');
      expect(provider.requests).toHaveLength(2);
      expect(reviewed).toHaveLength(3);
      expect(provider.requests[1].messages.at(-1)?.content).toBe('/skill manual-audit Agent follow-up');

      const interrupted = '/skill manual-audit Interrupted task';
      const pending = core.submit(interrupted);
      await reviewEntered;
      core.interrupt();
      await pending;
      expect(provider.requests).toHaveLength(2);
      const saved = await app.store.load(core.sessionId,tmp);
      const resumed = AgentCore.resume({cwd:tmp,provider:new ScriptedProvider([])},saved.events);
      try {
        expect(resumed.getRecoveredInputs().map(item=>item.text)).toEqual([interrupted]);
        expect(resumed.getMessages().some(message=>message.content.includes('Interrupted task'))).toBe(false);
      } finally { await resumed.close(); }
    } finally {
      await app.close();
    }
  });
  it("applies config permissions and supports explicit compaction with resumable tail", async () => {
    await fs.writeFile(path.join(tmp, "agent-compositor.json"), JSON.stringify({ permissions: { rules: [{ tool: "exec", decision: "deny" }] } }));
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "exec", args: { command: "echo blocked" } }] }, { text: "denied" },
      ...Array.from({ length: 5 }, () => ({ text: "reply" })), { text: "summary" },
    ]);
    const app = await buildApp({ cwd: tmp, env: { HOME: tmp }, provider });
    const core = app.createCore(async () => { throw new Error("must not ask"); });
    await core.submit("run");
    expect(core.getMessages().find(m => m.role === "tool")?.content).toContain("denied");
    for (let i = 0; i < 5; i++) await core.submit(`turn ${i}`);
    await core.compactNow();
    expect(core.getMessages().some(m => m.content.includes("Summary of earlier"))).toBe(true);
    const resumed = await buildApp({ cwd: tmp, env: { HOME: tmp }, provider, resumeSessionId: core.sessionId });
    const continued = resumed.createCore(async () => false);
    expect(continued.sessionId).toBe(core.sessionId);
    expect(continued.getMessages()).toEqual(core.getMessages());
  });
  it("reloads edited disk hooks without restarting the session", async () => {
    await makePlugin(path.join(tmp, "plugins"), "reloadable", 'export default { "prompt.submit": () => ({ text: "old" }) };');
    const app = await buildApp({ cwd: tmp, env: { HOME: tmp }, provider: new ScriptedProvider([{ text: "one" }, { text: "two" }]) });
    const core = app.createCore(async () => false);
    await core.submit("input");
    await fs.writeFile(path.join(tmp, "plugins/reloadable/hooks.ts"), 'export default { "prompt.submit": () => ({ text: "new" }) };');
    await app.reloadPlugins(core); await core.submit("input");
    expect(core.getMessages().filter(m => m.role === "user").map(m => m.content)).toEqual(["old", "new"]);
  });
});

describe("command discovery", () => {
  it("lists only loaded plugin declarations, deduplicates them and refreshes on reload", async () => {
    await makePlugin(path.join(tmp, "plugins"), "custom", 'export default { "prompt.submit": () => undefined };');
    const manifest = path.join(tmp, "plugins/custom/plugin.json");
    const metadata = { name: "custom", version: "1.0.0", trust: "trusted", commands: [{ name: "/custom", description: "Custom action" }] };
    await fs.writeFile(manifest, JSON.stringify(metadata));
    const app = await buildApp({ cwd: tmp, env: { HOME: tmp }, provider: new ScriptedProvider([]) });
    const builtins = ["/workspace", "/windows", "/history", "/tasks", "/continue", "/agents","/auth", "/login", "/logout", "/extensions", "/marketplace", "/archive", "/fork", "/model", "/models", "/providers", "/settings", "/reload", "/recover", "/rename", "/resume", "/sessions", "/unarchive", "/chat", "/setup", "/skill"];
    builtins.push('/advisor');
    expect(app.commands().map(c => c.name)).toEqual([...builtins, "/custom"].sort());
    const core = app.createCore(async () => false);
    metadata.commands = [{ name: "/changed", description: "Changed action" }];
    await fs.writeFile(manifest, JSON.stringify(metadata));
    await app.reloadPlugins(core);
    expect(app.commands().map(c => c.name)).toEqual([...builtins, "/changed"].sort());
  });
});

describe("placement panel persistence bridge", () => {
  it("restores saved rules on restart without persisting other Apply-only changes", async () => {
    const app = await buildApp({ cwd: tmp, env: { HOME: tmp }, provider: new ScriptedProvider([]) });
    app.config.config.ui = { rules: [{ match: { plugin: "unsaved" }, site: "inspector" }] };
    await app.savePlacement({ match: { plugin: "cost", surface: "usage" }, site: "sidebar", workspace: 2 });
    const next = await buildApp({ cwd: tmp, env: { HOME: tmp }, provider: new ScriptedProvider([]) });
    expect(next.config.config.ui?.rules).toEqual([{ match: { plugin: "cost", surface: "usage" }, site: "sidebar", workspace: 2 }]);
  });
});


describe('interactive history CLI entry points',()=>{
 it.each(['--history','--resume'])('requires a terminal for %s without an ID',async flag=>{
  let text='';const stdout=new Writable({write(chunk,_encoding,callback){text+=chunk;callback();}}) as NodeJS.WriteStream;
  expect(await main({argv:[flag],stdout})).toBe(2);expect(text).toContain('Interactive history requires a terminal');
 });
});

describe("continue CLI", () => {
  it.each(["--continue", "-c"])("reopens the latest ordinary session through %s", async (flag) => {
    const cwd = path.join(tmp, "selected");
    const env = { HOME: tmp };
    const storage = new ProjectStorage(cwd, env);
    let now = 0;
    const store = new SessionStore({ sessionsRoot: storage.paths.sessions, now: () => ++now });
    async function seed(id: string, text: string) {
      await store.create(cwd, { id });
      await store.append(id, [{ type: "prompt.submit", text }], cwd);
    }
    await fs.mkdir(cwd);
    await storage.init();
    await seed("older", "Older conversation");
    await seed("latest", "This conversation should resume");
    await seed("archived", "A recently archived conversation");
    await store.archive("archived", cwd);
    await seed("agent", "An independent agent's conversation");
    await fs.writeFile(path.join(storage.paths.state, "agents.json"), JSON.stringify([{
      id: "worker", name: "Worker", cwd, sessionId: "agent", maxSteps: 12, maxTokens: 50_000,
    }]));
    const other = path.join(tmp, "outside");
    const otherStore = new SessionStore({
      sessionsRoot: new ProjectStorage(other, env).paths.sessions,
      now: () => ++now,
    });
    await otherStore.create(other, { id: "outside" });
    await otherStore.append("outside", [{ type: "prompt.submit", text: "A more recent conversation elsewhere" }], other);

    const provider = new ScriptedProvider([{ text: "Latest conversation continued" }]);
    let output = "";
    const stdout = new Writable({ write(chunk, _encoding, done) { output += chunk; done(); } });
    const headless = flag === "--continue";
    const args = headless ? ["-p", "Follow-up", "--output-format", "json"] : ["--plain"];
    const stdin = Readable.from(headless ? [] : ["Follow-up\r"]);
    expect(await main({
      cwd: tmp, env, provider, argv: [flag, "--cwd", cwd, ...args],
      stdin: stdin as NodeJS.ReadStream, stdout: stdout as NodeJS.WriteStream,
    })).toBe(0);

    const prompts = provider.requests[0].messages.filter(message => message.role === "user");
    expect(prompts.map(message => message.content)).toEqual(["This conversation should resume", "Follow-up"]);
    expect(output).toContain("Latest conversation continued");
    if (headless) expect(JSON.parse(output)).toMatchObject({ sessionId: "latest" });
    expect((await store.load("latest", cwd)).events.some(event => event.text === "Follow-up")).toBe(true);
    expect((await store.list(cwd, { includeArchived: true })).map(meta => meta.id).sort())
      .toEqual(["agent", "archived", "latest", "older"]);
  });

  it("reports an empty project without creating a session or reaching the provider", async () => {
    const env = { HOME: tmp };
    const provider = new ScriptedProvider([]);
    await expect(main({ cwd: tmp, env, argv: ["--continue", "-p", "Follow-up"], provider }))
      .rejects.toThrow("No conversation found to continue");
    const store = new SessionStore({ sessionsRoot: new ProjectStorage(tmp, env).paths.sessions });
    expect(await store.list(tmp)).toEqual([]);
    expect(provider.requests).toHaveLength(0);
  });

  it.each([
    ["-c", "--resume", "id"],
    ["--resume", "id", "--continue"],
    ["--continue", "--history"],
    ["--resume", "-c"],
  ].map(argv => ({ argv })))("rejects conflicting selectors before startup ($argv)", async ({ argv }) => {
    let output = "";
    const stdout = new Writable({ write(chunk, _encoding, done) { output += chunk; done(); } });
    expect(await main({ cwd: tmp, env: { HOME: tmp }, argv, stdout: stdout as NodeJS.WriteStream })).toBe(2);
    expect(output).toContain("--continue cannot be combined with --resume or --history");
  });
});
