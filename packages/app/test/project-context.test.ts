import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkspaceAccess } from "@agent-compositor/tools";
import { ScriptedProvider } from "@agent-compositor/core";
import { buildApp } from "../src/build.js";
import { activeReference, expandReferences, projectInstructions, referenceFiles } from "../src/project-context.js";

const temporary: string[] = [];
afterEach(async () => { for (const root of temporary.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "reference-boundaries-"))); temporary.push(root);
  const primary = join(root, "primary"), other = join(root, "other project");
  await mkdir(primary); await mkdir(other);
  const workspace = new WorkspaceAccess(primary, root);
  return { root, primary, other, workspace, options: { workspace, attach: (path: string) => workspace.add(path) } };
}

describe("reference parsing and context limits", () => {
  it("expands recursive instruction imports once while skipping examples and files outside its workspace", async () => {
    const f = await fixture();
    const docs = join(f.primary, "docs");
    await mkdir(docs);
    await mkdir(join(docs, "nested"));
    await writeFile(join(f.primary, "CLAUDE.md"), [
      "@docs/guide.md",
      '@"docs/with spaces.md"',
      "@docs/escaped\\ space.md#section",
      "@docs/alias.md",
      "@docs/missing.md",
      "@docs/external.md",
      `@${join(f.other, "outside.md")}`,
      "`@docs/inline.md`",
      "<!-- @docs/comment.md -->",
      "",
      "```text",
      "@docs/fenced.md",
      "```",
    ].join("\n"));
    await writeFile(join(docs, "guide.md"), "PRIMARY_GUIDE\n@nested/deep.md\n@../CLAUDE.md");
    await writeFile(join(docs, "nested", "deep.md"), "DEEP_INSTRUCTIONS\n@../guide.md");
    await writeFile(join(docs, "with spaces.md"), "QUOTED_INSTRUCTIONS");
    await writeFile(join(docs, "escaped space.md"), "ESCAPED_INSTRUCTIONS");
    await mkdir(join(f.primary, ".agent-compositor"));
    await writeFile(join(f.primary, ".agent-compositor", "AGENTS.md"), "@../docs/workspace-guide.md");
    await writeFile(join(docs, "workspace-guide.md"), "WORKSPACE_CONFIG_IMPORT");
    await writeFile(join(docs, "inline.md"), "INLINE_ONLY_CONTENT");
    await writeFile(join(docs, "comment.md"), "COMMENT_ONLY_CONTENT");
    await writeFile(join(docs, "fenced.md"), "FENCED_ONLY_CONTENT");
    await writeFile(join(f.other, "outside.md"), "EXTERNAL_CONTENT");
    await symlink(join(docs, "guide.md"), join(docs, "alias.md"));
    await symlink(join(f.other, "outside.md"), join(docs, "external.md"));

    const output = await projectInstructions(f.primary);
    expect(output.match(/PRIMARY_GUIDE/g)).toHaveLength(1);
    expect(output.match(/DEEP_INSTRUCTIONS/g)).toHaveLength(1);
    expect(output.match(/QUOTED_INSTRUCTIONS/g)).toHaveLength(1);
    expect(output).toContain("ESCAPED_INSTRUCTIONS");
    expect(output).toContain("WORKSPACE_CONFIG_IMPORT");
    expect(output).not.toMatch(/INLINE_ONLY_CONTENT|COMMENT_ONLY_CONTENT|FENCED_ONLY_CONTENT|EXTERNAL_CONTENT/);
  });

  it("loads Claude rules by file path and applies their relative patterns and exclusions", async () => {
    const f = await fixture();
    const rules = join(f.primary, ".claude", "rules");
    await mkdir(join(rules, "languages"), { recursive: true });
    await mkdir(join(f.primary, "src", "generated"), { recursive: true });
    await writeFile(join(rules, "general.md"), "General repo rule");
    await writeFile(join(rules, "languages", "frontend.md"), [
      "---", "paths:", "  - '/src/**/*.{ts,tsx}'", "  - '!/src/generated/**'", "---", "Frontend rule",
    ].join("\r\n"));
    await writeFile(join(rules, "locations.md"), "---\npaths: 'src/猫.ts, src/settings/**'\n---\nLocation rule");
    await writeFile(join(rules, "restricted.md"), "---\npaths: 'src/**'\n---\nRestricted rule");
    for (const path of ["src/plain.js", "src/generated/schema.ts", "src/猫.ts", "src/view.tsx"])
      await writeFile(join(f.primary, path), "file contents");

    const startup = await projectInstructions(f.primary);
    expect(startup).toContain("General repo rule");
    expect(startup).not.toMatch(/Frontend rule|Location rule|Restricted rule/);
    const options = { ...f.options, authorize: async (path: string) => {
      if (path === join(rules, "restricted.md")) throw Error("Denied by fixture");
    } };
    const unrelated = await expandReferences(f.primary, "@src/plain.js @src/generated/schema.ts", options);
    expect(unrelated.text).toContain("General repo rule");
    expect(unrelated.text).not.toMatch(/Frontend rule|Location rule|Restricted rule/);
    const matched = await expandReferences(f.primary, "@src/plain.js @src/猫.ts @src/view.tsx", options);
    expect(matched.text.match(/Frontend rule/g)).toHaveLength(1);
    expect(matched.text.match(/Location rule/g)).toHaveLength(1);
    expect(matched.text).not.toContain("Restricted rule");
  });

  it("rejects malformed rule scope and keeps the rule directory inside the workspace", async () => {
    const f = await fixture();
    const local = join(f.primary, ".claude", "rules");
    await mkdir(local, { recursive: true });
    await writeFile(join(local, "bad.md"), "---\npaths: 123\n---\nMust not become unconditional");
    await expect(projectInstructions(f.primary)).rejects.toThrow("Rule paths must be a string or a list of strings");
    const external = join(f.other, "rules");
    await mkdir(external);
    await writeFile(join(external, "external.md"), "Must not cross the workspace");
    await rm(local, { recursive: true });
    await symlink(external, local, "dir");
    await expect(projectInstructions(f.primary)).rejects.toThrow("Symlink escapes project");
  });

  it('frames and marks bounded previews instead of silently cutting file blocks',async()=>{
    const f=await fixture();await writeFile(join(f.primary,'one.txt'),'a'.repeat(80000));await writeFile(join(f.primary,'two.txt'),'b'.repeat(80000));
    const prompt='Compare @one.txt with @two.txt',result=await expandReferences(f.primary,prompt,f.options);
    expect(Buffer.byteLength(result.text.slice(prompt.length),'utf8')).toBeLessThanOrEqual(16000);
    expect(result.text.match(/<file path=/g)).toHaveLength(2);expect(result.text.match(/<\/file>/g)).toHaveLength(2);
    expect(result.text).toContain('Preview truncated');expect(result.text).toContain('Native read arguments');expect(result.text.startsWith(prompt)).toBe(true);
  });
  it('keeps preview Unicode intact under a smaller byte budget',async()=>{
    const f=await fixture();await writeFile(join(f.primary,'unicode.txt'),'👻中'.repeat(10000));
    const prompt='Inspect @unicode.txt',result=await expandReferences(f.primary,prompt,{...f.options,maxBytes:1024});
    expect(Buffer.byteLength(result.text.slice(prompt.length),'utf8')).toBeLessThanOrEqual(1024);expect(Buffer.from(result.text).toString('utf8')).toBe(result.text);
    expect(result.text).toContain('</file>');expect(result.text).toContain('Preview truncated');
  });
  it('rejects oversized combined instructions rather than dropping their tail',async()=>{
    const f=await fixture();await writeFile(join(f.primary,'AGENTS.md'),'A'.repeat(70000));await writeFile(join(f.primary,'CLAUDE.md'),'B'.repeat(70000)+'\nDO_NOT_RUN_CI');
    await expect(projectInstructions(f.primary)).rejects.toThrow(/instruction.*limit/i);
  });
  it.each([Buffer.from([0,1]),Buffer.from([0xff,0xfe])])('rejects invalid instruction text %j',async bytes=>{
    const f=await fixture();await writeFile(join(f.primary,'AGENTS.md'),bytes);
    await expect(projectInstructions(f.primary)).rejects.toThrow(/instruction.*UTF-8/i);
  });
  it("defers references after the 64th before granting access", async () => {
    const f = await fixture();
    const first = join(f.primary, "small.txt"), deferred = join(f.other, "separate.txt");
    await writeFile(first, "one");
    await writeFile(deferred, "outside");
    const attach = vi.fn(f.options.attach);
    const prompt = "@small.txt ".repeat(64) + "@" + JSON.stringify(deferred);
    const result = await expandReferences(f.primary, prompt, { ...f.options, attach });
    expect(attach).toHaveBeenCalledTimes(64);
    expect(result.text).toContain("Only the first 64 references were processed");
    expect(result.text).not.toContain("outside");
    await expect(f.workspace.resolve(deferred)).rejects.toThrow();
  });

  it("bounds combined raw image bytes and still processes later text", async () => {
    const f = await fixture();
    await writeFile(join(f.primary, "image.png"), Buffer.alloc(9 * 1024 * 1024));
    await writeFile(join(f.primary, "tail.txt"), "TEXT_AFTER_IMAGES");
    const result = await expandReferences(f.primary, "@image.png ".repeat(4) + "@tail.txt", f.options);
    expect(result.images).toHaveLength(3);
    expect(result.text).toContain("Attached images exceed 32 MiB combined");
    expect(result.text).toContain("TEXT_AFTER_IMAGES");
  });

  it("loads all applicable rules even for images and unpreviewed data", async () => {
    const f = await fixture();
    const parent = join(f.primary, "nested"), child = join(parent, "deeper");
    await mkdir(child, { recursive: true });
    const rules = "x".repeat(17_000) + "\nKEEP_THE_FINAL_RULE";
    await writeFile(join(parent, "AGENTS.md"), rules);
    await writeFile(join(child, "photo.png"), "image");
    await writeFile(join(child, "large.txt"), "x".repeat(120_001));
    for (const path of ["photo.png", "large.txt", "."]) {
      const result = await expandReferences(f.primary, "@nested/deeper/" + path, f.options);
      expect(result.text).toContain(rules);
    }
    await writeFile(join(child, "CLAUDE.md"), "y".repeat(105_000));
    await expect(expandReferences(f.primary, "@nested/deeper/photo.png", f.options)).rejects.toThrow(/instruction.*limit/i);
  });

  it("stops preparation when scoped instructions disappear, escape or are denied", async () => {
    const f = await fixture(), path = join(f.primary, "AGENTS.md");
    await symlink(join(f.other, "rules.md"), path);
    await expect(expandReferences(f.primary, "@.", f.options)).rejects.toThrow(/project instructions/i);
    await writeFile(join(f.other, "rules.md"), "EXTERNAL_RULE");
    await expect(expandReferences(f.primary, "@.", f.options)).rejects.toThrow(/escapes/i);
    await rm(path);
    await writeFile(path, "PRIVATE_RULE");
    await expect(expandReferences(f.primary, "@.", { ...f.options, authorize: async target => {
      if (target === path) throw new Error("denied");
    } })).rejects.toThrow(/denied/);
  });
  it("supports escaped quotes and single-quoted paths without reading neighboring instructions", async () => {
    const f = await fixture(), name = 'a "quoted" file.txt', file = join(f.other, name);
    await writeFile(file, "QUOTED_FILE_EVIDENCE");
    await writeFile(join(f.other, "single.txt"), "SINGLE_QUOTED_EVIDENCE");
    await writeFile(join(f.other, "AGENTS.md"), "NEIGHBOR_RULES_MUST_NOT_LOAD");
    const prompt = `Read @${JSON.stringify(`~/other project/${name}`)} and @'~/other project/single.txt'`;
    const expanded = await expandReferences(f.primary, prompt, f.options);
    expect(expanded.text).toContain("QUOTED_FILE_EVIDENCE"); expect(expanded.text).toContain("SINGLE_QUOTED_EVIDENCE");
    expect(expanded.text).not.toContain("NEIGHBOR_RULES_MUST_NOT_LOAD");
  });

  it("does not expand email addresses or references embedded in another token", async () => {
    const f = await fixture(), attach = vi.fn(f.options.attach);
    const prompt = "Send to person@example.com, literal-prefix@~/other, and no files.";
    expect((await expandReferences(f.primary, prompt, { ...f.options, attach })).text).toBe(prompt);
    expect(attach).not.toHaveBeenCalled(); expect(activeReference("person@example.com")).toBeUndefined();
  });

  it("preserves user text and bounds combined attachments instead of truncating the original prompt", async () => {
    const f = await fixture();
    await writeFile(join(f.primary, "one.txt"), "a".repeat(80_000)); await writeFile(join(f.primary, "two.txt"), "b".repeat(80_000));
    const prompt = "Compare @one.txt with @two.txt", expanded = await expandReferences(f.primary, prompt, f.options);
    expect(expanded.text.startsWith(prompt)).toBe(true); expect(expanded.text.length).toBeLessThanOrEqual(120_000);
    const longPrompt = "x".repeat(120_001) + " @one.txt", attach = vi.fn(f.options.attach);
    expect((await expandReferences(f.primary, longPrompt, { ...f.options, attach })).text).toBe(longPrompt);
    expect(attach).not.toHaveBeenCalled();
  });

  it("reports missing, oversized and binary files while continuing valid references", async () => {
    const f = await fixture();
    await writeFile(join(f.primary, "large.txt"), "x".repeat(120_001));
    await writeFile(join(f.primary, "binary.bin"), Buffer.from([0, 1, 2]));
    await writeFile(join(f.primary, "valid.txt"), "VALID_LAST_REFERENCE");
    const expanded = await expandReferences(f.primary, "Inspect @missing @large.txt @binary.bin @valid.txt", f.options);
    expect(expanded.text).toContain("Reference @missing:"); expect(expanded.text).toContain("File exceeds");
    expect(expanded.text).toContain("Binary file"); expect(expanded.text).toContain("VALID_LAST_REFERENCE");
  });

  it("keeps image bytes separate from prompt text and checks image limits", async () => {
    const f = await fixture(), bytes = Buffer.from([137, 80, 78, 71]);
    await writeFile(join(f.primary, "image.png"), bytes);
    await writeFile(join(f.primary, "large.png"), Buffer.alloc(10 * 1024 * 1024 + 1));
    const expanded = await expandReferences(f.primary, "Inspect @image.png @large.png", f.options);
    expect(expanded.images).toEqual([{ mimeType: "image/png", data: bytes.toString("base64") }]);
    expect(expanded.text).toContain("Image exceeds 10MB"); expect(expanded.text).not.toContain(bytes.toString("base64"));
  });

  it("cancels before a grant and during authorization instead of returning stale attachment data", async () => {
    const f = await fixture(); await writeFile(join(f.primary, "file.txt"), "MUST_NOT_RETURN");
    const before = new AbortController(); before.abort(new Error("cancelled before preparation"));
    const attach = vi.fn(f.options.attach);
    await expect(expandReferences(f.primary, "Read @file.txt", { ...f.options, attach, signal: before.signal })).rejects.toThrow("cancelled before");
    expect(attach).not.toHaveBeenCalled();
    const during = new AbortController();
    await expect(expandReferences(f.primary, "Read @file.txt", { ...f.options, signal: during.signal,
      authorize: async () => { during.abort(new Error("cancelled during authorization")); },
    })).rejects.toThrow("cancelled during authorization");
  });

  it("caps directory listings, respects ignored files and keeps completions free of grants", async () => {
    const f = await fixture();
    await Promise.all(Array.from({ length: 205 }, (_, i) => writeFile(join(f.other, `file-${String(i).padStart(3, "0")}.txt`), "data")));
    await writeFile(join(f.other, ".gitignore"), "hidden.txt\n"); await writeFile(join(f.other, "hidden.txt"), "hidden");
    expect(await referenceFiles(f.workspace, "~/absent/")).toEqual([]);
    const completions = await referenceFiles(f.workspace, "~/other project/file-");
    expect(completions).toHaveLength(200); expect(f.workspace.list()).toHaveLength(1);
    const expanded = await expandReferences(f.primary, 'List @"~/other project"', f.options);
    expect(expanded.text).toContain("Listing truncated at 200 files"); expect(expanded.text).not.toContain("hidden.txt");
  });

  it("locates quoted completion ranges and consumes an existing closing quote", () => {
    const text = 'Read @"~/other project/file.txt" after';
    const cursor = text.indexOf('" after');
    expect(activeReference(text, cursor)).toEqual({ prefix: "~/other project/file.txt", start: 5, end: cursor + 1 });
    expect(activeReference('Read @"~/a\\"b')).toMatchObject({ prefix: '~/a"b', start: 5 });
    expect(activeReference("Read @'~/other project/fi")).toMatchObject({ prefix: "~/other project/fi", start: 5 });
  });
});

