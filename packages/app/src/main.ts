import metadata from "../package.json" with { type: "json" };
import { readFile } from "node:fs/promises";
import { resolve, extname } from "node:path";
import { runHeadless } from "./headless.js";
import { runTui } from "./tui.js";
import { runRepl } from "@agent-compositor/cli";
import type { AgentCore } from "@agent-compositor/core";
import { mcpServerMapSchema, type PluginMcpServer } from '@agent-compositor/loader';
import { buildApp, type BuildAppOptions } from "./build.js";
import { defaultAgUiPort, startConfiguredAgUiHost } from "./ag-ui-host.js";

export interface MainOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  argv?: string[];
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  /** test hook: scripted provider instead of env/config-derived */
  provider?: ConstructorParameters<typeof AgentCore>[0]["provider"];
  /** Cancel headless execution or the local web server and close the application. */
  signal?: AbortSignal;
}

/**
 * The `compositor` binary: flags → buildApp → REPL.
 *
 *   compositor [--plugins dir ...] [--continue | --resume [ID] | --history] [--cwd dir] [--plain]
 *
 * Provider comes from env (AGENT_BASE_URL / AGENT_API_KEY / AGENT_MODEL) or
 * config (`providers.default`, `model`). Exits 2 on unknown flags.
 */
export async function main(options: MainOptions = {}, bindProcessSignals?: (cancel: (reason: Error) => void) => () => void): Promise<number> {
  let cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;

  if (argv.length === 1 && ["--version", "-v"].includes(argv[0])) {
    stdout.write(`compositor ${metadata.version}\n`);
    return 0;
  }
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0])) {
    stdout.write(`Usage: compositor [options]

  --cwd DIR               Primary project directory
  --add-dir DIR           Attach another working directory (repeatable)
  --plugins DIR           Additional plugin directory (repeatable)
  --mcp-config SOURCE     Load MCP servers from a JSON file or inline object (repeatable)
  --strict-mcp-config     Use only servers supplied by --mcp-config
  -c, --continue          Continue the latest conversation in the project
  --resume [ID]           Resume a session or open interactive history
  --history               Open interactive chat history
  --plain                 Use the line-based interface
  --serve                 Serve the configured project locally through AG-UI
  --port N                Local web port for --serve (default ${defaultAgUiPort}, 0 picks a port)
  --renderer ink          Compatibility alias for the Ink interface
  -p, --prompt TEXT       Run a prompt without the TUI (- reads stdin)
  -i, --image FILE        Attach an image (repeatable)
  --model NAME            Select a model
  --advisor PROFILE       Choose an advisor for this launch (or off)
  --max-steps N           Limit agent steps
  --output-format FORMAT  text, json or stream-json
  --output-schema FILE    Validate structured output against a JSON schema
  -v, --version           Print the version
  -h, --help              Print this help
`);
    return 0;
  }

  const pluginDirs: string[] = [];
  const mcpSources: string[] = [];
  let strictMcpConfig = false;
  const workspacePaths:string[]=[];
  let plain = false;
  let serve = false;
  let port: number | undefined;
  let inkRequested = false;
  let historyPicker = false;
  let continueLatest = false;
  let prompt: string | undefined, schemaFile: string | undefined;
  let format: 'text' | 'json' | 'stream-json' = 'text';
  let maxSteps: number | undefined;
  let model: string | undefined;
  let advisor: string | undefined;
  const imageFiles: string[] = [];
  let resumeSessionId: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--image' || arg === '-i') { const path = argv[++i]; if (!path) return fail(stdout, '--image needs a file'); imageFiles.push(path);
    } else if (arg === '--prompt' || arg === '-p') { prompt = argv[++i]; if (prompt === undefined) return fail(stdout, '--prompt needs text (or - for stdin)');
    } else if (arg === '--output-format') { const value = argv[++i]; if (!['text', 'json', 'stream-json'].includes(value)) return fail(stdout, 'Invalid output format'); format = value as typeof format;
    } else if (arg === '--output-schema') { schemaFile = argv[++i]; if (!schemaFile) return fail(stdout, '--output-schema needs a JSON schema file');
    } else if (arg === '--max-steps') { maxSteps = Number(argv[++i]); if (!Number.isInteger(maxSteps) || maxSteps < 1) return fail(stdout, '--max-steps must be a positive integer');
    } else if (arg === '--model') { model = argv[++i]; if (!model) return fail(stdout, '--model needs a model name');
    } else if (arg === '--advisor') { advisor = argv[++i]; if (!advisor || advisor.startsWith('-') || advisor.length > 256) return fail(stdout, '--advisor needs a profile or off');
    } else if(arg==='--add-dir'){const dir=argv[++i];if(!dir)return fail(stdout,'--add-dir needs a directory');workspacePaths.push(dir);
    } else if (arg === '--renderer') {
      if (argv[++i] !== 'ink') return fail(stdout, '--renderer accepts ink');
      inkRequested = true;
    } else if (arg === "--plain") { plain = true;
    } else if (arg === '--serve') { serve = true;
    } else if (arg === '--port') {
      const value = argv[++i];
      if (!value || !/^\d{1,5}$/.test(value) || Number(value) > 65535) return fail(stdout, '--port needs an integer from 0 to 65535');
      port = Number(value);
    } else if (arg === "--plugins") {
      const dir = argv[++i];
      if (!dir) return fail(stdout, "--plugins needs a directory");
      pluginDirs.push(dir);
    } else if (arg === '--mcp-config') {
      const source = argv[++i];
      if (!source?.trim() || source.startsWith('--')) return fail(stdout, '--mcp-config needs a JSON file or inline object');
      mcpSources.push(source);
    } else if (arg === '--strict-mcp-config') {
      strictMcpConfig = true;
    } else if (arg === "--continue" || arg === "-c") {
      continueLatest = true;
    } else if (arg === "--resume") {
      if(argv[i+1]&&!argv[i+1].startsWith('-'))resumeSessionId=argv[++i];
      else historyPicker=true;
    } else if(arg==='--history') {
      historyPicker=true;
    } else if (arg === "--cwd") {
      const dir = argv[++i];
      if (!dir) return fail(stdout, "--cwd needs a directory");
      cwd = dir;
    } else {
      return fail(stdout, `unknown flag: ${arg}`);
    }
  }

  if (continueLatest && (resumeSessionId !== undefined || historyPicker))
    return fail(stdout, '--continue cannot be combined with --resume or --history');
  if (!serve && port !== undefined) return fail(stdout, '--port requires --serve');
  if (serve && (plain || inkRequested || historyPicker || prompt !== undefined || schemaFile || format !== 'text' || imageFiles.length)) {
    return fail(stdout, '--serve cannot be combined with terminal, prompt, or image options');
  }
  let mcpConfig: BuildAppOptions['mcpConfig'];
  if (mcpSources.length || strictMcpConfig) {
    try {
      const servers = new Map<string, PluginMcpServer>();
      for (const source of mcpSources) {
        const text = source.trimStart().startsWith('{') ? source : await readFile(resolve(cwd, source), 'utf8');
        const parsed = mcpServerMapSchema.parse(JSON.parse(text)?.mcpServers);
        for (const [name, server] of Object.entries(parsed)) servers.set(name, server);
      }
      mcpConfig = {servers: Object.fromEntries(servers), strict: strictMcpConfig};
    } catch { return fail(stdout, 'Invalid --mcp-config source. Expected a JSON object with a valid mcpServers map.'); }
  }
  if (prompt === '-') { prompt = ''; for await (const chunk of stdin) prompt += String(chunk); }
  if ((schemaFile || format !== 'text') && prompt === undefined) return fail(stdout, 'Structured output requires --prompt');
  if(historyPicker&&(plain||prompt!==undefined||!stdin.isTTY||!stdout.isTTY))return fail(stdout,'Interactive history requires a terminal; use --resume ID for noninteractive runs');
  if (inkRequested && (plain || prompt !== undefined || !stdin.isTTY || !stdout.isTTY)) return fail(stdout, '--renderer requires an interactive terminal without --plain or --prompt');
  const images = await Promise.all(imageFiles.map(async file => {
    const path = resolve(cwd, file), mimeType = ({ '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.webp':'image/webp', '.gif':'image/gif' } as Record<string,string>)[extname(path).toLowerCase()];
    if (!mimeType) throw new Error('Unsupported image type');
    const bytes = await readFile(path); if (bytes.length > 10 * 1024 * 1024) throw new Error('Image exceeds 10MB');
    return { mimeType, data: bytes.toString('base64') };
  }));
  const createApp = (onBackgroundHumanOwner?: BuildAppOptions['onBackgroundHumanOwner']) => buildApp({
    cwd, workspacePaths, images, env: model ? { ...env, AGENT_MODEL: model } : env, pluginDirs, resumeSessionId,
    continueLatest, provider: options.provider, maxSteps, advisor, onBackgroundHumanOwner, mcpConfig, taskBackgroundDefaults: prompt === undefined,
  });
  if (serve) {
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const unbind = bindProcessSignals?.(reason => controller.abort(reason));
    let host: Awaited<ReturnType<typeof startConfiguredAgUiHost>> | undefined;
    try {
      host = await startConfiguredAgUiHost({ build: createApp, port, signal });
      stdout.write(`Open ${host.url}\n`);
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return 0;
    } finally {
      try { await host?.close(); }
      finally { unbind?.(); }
    }
  }
  if (prompt !== undefined) {
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const unbind = bindProcessSignals?.(reason => controller.abort(reason));
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      app = await createApp();
      return await runHeadless(app, prompt, format, text => { stdout.write(text); }, schemaFile, signal, () => app!.close(signal));
    } finally {
      try {await app?.close(signal);} finally {unbind?.();}
    }
  }
  const app = await createApp();

  if (!plain && stdin.isTTY && stdout.isTTY) {
    await runTui(app, stdin, stdout, historyPicker ? "/history" : undefined);
    return 0;
  }
  if (app.pluginErrors.length > 0) {
    stdout.write("plugin load errors (skipped):\n");
    for (const e of app.pluginErrors) stdout.write(`  ${e.dir}: ${e.error}\n`);
  }
  if (app.plugins.length > 0) {
    stdout.write(`plugins: ${app.plugins.map((p) => `${p.manifest.name}@${p.manifest.version}`).join(", ")}\n`);
  }
  if (app.resumedEvents.length > 0) {
    stdout.write(`resumed: ${app.resumedEvents.length} events replayed\n`);
  }

  try { await runRepl({ createCore: app.createCore, stdin: stdin as never, stdout: stdout as never }); } finally { await app.close(); }
  return 0;
}

function fail(stdout: NodeJS.WriteStream, message: string): number {
    stdout.write(`compositor: ${message}\nusage: compositor [--plugins dir ...] [--mcp-config SOURCE] [--strict-mcp-config] [--continue | --resume [ID] | --history] [--cwd dir] [--serve [--port N] | --renderer ink | --plain | -p prompt] [--output-format text|json|stream-json]\n`);
  return 2;
}