describe("native file tool instruction discovery", () => {
  it.each([true, false])("inherits checkout instructions from a nested cwd (explicit reference: %s)", async reference => {
    const f = await fixture();
    const repo = f.primary, pkg = join(repo, "packages", "demo");
    await mkdir(pkg, {recursive: true});
    await mkdir(join(repo, ".git"));
    await mkdir(join(repo, ".claude", "rules"), {recursive: true});
    await writeFile(join(f.root, "AGENTS.md"), "OUTER_DIRECTORY_INSTRUCTION");
    await writeFile(join(repo, "CLAUDE.md"), "ROOT_CHECKOUT_INSTRUCTION");
    await writeFile(join(repo, "packages", "AGENTS.md"), "INTERMEDIATE_CHECKOUT_INSTRUCTION");
    await writeFile(join(pkg, "CLAUDE.md"), "CWD_CHECKOUT_INSTRUCTION");
    await writeFile(join(repo, ".claude", "rules", "typescript.md"),
      "---\npaths: 'packages/**/*.ts'\n---\nROOT_SCOPED_RULE\n@../../guide.md\n@../../restricted.md");
    await writeFile(join(repo, "guide.md"), "ROOT_SCOPED_IMPORT");
    await writeFile(join(repo, "restricted.md"), "DENIED_CHECKOUT_IMPORT");
    await writeFile(join(pkg, "fixture.ts"), "export const value = 1;");
    await writeFile(join(repo, "agent-compositor.json"), JSON.stringify({
      permissions: {rules: [{tool: "read", path: join(repo, "restricted.md"), decision: "deny"}]},
    }));
    const provider = new ScriptedProvider([
      {toolCalls: [{name: "read", args: {path: "fixture.ts"}}]},
      {text: "File inspected."},
    ]);
    const app = await buildApp({cwd: pkg, env: {HOME: f.root}, provider});
    try {
      const core = app.createCore(async () => false);
      const sources: Array<{path: string; reason: string}> = [];
      core.host.registerPlugin({name: "checkout-observer", version: "1.0.0", trust: "trusted"}, {
        "instructions.loaded": event => { sources.push({path: event.path, reason: event.reason}); },
      });
      await core.submit(reference ? "Inspect @fixture.ts" : "Inspect the fixture.");
      expect(core.failure).toBeUndefined();
      expect(provider.requests).toHaveLength(2);
      const systems = provider.requests.map(request => request.messages.filter(message => message.role === "system").map(message => message.content).join("\n"));
      expect(systems[0]).toMatch(/ROOT_CHECKOUT_INSTRUCTION[\s\S]*INTERMEDIATE_CHECKOUT_INSTRUCTION[\s\S]*CWD_CHECKOUT_INSTRUCTION/);
      if (!reference) expect(systems[0]).not.toContain("ROOT_SCOPED_RULE");
      expect(systems[reference ? 0 : 1]).toContain("ROOT_SCOPED_IMPORT");
      expect(systems[1].match(/ROOT_CHECKOUT_INSTRUCTION/g)).toHaveLength(1);
      expect(systems.join("\n")).not.toMatch(/OUTER_DIRECTORY_INSTRUCTION|DENIED_CHECKOUT_IMPORT/);
      expect(sources).toContainEqual({path: join(repo, "guide.md"), reason: "include"});
      expect(sources.some(source => source.path.endsWith("restricted.md"))).toBe(false);
      expect(core.workspace.list()).toEqual([{path: pkg, kind: "directory"}]);
      expect(await core.invokeTool("read", {path: join(repo, "guide.md")})).toMatchObject({ok: false});
    } finally {
      await app.close();
    }
  });

  it("uses a worktree marker as the nearest instruction boundary", async () => {
    const f = await fixture();
    const checkout = join(f.primary, "linked"), cwd = join(checkout, "src");
    await mkdir(join(f.primary, ".git"));
    await mkdir(cwd, {recursive: true});
    await writeFile(join(checkout, ".git"), "gitdir: ../.git/worktrees/linked\n");
    await writeFile(join(f.primary, "CLAUDE.md"), "OUTER_CHECKOUT_INSTRUCTION");
    await writeFile(join(checkout, "CLAUDE.md"), "LINKED_CHECKOUT_INSTRUCTION");
    const text = await projectInstructions(cwd);
    expect(text).toContain("LINKED_CHECKOUT_INSTRUCTION");
    expect(text).not.toContain("OUTER_CHECKOUT_INSTRUCTION");
  });

  it.each([true, false])("excludes selected instruction sources across the loader (explicit reference: %s)", async reference => {
    const f = await fixture();
    const alias = join(f.root, "checkout alias");
    await symlink(f.primary, alias, "dir");
    await mkdir(join(f.primary, "src"), { recursive: true });
    await mkdir(join(f.primary, "docs"));
    await mkdir(join(f.primary, ".claude", "rules", "skipped"), { recursive: true });
    await writeFile(join(f.primary, "AGENTS.md"), "EXCLUDED_STARTUP_BODY");
    await writeFile(join(f.primary, "CLAUDE.md"), "KEPT_STARTUP_BODY\n@docs/linked.md");
    await writeFile(join(f.primary, "src", "CLAUDE.local.md"), "EXCLUDED_LOCAL_BODY");
    await writeFile(join(f.primary, "src", "file.ts"), "export const example = true;");
    await writeFile(join(f.primary, "docs", "blocked.md"), "EXCLUDED_IMPORT_BODY");
    await symlink(join(f.primary, "docs", "blocked.md"), join(f.primary, "docs", "linked.md"));
    await writeFile(join(f.primary, ".claude", "rules", "skipped", "broken.md"), "---\npaths: [");
    await writeFile(join(f.primary, ".claude", "rules", "kept.md"),
      "---\npaths: '**/*.ts'\n---\nKEPT_SCOPED_BODY\n@../../docs/linked.md");
    await writeFile(join(f.primary, "agent-compositor.json"), JSON.stringify({
      claudeMdExcludes: [
        join(alias, "AGENTS.md"),
        join(alias, "src", "{CLAUDE.local,AGENTS}.md"),
        "**/docs/blocked.md",
        "**/.claude/rules/skipped/**",
      ],
    }));
    const provider = new ScriptedProvider([
      {toolCalls: [{name: "read", args: {path: "src/file.ts"}}]},
      {text: "Read the source."},
      {text: "Read the explicitly referenced file."},
    ]);
    const app = await buildApp({ cwd: f.primary, env: {HOME: f.root}, provider });
    const sources: string[] = [];
    try {
      const core = app.createCore(async () => true);
      core.host.registerPlugin({name: "excluded-instruction-observer", version: "1.0.0", trust: "trusted"}, {
        "instructions.loaded": event => { sources.push(event.path); },
      });
      await core.start();
      await core.submit(reference ? "Inspect @src/file.ts" : "Inspect the source file.");
      expect(core.failure).toBeUndefined();
      expect(provider.requests).toHaveLength(2);
      expect(JSON.stringify(provider.requests[0].messages)).toContain("KEPT_STARTUP_BODY");
      expect(JSON.stringify(provider.requests[reference ? 0 : 1].messages)).toContain("KEPT_SCOPED_BODY");
      expect(JSON.stringify(provider.requests)).not.toMatch(/EXCLUDED_\w+_BODY/);
      expect(sources).toEqual([join(f.primary, "CLAUDE.md"), join(f.primary, ".claude", "rules", "kept.md")]);
      await expect(core.invokeTool("read", {path: "AGENTS.md"})).resolves.toMatchObject({
        ok: true, output: {content: "EXCLUDED_STARTUP_BODY"},
      });
      await core.submit("Show @AGENTS.md as a file.");
      const final = provider.requests[2].messages;
      expect(final.filter(message => message.role === "user").at(-1)?.content).toContain("EXCLUDED_STARTUP_BODY");
      expect(final.filter(message => message.role === "system").map(message => message.content).join("\n")).not.toContain("EXCLUDED_STARTUP_BODY");
    } finally {
      await app.close();
    }
  });

  it("shows path rules before requesting approval for a direct edit", async () => {
    const f = await fixture();
    const file = join(f.primary, "src", "config.ts");
    await mkdir(join(f.primary, "src"));
    await mkdir(join(f.primary, ".claude", "rules"), { recursive: true });
    await writeFile(file, "export const version = 1;\n");
    await writeFile(join(f.primary, ".claude", "rules", "config.md"),
      "---\npaths: 'src/config.ts'\n---\nUse version 3 for the new fixture.");
    await writeFile(join(f.primary, "agent-compositor.json"), JSON.stringify({
      agent: { tools: ["edit"] },
      permissions: { rules: [{ tool: "edit", decision: "ask" }] },
    }));
    const edit = (newText: string) => ({ name: "edit", args: { target: "src/config.ts", oldText: "version = 1", newText } });
    const provider = new ScriptedProvider([
      { toolCalls: [edit("version = 2")] },
      { toolCalls: [edit("version = 3")] },
      { text: "Changed the version to 3." },
    ]);
    const app = await buildApp({ cwd: f.primary, env: { HOME: f.root }, provider });
    const approvals: unknown[] = [];
    try {
      const core = app.createCore(async request => {
        expect(request.tool).toBe("edit");
        expect(await readFile(file, "utf8")).toBe("export const version = 1;\n");
        approvals.push(request.input);
        return true;
      });
      await core.submit("Update the fixture to its prescribed version.");
      expect(core.failure).toBeUndefined();
      expect(provider.requests).toHaveLength(3);
      expect(JSON.stringify(provider.requests[0].messages)).not.toContain("Use version 3");
      expect(provider.requests[1].messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "system", content: expect.stringContaining("Use version 3") }),
        expect.objectContaining({ role: "tool", content: expect.stringContaining("left the file unchanged") }),
      ]));
      expect(approvals).toEqual([expect.objectContaining({ newText: "version = 3" })]);
      expect(await readFile(file, "utf8")).toBe("export const version = 3;\n");
      expect(JSON.stringify(core.getMessages())).not.toContain("Use version 3");
    } finally {
      await app.close();
    }
  });

  it("defers all applicable mutations in the discovery response and permits unrelated writes", async () => {
    const f = await fixture();
    const src = join(f.primary, "src");
    await mkdir(src);
    await writeFile(join(src, "CLAUDE.local.md"), "All new files in this directory need the local header.");
    await writeFile(join(src, "example.ts"), "original contents");
    await writeFile(join(f.primary, "agent-compositor.json"), JSON.stringify({
      agent: { tools: ["read", "write"] },
      permissions: { rules: [{ tool: "write", path: join(f.primary, "**"), decision: "allow" }] },
    }));
    const write = (path: string, content: string) => ({ name: "write", args: { path, content } });
    const staged = Array.from({ length: 7 }, (_, index) => write(`src/new-${index}.ts`, "missing header"));
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "read", args: { path: "src/example.ts" } }, write("outside.ts", "unrelated"), ...staged] },
      { toolCalls: [write("src/new-0.ts", "// Local header\nNew file")] },
      { text: "Created both outputs." },
    ]);
    const app = await buildApp({ cwd: f.primary, env: { HOME: f.root }, provider });
    try {
      const core = app.createCore(async () => false);
      await core.submit("Read the example and create the outputs.");
      expect(core.failure).toBeUndefined();
      expect(provider.requests).toHaveLength(3);
      const results = provider.requests[1].messages.filter(message => message.role === "tool");
      expect(results.filter(message => message.content.includes("left the file unchanged"))).toHaveLength(staged.length);
      expect(results.some(message => message.content.includes("original contents"))).toBe(true);
      expect(await readFile(join(f.primary, "outside.ts"), "utf8")).toBe("unrelated");
      expect(await readFile(join(src, "new-0.ts"), "utf8")).toBe("// Local header\nNew file");
      await expect(readFile(join(src, "new-1.ts"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await app.close();
    }
  });

  it.each([false, true])("scopes startup and nested instructions to the worker role (omitClaudeMd: %s)", async omitClaudeMd => {
    const f = await fixture();
    await mkdir(join(f.primary, ".claude", "rules"), { recursive: true });
    await mkdir(join(f.primary, "src", "feature"), { recursive: true });
    await writeFile(join(f.primary, ".claude", "CLAUDE.md"), "Root Claude convention");
    await writeFile(join(f.primary, "src", "AGENTS.md"), "Parent directory convention");
    await writeFile(join(f.primary, "src", "feature", "CLAUDE.local.md"), "Feature-only convention");
    await writeFile(join(f.primary, ".claude", "rules", "typescript.md"),
      "---\npaths: '**/*.ts'\n---\nScoped TypeScript rule\n@../../src/snippet.md\n@../../src/restricted.md");
    await writeFile(join(f.primary, "CLAUDE.md"), "@src/restricted.md");
    await writeFile(join(f.primary, "src", "snippet.md"), "Imported TypeScript convention");
    await writeFile(join(f.primary, "src", "restricted.md"), "Denied import body");
    await writeFile(join(f.primary, "src", "feature", "one.js"), "export const one = 1;");
    await writeFile(join(f.primary, "src", "feature", "two.ts"), "export const two = 2;");
    await writeFile(join(f.primary, "agent-compositor.json"), JSON.stringify({
      agent: {
        projectContext: true,
        tools: ["read", "task"],
        subagents: { review: { instructions: "Review the given files.", allowedTools: ["read"], omitClaudeMd } },
      },
      permissions: { rules: [{ tool: "task", decision: "allow" },
        { tool: "read", path: join(f.primary, "src", "restricted.md"), decision: "deny" }] },
    }));
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "task", args: { agentType: "review", prompt: omitClaudeMd ? "Inspect @src/feature/one.js" : "Review both files in src/feature." } }] },
      { toolCalls: [{ name: "read", args: { path: "src/feature/one.js" } }] },
      { toolCalls: [{ name: "read", args: { path: "src/feature/two.ts" } }] },
      { text: "Review completed." },
      { text: "Both files reviewed." },
    ]);
    const app = await buildApp({ cwd: f.primary, env: { HOME: f.root }, provider, systemPrompt: 'HOST_POLICY' });
    try {
      const core = app.createCore(async () => false);
      await core.submit("Ask the worker to review the feature.");
      expect(core.failure).toBeUndefined();
      expect(provider.requests).toHaveLength(5);
      const systems = provider.requests.map(request => request.messages.filter(message => message.role === "system")
        .map(message => message.content).join("\n"));
      expect(systems[0]).toContain("Root Claude convention");
      expect(systems[4]).toContain("Root Claude convention");
      if (omitClaudeMd) {
        for (const system of systems.slice(1, 4)) {
          expect(system).toContain('HOST_POLICY');
          expect(system).toContain('Review the given files.');
          expect(system).not.toMatch(/Root Claude convention|Parent directory convention|Feature-only convention|Scoped TypeScript rule|Imported TypeScript convention/);
        }
        expect(provider.requests[1].messages.find(message => message.role === 'user')?.content).toContain('export const one = 1;');
        expect(provider.requests[3].messages.filter(message => message.role === 'tool').at(-1)?.content).toContain('export const two = 2;');
        return;
      }
      for (const index of [0, 1, 4]) expect(systems[index]).not.toContain("Feature-only convention");
      for (const index of [2, 3]) {
        expect(systems[index]).toMatch(/Root Claude convention[\s\S]*Parent directory convention[\s\S]*Feature-only convention/);
        expect(systems[index].match(/Feature-only convention/g)).toHaveLength(1);
      }
      for (const index of [0, 1, 2, 4]) expect(systems[index]).not.toMatch(/Scoped TypeScript rule|Imported TypeScript convention/);
      expect(systems[3].match(/Scoped TypeScript rule/g)).toHaveLength(1);
      expect(systems[3]).toContain("Imported TypeScript convention");
      expect(JSON.stringify(systems)).not.toContain("Denied import body");
      expect(JSON.stringify(core.getMessages())).not.toContain("Feature-only convention");
    } finally {
      await app.close();
    }
  });

  it("withholds a read result when its scoped instructions are denied and leaves file-only grants scoped to that file", async () => {
    const f = await fixture();
    await mkdir(join(f.primary, "src"));
    await writeFile(join(f.primary, "src", "CLAUDE.md"), "Restricted local convention");
    await writeFile(join(f.primary, "src", "file.ts"), "Restricted article body");
    const external = join(f.other, "file.ts");
    await writeFile(external, "Single file body");
    await writeFile(join(f.other, "CLAUDE.md"), "Neighboring convention");
    await writeFile(join(f.primary, "agent-compositor.json"), JSON.stringify({
      agent: { tools: ["read"] },
      permissions: { rules: [{ tool: "read", path: join(f.primary, "src", "CLAUDE.md"), decision: "deny" }] },
    }));
    const provider = new ScriptedProvider([
      { toolCalls: [{ name: "read", args: { path: "src/file.ts" } }] },
      { toolCalls: [{ name: "read", args: { path: external } }] },
      { text: "Read the attached file." },
    ]);
    const app = await buildApp({ cwd: f.primary, env: { HOME: f.root }, provider });
    try {
      const core = app.createCore(async () => true);
      await core.attachWorkspace(external);
      await core.submit("Inspect both files.");
      expect(provider.requests).toHaveLength(3);
      const messages = provider.requests[2].messages;
      expect(messages.filter(message => message.role === "tool").map(message => message.content)).toEqual([
        expect.stringContaining("denied by permission policy"),
        expect.stringContaining("Single file body"),
      ]);
      expect(JSON.stringify(messages)).not.toMatch(/Restricted local convention|Restricted article body|Neighboring convention/);
    } finally {
      await app.close();
    }
  });
});
