import {installPluginServices, pluginReloadBusy} from './plugin-services.js';
import type {AppCommand} from './ui.js';
import {createSummarizer} from "./summarizer.js";
import { advisorCommand, advisorControls } from './advisor.js';
import {PluginLoader, mcpServerMapSchema, type PluginMcpServer, type PrivateMcpServer} from '@agent-compositor/loader';
import type {HooksHost} from '@agent-compositor/hooks';
import { harnessControls } from "./harness.js";
import { profileSettings } from "./provider-settings.js";
import { marketplaces } from "./marketplaces.js";
import { NetworkClient } from "@agent-compositor/provider";
import { ProjectStorage, mergeSettings, compositionSchema } from "@agent-compositor/config";
import { ApprovalSession, compileRules, evaluate } from "@agent-compositor/permissions";
import { extensionManager } from "./extensions.js";
import { authentication } from "./auth.js";
import { agentManager, readAgentRecords } from "./agents.js";
import { createWorkerWorktrees } from "./worker-worktrees.js";
import { quotaReader } from "./quota.js";
import {setupGuide} from './setup.js';
import { installSessionServices, sessionControls, sessionCommandNames, type SessionHistoryPresenter } from "./sessions.js";
import { approvalStore } from "./approval-store.js";
import { readClaudePluginConfig } from "./claude-plugin-config.js";
import { constants, realpathSync } from "node:fs";
import { open, readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { modelControls } from "./models.js";
import { projectInstructions, expandReferences, prepareProjectPathInstructions } from "./project-context.js";
import { compileInstructionExcludes } from "./project-instruction-excludes.js";
import { findProjectInstructionScope } from "./project-instruction-scope.js";
import { composePluginAgentRoles, loadClaudeAgentRoles } from "./claude-agent-roles.js";
import { createRoleMemory } from "./role-memory.js";
import type { InstructionLoad } from "@agent-compositor/events";
import { TokenBudget } from "@agent-compositor/context";
import { isManualSkill, skillDescription, SkillRegistry, type SkillDetail } from "@agent-compositor/skills";
import { resolveSkillCommand } from './skill-command.js';
import { resolveLoopCommand } from './loop-command.js';
import { builtinToolRules, builtinTools, createLspTool, type LanguageServerConfig, type ToolSpec } from "@agent-compositor/tools";
import * as path from "node:path";
import { AgentCore,type AgentCoreOptions,type CoreHumanFormHandler,type SubagentWorktreeContext } from "@agent-compositor/core";
import {
  ProviderRouter,
  type ProviderProfile,
} from "@agent-compositor/provider";
import { SessionStore, SessionRepositoryRouter, validateSessionRepository, type SessionRepository, type SessionEvent } from "@agent-compositor/session";
import {
  savePlacementRule,
  loadConfig,
  type LoadedConfig,
} from "@agent-compositor/config";
import {
  loadPluginsFromDisk,
  type DiskPlugin,
} from "@agent-compositor/plugins";

export interface ProviderSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  type?: ProviderProfile["type"];
  reasoningEffort?: string;
}

export interface BuildAppOptions {
  /** @internal Coordinates shared plugin files with the owning agent manager. */
  managedPluginMutation?:()=>((unchanged?:boolean)=>void)|undefined;
  /** Host-owned managed-agent label, independent of model/tool arguments. */
  agentId?:string;
  inheritedConfig?: LoadedConfig;
  /** Use a host-supplied composition without discovering project or machine config. */
  fixedConfig?: LoadedConfig["config"];
  workspacePaths?:string[];
  /** Host-supplied MCP servers, selected for this app and its managed agents. */
  mcpConfig?: {servers: Record<string, PluginMcpServer>; strict?: boolean};
  /** Trusted stdio language servers. An explicit empty array disables discovery. */
  languageServers?: readonly LanguageServerConfig[];
  /** Host-owned Claude plugin options keyed by plugin name. */
  claudePluginConfig?: Readonly<Record<string, unknown>>;
  /** Independent agents resume only if the selected repository contains their session. */
  resumeIfPresent?: boolean;
  inheritedSettings?: (name: string) => Promise<any>;
  agentHub?: boolean;
  sessionId?: string;
  maxTokensPerTurn?: number;
  maxTokensPerSession?: number;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** extra plugin dirs on top of the convention (global + cwd/plugins) */
  pluginDirs?: string[];
  /** injected provider for tests (ScriptedProvider) — wins over env/config */
  provider?: ConstructorParameters<typeof AgentCore>[0]["provider"];
  /** Let an embedding UI attach human interactions to detached work it admitted. */
  onBackgroundHumanOwner?: AgentCoreOptions['onBackgroundHumanOwner'];
  taskBackgroundDefaults?: AgentCoreOptions['taskBackgroundDefaults'];
  /** resume a persisted session by id (or prefix) */
  resumeSessionId?: string;
  /** Resume the latest ordinary conversation in the selected project. */
  continueLatest?: boolean;
  systemPrompt?: string;
  maxSteps?: number;
  advisor?: string;
  images?: import("@agent-compositor/core").ChatMessage["images"];
}

export interface BuiltAppHumanRequests {
  approve:NonNullable<AgentCoreOptions['onApproval']>;
  ask?:AgentCoreOptions['onAsk'];
  form?:CoreHumanFormHandler;
  onBackgroundHumanOwner?:AgentCoreOptions['onBackgroundHumanOwner'];
}

async function homeLanguageServers(home: string): Promise<readonly LanguageServerConfig[]> {
  const filename = path.join(home, 'language-servers.json');
  const handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  });
  if (!handle) return [];
  try {
    const info = await handle.stat();
    if (info.size > 64 * 1024 || !info.isFile()) throw Error('Expected a regular JSON file of at most 64 KiB.');
    const buffer = Buffer.alloc(64 * 1024 + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length === buffer.length) throw Error('Language server configuration exceeds 64 KiB.');
    return JSON.parse(buffer.subarray(0, length).toString('utf8'));
  } catch (error) {
    throw Error(`Invalid language server configuration at ${filename}.`, { cause: error });
  } finally {
    await handle.close();
  }
}
export interface BuiltApp {
  /** Commit the active UI host; preparing another Core does not replace it. */
  bindHumanRequests(handlers:BuiltAppHumanRequests):()=>void;
  shouldOfferSetup?:()=>Promise<boolean>;
  storage: ProjectStorage;
  close: (signal?:AbortSignal) => Promise<void>;
  config: LoadedConfig;
  plugins: DiskPlugin[];
  pluginErrors: { dir: string; error: string }[];
  store: SessionRepositoryRouter;
  resumedEvents: SessionEvent[];
  savePlacement: (
    rule: NonNullable<
      NonNullable<LoadedConfig["config"]["ui"]>["rules"]
    >[number]
  ) => Promise<string>;
  commands: () => AppCommand[];
  bindHistoryPresenter: (core: AgentCore, presenter: SessionHistoryPresenter) => () => void;
  reloadPlugins: (core: AgentCore) => Promise<string>;
  onPluginChanges: (listener: () => void) => () => void;
  loadLayout: () => Promise<unknown>;
  saveLayout: (layout: unknown) => Promise<void>;
  resume: (
    id: string,
    approve: NonNullable<
      ConstructorParameters<typeof AgentCore>[0]["onApproval"]
    >,
    ask?: NonNullable<ConstructorParameters<typeof AgentCore>[0]["onAsk"]>
  ) => Promise<AgentCore>;
  createCore: (
    onApproval: NonNullable<
      ConstructorParameters<typeof AgentCore>[0]["onApproval"]
    >,
    onAsk?: NonNullable<ConstructorParameters<typeof AgentCore>[0]["onAsk"]>
  ) => AgentCore;
}

/**
 * The wiring that turns libraries into the product:
 *
 *   agent-compositor.json (config layers) + env
 *     → provider settings
 *     → plugin dirs (global ~/.agent-compositor/plugins, cwd/plugins, --plugins)
 *     → AgentCore (or AgentCore.resume when --resume)
 *
 * Everything is injected through options so tests run the whole assembly
 * with a scripted provider and tmp dirs.
 */
export async function buildApp(options: BuildAppOptions): Promise<BuiltApp> {
  if (options.continueLatest && options.resumeSessionId !== undefined)
    throw new Error("Select either the latest conversation or a session ID");
  let humanRequests:Readonly<BuiltAppHumanRequests>|undefined,humanUiRegistered=false,closing=false,closePromise:Promise<void>|undefined;
  const closeCancellation=new AbortController();
  const env = options.env ?? process.env;
  const config: LoadedConfig = options.fixedConfig !== undefined
    ? { config: structuredClone(options.fixedConfig), sources: [], origins: [], substitutions: [], warnings: [] }
    : await loadConfig({
    cwd: options.cwd,
    env,
    ...(options.inheritedConfig
      ? { global: false, system: false, projectRoot: options.cwd }
      : {}),
  });
  if (options.fixedConfig === undefined && options.inheritedConfig) {
    config.config = mergeSettings(
      structuredClone(options.inheritedConfig.config),
      config.config
    );
    config.sources = [...options.inheritedConfig.sources, ...config.sources];
    config.origins = [...options.inheritedConfig.origins, ...config.origins];
  }
  const composition = compositionSchema.parse(config.config);
  const excludeInstructions = await compileInstructionExcludes(composition.claudeMdExcludes);
  const storage = new ProjectStorage(options.cwd, env);
  const claudeOptions = async () => options.claudePluginConfig ??
    (options.fixedConfig === undefined ? await readClaudePluginConfig(storage.paths.home) : {});
  const initialClaudeOptions = await claudeOptions();
  const languageServers = options.languageServers ??
    (options.fixedConfig === undefined ? await homeLanguageServers(storage.paths.home) : []);
  const hostLspTool = createLspTool(languageServers);
  const lspForPlugins = (plugins: readonly DiskPlugin[]) => {
    const servers = [...plugins].sort((a, b) => a.manifest.name < b.manifest.name ? -1 : a.manifest.name > b.manifest.name ? 1 : 0)
      .flatMap(plugin => [...(plugin.claudeLspServers?.values() ?? [])]);
    return servers.length ? createLspTool(languageServers, servers) : hostLspTool;
  };
  const bindExtensionTool = (owner: DiskPlugin, tool: DiskPlugin['tools'][number], source: readonly DiskPlugin[]): ToolSpec => {
    const spec = tool as ToolSpec;
    if (owner.manifest.name !== 'mcp' || tool.name !== 'mcp_call') return spec;
    const privateMcpServers: Readonly<Record<string, PrivateMcpServer>> =
      Object.assign({}, ...source.map(plugin => plugin.privateMcpServers ?? {}));
    if (!Object.keys(privateMcpServers).length) return spec;
    return {
      ...spec,
      execute(ctx, args) {
        if (storage.mcpOverrides?.strict || (storage.env.AGENT_MCP_CONFIG ?? process.env.AGENT_MCP_CONFIG)?.trim())
          return spec.execute(ctx, args);
        const context = {...ctx, privateMcpServers};
        return spec.execute(context, args);
      },
    };
  };
  const extensionTools = (plugins: readonly DiskPlugin[], lsp: ReturnType<typeof createLspTool>) =>
    [...(lsp ? [lsp] : []), ...plugins.flatMap(plugin => plugin.tools.map(tool => bindExtensionTool(plugin, tool, plugins)))];
  const syncMcpContributions = (source: readonly DiskPlugin[]) => {
    const mcpServers = Object.assign({}, ...source.map(plugin => plugin.mcpServers ?? {}));
    const privateServerNames = source.flatMap(plugin => Object.keys(plugin.privateMcpServers ?? {}));
    if (Object.keys(mcpServers).length || privateServerNames.length)
      storage.contributions['mcp.json'] = {mcpServers, ...(privateServerNames.length ? {privateServerNames} : {})};
    else delete storage.contributions['mcp.json'];
  };
  storage.inheritedSettings = options.inheritedSettings;
  if (options.mcpConfig) {
    const servers = mcpServerMapSchema.safeParse(options.mcpConfig.servers);
    if (!servers.success) throw Error('Invalid host MCP server configuration');
    storage.mcpOverrides = {servers: servers.data, strict: options.mcpConfig.strict === true};
  }
  await storage.init();
  const createSubagentWorktree = createWorkerWorktrees(storage.paths.state, env);
  const prepareSubagentMemory = createRoleMemory(options.cwd, env);
  const startupReadRules = compileRules([...builtinToolRules, ...(config.config.permissions?.rules ?? [])], "config");
  const loadProjectContext = async (cwd: string, signal?: AbortSignal, omitProjectInstructions = false): Promise<SubagentWorktreeContext> => {
    signal?.throwIfAborted();
    const scope = omitProjectInstructions || config.config.agent?.projectContext === false ? undefined : await findProjectInstructionScope(cwd);
    let startupInstructionSources: readonly InstructionLoad[] | undefined;
    const instructions = scope ? await projectInstructions(cwd, storage.paths.home, {
      home: env.HOME ?? env.USERPROFILE,
      scope,
      signal,
      exclude: excludeInstructions,
      onLoads: sources => { startupInstructionSources = sources; },
      async authorizeImport(path) {
        if (evaluate({ tool: "read", path }, startupReadRules).decision !== "allow")
          throw Error("Startup instruction import requires read permission");
      },
    }) : "";
    signal?.throwIfAborted();
    return {
      systemPrompt: options.systemPrompt,
      projectInstructions: instructions || undefined,
      startupInstructionSources,
      projectInstructionRoot: scope && scope.root !== scope.cwd ? scope.root : undefined,
      preparePrompt: config.config.agent?.fileReferences === false ? undefined : (text, signal, _source, context) =>
        expandReferences(context.workspace.root, text, { ...context, signal, excludeInstructions,
          omitProjectInstructions: omitProjectInstructions || context.omitProjectInstructions,
          separateInstructions: { scope },
        }),
      preparePathInstructions: scope ? input => prepareProjectPathInstructions(scope, {...input, exclude: excludeInstructions}) : undefined,
    };
  };
  const projectContext = await loadProjectContext(options.cwd);
  const market = await marketplaces(
    options.cwd,
    env.HOME ?? env.USERPROFILE ?? options.cwd,
    storage.paths.state,
    storage.paths.home,
  );
  const extensions = await extensionManager(
    options.cwd,
    env.HOME ?? env.USERPROFILE ?? options.cwd,
    storage.paths.state,
    market,
    storage.paths.home,
    config.config.enabledPlugins,
    config.config.disabledPlugins,
  );
  const network = new NetworkClient();
  const settings = {
    ...resolveProvider(config.config, env),
    fetch: network.fetch("models"),
  };
  const localStore = new SessionStore({sessionsRoot:storage.paths.sessions});
  const store = new SessionRepositoryRouter(localStore);
  const profileConfig = (config.config.providers ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const profiles: Record<string, ProviderProfile> = { default: {...settings,...(/:\/\/(localhost|127\.0\.0\.1):11434(?:\/|$)/.test(settings.baseUrl)?{metadataProvider:"ollama" as const}:{})} };
  for (const [name, entry] of Object.entries(profileConfig)) {
    if (!entry || typeof entry !== "object") continue;
    const type = entry.type as ProviderProfile["type"];
    const baseUrl = String(
      entry.baseUrl ??
        (type === "anthropic"
          ? "https://api.anthropic.com/v1"
          : type === "gemini"
          ? "https://generativelanguage.googleapis.com/v1beta"
          : settings.baseUrl)
    );
    profiles[name] = {
      ...settings,
      ...entry,
      type,
      baseUrl,
      model: String(entry.model ?? settings.model),
      apiKey: String(
        entry.apiKeyEnv
          ? env[String(entry.apiKeyEnv)] ?? ""
          : entry.apiKey ?? settings.apiKey
      ),
    } as ProviderProfile;
  }
  profiles.default = { ...profiles.default, ...settings };
  if (config.config.small_model && !profiles.small)
    profiles.small = { ...settings, model: config.config.small_model };
  try {
    const saved = await storage.config('providers.json');
    for (const [name, entry] of Object.entries(saved.profiles ?? {})) {
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) || ['constructor','prototype'].includes(name)) continue;
      if (entry === null) { if (name !== 'default') delete profiles[name]; continue; }
      try { const saved=profileSettings(entry);profiles[name] = { ...profiles[name], ...saved, contextWindow:saved.contextWindow,maxOutputTokens:saved.maxOutputTokens,timeoutMs:saved.timeoutMs,...(Object.hasOwn(entry as object,'reasoningEffort')?{reasoningEffort:saved.reasoningEffort}:{}),apiKey: profiles[name]?.apiKey ?? '', fetch: network.fetch('models') }; }
      catch { config.warnings.push(`Saved provider profile ${name} is invalid and was skipped`); }
    }
  } catch { config.warnings.push('Saved provider connections could not be loaded'); }
  const configuredSubagentTypes = composition.agent?.subagents;
  const baseSubagentTypes = options.fixedConfig !== undefined ? configuredSubagentTypes : await loadClaudeAgentRoles({
    cwd: options.cwd, home: env.HOME ?? env.USERPROFILE, configured: configuredSubagentTypes,
    profiles, warnings: config.warnings,
  });
  const router = new ProviderRouter(profiles);
  const auth = await authentication(
    env.HOME ?? env.USERPROFILE ?? options.cwd,
    env,
    profiles,
    router,
    network.fetch("models"),
    storage.paths.home
  );
  const readQuota = quotaReader(router);
  const validRememberedModel=(value:unknown):value is string|{profile:string;model:string}=>
    typeof value==='string'?value.trim().length>0:
    !!value&&typeof value==='object'&&!Array.isArray(value)&&
    typeof (value as any).profile==='string'&&Object.hasOwn(profiles,(value as any).profile)&&
    typeof (value as any).model==='string'&&(value as any).model.trim().length>0;
  const remembered = await readFile(
    path.join(storage.paths.state, "model.json"),
    "utf8"
  )
    .then(JSON.parse)
    .catch(() => undefined);
  if (typeof remembered === "string" && validRememberedModel(remembered) && !env.AGENT_MODEL)
    router.select(remembered);
  if (validRememberedModel(remembered) && typeof remembered === 'object' && !env.AGENT_MODEL) {
    router.select(remembered.profile,remembered.model);
  }
  if (env.AGENT_MODEL && profiles[env.AGENT_MODEL])
    router.select(env.AGENT_MODEL);
  const advisor = await advisorControls(router, storage, {
    configured: config.config.advisorModel, launch: options.advisor, warnings: config.warnings,
  });
  const controls = modelControls(router, storage, auth, network.fetch("models"),()=>hostEnabled('setup-guide')),
    sessionPlugin = sessionControls();
  const approvals = await approvalStore(
    options.cwd,
    env.HOME ?? env.USERPROFILE ?? options.cwd,
    storage.paths.home
  );

  const dirs = [
    // The facade reverses directories: shipped packages have the lowest precedence.
    path.join(path.dirname(realpathSync(process.execPath)), "plugins"),
    ...defaultPluginDirs(options.cwd, env),
    extensions.projectDirectory,
    path.join(storage.paths.home, "plugins"),
    ...(config.config.plugins ?? []).map((p) => resolveDir(p, options.cwd)),
    ...(options.pluginDirs ?? []),
    ...extensions.boundDirectories(),
  ];
  const disabled = () => [
    ...new Set([
      ...(config.config.disabledPlugins ?? []),
      ...extensions.disabled(),
    ]),
  ];
  const within=(root:string,directory:string)=>{const rel=path.relative(path.resolve(directory),path.resolve(root));return rel===''||!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel);};
  const shared=(root:string)=>within(root,path.join(storage.paths.home,'plugins'))||!!market.builtinRoot&&market.shipped&&within(root,path.join(market.builtinRoot,'plugins'));
  const accepts=(plugin:import('@agent-compositor/loader').DiscoveredPlugin)=>{
    const name=plugin.manifest.name,target=extensions.selectedPath(name);
    if(target&&path.resolve(target)!==path.resolve(plugin.root))return false;
    if(extensions.activationScope(name)!=='configured'&&bundled(plugin.root))return false;
    return extensions.activationScope(name)!=='user'||shared(plugin.root);
  };
  const bundled=(root:string)=>!!market.builtinRoot&&market.shipped&&within(root,path.join(market.builtinRoot,'plugins'));
  extensions.setAvailable(async()=>{
    const discovery=await new PluginLoader({} as HooksHost,{dirs:[...new Set([...dirs,...extensions.boundDirectories()])].reverse()}).discover();
    const published=market.shipped?await market.published():undefined;
    // Keep all copies for scope decisions; the public inventory selects one identity.
    return discovery.found.filter(item=>!bundled(item.root)||published?.[item.manifest.name]===item.manifest.version).map(item=>({name:item.manifest.name,version:item.manifest.version,kind:'plugin',shared:shared(item.root),bundled:bundled(item.root),directory:item.root}));
  });
  const loaded = await loadPluginsFromDisk([...new Set(dirs)], disabled(), extensions.enabled(), accepts, initialClaudeOptions);
  const plugins = loaded.plugins.filter(
      (p) => !config.config.disabledPlugins?.includes(p.manifest.name)
    ),
    errors = loaded.errors;
  extensions.setLoaded(
    () => new Map(plugins.map(plugin => [plugin.manifest.name, plugin.manifest.version])),
    () => new Map(errors.map(error => [error.dir, error.error])),
  );
  let subagentTypes = composePluginAgentRoles(baseSubagentTypes, plugins, router.profiles, errors);
  let lspTool = lspForPlugins(plugins);

  const prepareRepository = async (source:DiskPlugin[]):Promise<SessionRepository> => {
    const owner=config.config.sessionProvider;
    if(!owner)return localStore;
    const factory=source.find(plugin=>plugin.manifest.name===owner)?.sessionRepository;
    if(!factory)throw new Error(`Selected session repository ${owner} is unavailable`);
    const lifetime=new AbortController();
    let repository:SessionRepository|undefined;
    try {
      repository=await factory({cwd:options.cwd,sessionsRoot:storage.paths.sessions,stateRoot:storage.paths.state,signal:lifetime.signal,config:name=>storage.config(name)});
      validateSessionRepository(repository);
      return new Proxy(repository,{get(target,key,receiver){
        if(key==='dispose')return async()=>{lifetime.abort(new Error('Session repository disposed'));await target.dispose?.();};
        const value=Reflect.get(target,key,receiver);return typeof value==='function'?value.bind(target):value;
      }});
    } catch(error){lifetime.abort(error);await repository?.dispose?.();throw error;}
  };
  await store.replaceWith(()=>prepareRepository(plugins));
  syncMcpContributions(plugins);
  let resumedEvents: SessionEvent[] = [];
  let resumedSessionId: string | undefined;
  if (options.continueLatest || options.resumeSessionId) {
    try {
      let id: string | undefined;
      if (options.resumeSessionId) {
        id = (await store.findByPrefix(options.resumeSessionId, options.cwd))?.id;
        if (id === undefined && !options.resumeIfPresent)
          throw new Error(`Session not found or ambiguous: ${options.resumeSessionId}`);
      } else {
        const managed = new Set((await readAgentRecords(storage.paths.state)).map(record => record.sessionId));
        const latest = (await store.list(options.cwd))
          .filter(meta => !meta.archived && !managed.has(meta.id))
          .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id))[0];
        if (!latest) throw new Error("No conversation found to continue in this directory");
        id = latest.id;
      }
      if (id !== undefined) {
        const session = await store.load(id, options.cwd);
        if (options.continueLatest && session.meta.archived)
          throw new Error("The selected conversation was archived during startup");
        resumedEvents = session.events;
        resumedSessionId = id;
      }
    } catch (error) {
      extensions.closePending();
      await Promise.allSettled(plugins.map(plugin => Promise.resolve().then(() => plugin.dispose?.())));
      await Promise.allSettled([store.dispose(), network.close()]);
      throw error;
    }
  }

  const skills = async (cwd: string) => {
    const scope = await findProjectInstructionScope(cwd);
    const directories = [...scope.startupDirectories].filter(dir => dir !== path.join(scope.cwd, '.agent-compositor')).reverse();
    return new SkillRegistry({sources: [
      ...directories.flatMap(dir => [
        {name: 'agents', dir: path.join(dir, '.agents/skills'), boundary: scope.root},
        {name: 'workspace', dir: path.join(dir, '.agent-compositor/skills'), boundary: scope.root},
        {name: 'project-claude', dir: path.join(dir, '.claude/skills'), boundary: scope.root},
      ]),
      ...(config.config.skills ?? []).map((dir) => ({
        name: "config",
        dir: resolveDir(dir, cwd),
      })),
      {
        name: "user",
        dir: path.join(env.HOME ?? "", ".agent-compositor/skills"),
      },
      { name: "claude", dir: path.join(env.HOME ?? "", ".claude/skills") },
      { name: "cursor", dir: path.join(env.HOME ?? "", ".cursor/skills") },
      ...plugins.flatMap(plugin => plugin.dir ? [{
        name: `plugin:${plugin.manifest.name}`, dir: path.join(plugin.dir, "skills"),
        transformBody: plugin.expandClaudePrompt,
      }] : []),
    ]});
  };
  let acquireManagedMutation:()=>((unchanged?:boolean)=>void)|undefined=()=>undefined;
  let hub:Awaited<ReturnType<typeof agentManager>>|undefined;
  hub =
    options.agentHub === false || config.config.disabledPlugins?.includes("agent-hub") || (config.config.enabledPlugins && !config.config.enabledPlugins.includes("agent-hub"))
      ? undefined
      : await agentManager(
          options.cwd,
          async (record, channels) => {
            const childConfig = {
              ...config.config, workspacePaths: [],
              agent: { ...config.config.agent, subagents: configuredSubagentTypes },
            };
            const child = await buildApp({
              ...options,
              ...(options.fixedConfig !== undefined
                ? {fixedConfig: childConfig}
                : {inheritedConfig: {...config, config: childConfig}}),
              inheritedSettings: (name) => storage.config(name),
              env: { ...env, AGENT_MODEL: router.active },
              agentHub: false,
              managedPluginMutation:()=>acquireManagedMutation(),
              cwd: record.cwd,
              sessionId: record.sessionId,
              agentId:record.name,
              workspacePaths:[],
              continueLatest: false,
              resumeSessionId: record.sessionId,
              resumeIfPresent: true,
              pluginDirs: [...new Set(dirs)],
              maxSteps: Math.min(record.maxSteps, options.maxSteps ?? 32),
              maxTokensPerTurn: Math.min(
                record.maxTokens,
                options.maxTokensPerTurn ?? Infinity
              ),
              maxTokensPerSession: record.maxTokens * 4,
              systemPrompt: options.systemPrompt,
            });
            const managed=child.createCore((request,context)=>{
              if(closing)return Promise.resolve(false);
              return humanUiRegistered?(humanRequests?.approve(request,context)??Promise.resolve(false)):channels.approve(request,context);
            },(request,context)=>{
              const ask=closing?undefined:humanUiRegistered?humanRequests?.ask:channels.ask;
              return ask?ask(request,context):Promise.reject(Error('No interactive question channel is available'));
            });
            managed.setHumanFormHandler((plugin,request,signal,context)=>{
              const handler=closing?undefined:humanRequests?.form;
              return handler?handler(plugin,request,signal,context):Promise.resolve(null);
            });
            for(const entry of channels.workspace?.()??[])await managed.attachWorkspace(entry.path);
            return {core:managed,close:child.close,reload:async()=>{
              const result=await child.reloadPlugins(managed);
              if(child.pluginErrors.length)throw Error(child.pluginErrors.map(error=>error.error).join('; '));
              return result;
            },history:async()=>(await child.store.load(record.sessionId,record.cwd)).events};
          },
          Math.min(
            16,
            Math.max(1, Number(config.config.agent?.maxAgents ?? 8))
          ),
          storage.paths.state
        );
  const skillTool: ToolSpec = {
    name: "skills",
    description: "Search available skills by keyword with query, or load one skill's full instructions by exact name.",
    parameters: {
      type: "object",
      properties: { name: { type: "string" }, query: { type: "string", minLength: 1, maxLength: 160 } },
      oneOf: [{required: ['name']}, {required: ['query']}],
      additionalProperties: false,
    },
    loopGuard: 'query',
    describe: () => ({ tool: "skills" }),
    execute: async (ctx, raw) => {
      const args = raw as { name?: string; query?: string } | undefined;
      if (!args || Number(args.name !== undefined) + Number(args.query !== undefined) !== 1) {
        return {ok:false, error:'Provide either a skill name or a search query.'};
      }
      try {
        const modelOnly = ctx.modelTurnId !== undefined;
        if (args.query !== undefined) {
          if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 160) {
            return {ok:false, error:'Provide a non-blank skill search query of at most 160 characters.'};
          }
          const matches = await (await skills(ctx.cwd)).search(args.query, 5, ctx.signal, modelOnly);
          return {ok:true, data:matches.map(({name, description}) => ({name, description:skillDescription(description)}))};
        }
        if (typeof args.name !== 'string' || !args.name.trim()) return {ok:false, error:'Provide an exact skill name.'};
        const detail = await ctx.request<SkillDetail>('service.skills.load', {name:args.name});
        if (modelOnly && (detail?.manualOnly || isManualSkill(detail?.frontmatter))) {
          return {ok:false, error:'This skill requires explicit user invocation.'};
        }
        return {ok:true, data:detail};
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },
  };
  const hostEnabled = (name:string,source=plugins) => !disabled().includes(name) &&
    (!config.config.enabledPlugins || config.config.enabledPlugins.includes(name)) && !source.some(p=>p.manifest.name===name);
  const hostAgentCommand=()=>!!hub&&hostEnabled('agent-hub')&&!plugins.some(plugin=>plugin.commands?.some(command=>command.name==='/agents'));
  const hostTaskCommand=()=>hostEnabled('session-manager')&&!plugins.some(plugin=>plugin.commands?.some(command=>command.name==='/tasks'));
  const hostAdvisorCommand=()=>hostEnabled(advisorCommand.plugin)&&!plugins.some(plugin=>plugin.commands?.some(command=>command.name===advisorCommand.name));
  const setupModel=async()=>{
    const saved=await storage.config('providers.json').catch(()=>({}));
    const selected=await readFile(path.join(storage.paths.state,'model.json'),'utf8').then(JSON.parse).catch(()=>undefined);
    const explicit=!!options.provider||!!env.AGENT_MODEL||!!config.config.model||!!(profileConfig.default as any)?.model||validRememberedModel(selected)||router.credentialProfile!=='default'||!!saved.profiles?.default?.model;
    return{configured:explicit,profile:router.credentialProfile,model:router.model};
  };
  const setup=setupGuide(storage,{
    model:setupModel,
    configure:async $=>{if(!hostEnabled(controls.manifest.name))throw Error('Model settings are disabled by this project configuration');const status=await setupModel();await controls.configureSetup($,Object.keys(router.profiles).filter(name=>name!=='default'||status.configured));},
    enabled:()=>extensions.enabled(),loaded:()=>plugins.map(plugin=>plugin.manifest.name),
    activationRestriction:extensions.activationRestriction,
    sideConversationAvailable:()=>!!hub&&hostEnabled('agent-hub'),
    control:async(args,signal)=>hostEnabled(extensions.plugin.manifest.name)?extensions.userControl(args,signal):{ok:false,error:'Plugin management is disabled by this project configuration'},
  });
  const sessionPlugins=new WeakMap<AgentCore,ReturnType<typeof sessionControls>>();
  const harnesses=new WeakMap<AgentCore,ReturnType<typeof harnessControls>>();
  const cores=new Set<AgentCore>();
  const pluginChangeListeners = new Set<() => void>();
  const requestPluginReload = () => { for (const listener of pluginChangeListeners) listener(); };
  const userExtensionControl: typeof extensions.userControl = async (args, signal) => {
    const result = await extensions.userControl(args, signal);
    if (result.ok && result.data && ('reloadRequired' in result.data && result.data.reloadRequired ||
        'queued' in result.data && result.data.queued)) requestPluginReload();
    return result;
  };
  let pluginChangeActive=false;
  let pluginFilesDirty=false;
  const finishPluginChange=()=>{pluginChangeActive=false;if(!pluginFilesDirty)for(const core of cores)core.resumePendingWork();};
  const acquirePluginChange=()=>{
    if(pluginChangeActive||hub&&!hub.beginPluginReload())return;
    pluginChangeActive=true;
    return(unchanged?:boolean)=>{
      if(!unchanged)pluginFilesDirty=true;
      hub?.endPluginReload(unchanged);finishPluginChange();
      if(!unchanged)requestPluginReload();
    };
  };
  acquireManagedMutation=()=>{
    if([...cores].some(core=>core.isClosed||core.getState()==='running'||core.hasActiveOperations))return;
    return acquirePluginChange();
  };
  extensions.setUserRuntime(()=>Boolean(hub?.isBusy())||[...cores].some(core=>core.getState()==='running'||core.hasActiveOperations),network.fetch("tools"),(sessionId)=>{
    if(sessionId){
      const owners=[...cores].filter(core=>core.sessionId===sessionId&&!core.isClosed);
      if(owners.length!==1||owners[0].getState()==='running'&&!owners[0].isUserInvocation||
        [...cores].some(core=>core!==owners[0]&&(core.isClosed||core.getState()==='running'||core.hasActiveOperations)))return;
    }
    if(options.managedPluginMutation)return options.managedPluginMutation();
    return acquirePluginChange();
  });
  const toolOverrides = (source=plugins) => Object.entries(config.config.toolProviders ?? {}).map(([name,owner])=>{
    const plugin=source.find(p=>p.manifest.name===owner);
    const tool=plugin?.tools.find(t=>t.name===name);
    if(!plugin||!tool)throw new Error(`Selected tool provider ${owner} does not supply ${name}`);
    return bindExtensionTool(plugin,tool,source);
  });
  const createCore = (
    onApproval: NonNullable<
      ConstructorParameters<typeof AgentCore>[0]["onApproval"]
    >,
    onAsk?: NonNullable<ConstructorParameters<typeof AgentCore>[0]["onAsk"]>,
    adopt?: { id: string; events: SessionEvent[] }
  ): AgentCore => {
    const sessionPlugin=sessionControls();
    const provider = options.provider ?? {
      name: "authenticated-router",
      capabilities: async (signal:AbortSignal,profile?:string) => {
        const caps=await router.capabilities(signal,profile);if(caps.source!=="fallback")return caps;
        const catalog=await storage.config("model-catalog.json");const known=catalog.models?.[profile?router.profiles[profile]?.model:router.model];
        return known&&Number.isSafeInteger(known.contextWindow)&&known.contextWindow>=2048?{contextWindow:known.contextWindow,maxOutputTokens:known.maxOutputTokens,source:"catalog" as const}:caps;
      },
      async *complete(
        request: import("@agent-compositor/core").CompletionRequest
      ) {
        await auth.refresh(
          request.profile ?? router.credentialProfile,
          request.signal
        );
        yield* router.complete(request);
      },
    };
    const harness = harnessControls(storage,config.config.agent??{},()=>core.sessionId,()=>core);
    const builtinNames=config.config.agent?.builtinTools;
    if(builtinNames!==undefined && (!Array.isArray(builtinNames) || builtinNames.some(name=>!builtinTools.some(t=>t.name===name))))
      throw new Error("agent.builtinTools must list known built-in tool names");
    for(const key of ['tools','controlTools','deferredTools'])if(config.config.agent?.[key]!==undefined && (!Array.isArray(config.config.agent[key]) || config.config.agent[key].some((v:unknown)=>typeof v!=="string")))
      throw new Error(`agent.${key} must be an array of tool names`);
    const shellSandbox = env.AGENT_SHELL_SANDBOX ?? config.config.agent?.shellSandbox;
    if (shellSandbox !== undefined && shellSandbox !== 'off' && shellSandbox !== 'bubblewrap') {
      throw Error('AGENT_SHELL_SANDBOX or agent.shellSandbox must be off or bubblewrap');
    }
    const sessionApprovals = new ApprovalSession();
    sessionApprovals.restore(approvals.session.list());
    const coreOptions: ConstructorParameters<typeof AgentCore>[0] = {
      agentId:options.agentId,
      isWorkBlocked:()=>pluginChangeActive||pluginFilesDirty,
      isToolWorkBlocked:name=>pluginChangeActive||(pluginFilesDirty&&name!=='extension_control'),
      userCommands:()=>[...new Map([
        ...(hostAgentCommand()?[['/agents',{name:'/agents',plugin:'agent-hub'}] as const]:[]),
        ...(hostTaskCommand()?[['/tasks',{name:'/tasks',plugin:'session-manager'}] as const]:[]),
        ...(hostAdvisorCommand()?[[advisorCommand.name,advisorCommand] as const]:[]),
        ...plugins.flatMap(plugin=>(plugin.commands??[]).filter(command=>command.execution==='immediate').map(command=>[command.name,{name:command.name,plugin:plugin.manifest.name}] as const)),
      ]).values()],
      cwd: options.cwd,
      homeDir:env.HOME??env.USERPROFILE,
      workspacePaths:[...(options.workspacePaths??[]),...(config.config.workspacePaths??[])],
      storage,
      createSubagentWorktree,
      prepareSubagentMemory,
      prepareSubagentWorktreeContext: ({cwd, signal, omitProjectInstructions}) => loadProjectContext(cwd, signal, omitProjectInstructions),
      subagentTypes,
      taskBackgroundDefaults: options.taskBackgroundDefaults,
      roleSkillPreloads: config.config.agent?.skills !== false,
      resolveUserPromptTool: (submitted, rewritten) => resolveSkillCommand(submitted, rewritten, config.config.agent?.skills !== false)
        ?? resolveLoopCommand(submitted, rewritten, plugins.some(plugin => plugin.manifest.name === 'background-jobs')),
      toolEnv: () => network.environment(),
      shellSandbox,
      fetch: network.fetch("tools"),
      auth: auth.provider,
      serviceProviders: config.config.serviceProviders,
      uiControllers:config.config.ui?.controllers,
      maxStepsPerTurn: options.maxSteps ?? (typeof config.config.agent?.maxSteps === "number" ? config.config.agent.maxSteps : 64),
      maxConsecutiveToolFailures:typeof config.config.agent?.maxConsecutiveToolFailures==='number'?config.config.agent.maxConsecutiveToolFailures:6,
      maxRepeatedQuerySteps:typeof config.config.agent?.maxRepeatedQuerySteps==='number'?config.config.agent.maxRepeatedQuerySteps:6,
      maxTokensPerTurn:
        options.maxTokensPerTurn ??
        (typeof config.config.agent?.maxTokensPerTurn === "number"
          ? config.config.agent.maxTokensPerTurn
          : undefined),
      maxTokensPerSession:
        options.maxTokensPerSession ??
        (typeof config.config.agent?.maxTokensPerSession === "number"
          ? config.config.agent.maxTokensPerSession
          : undefined),
      initialImages: options.images,
      model: () => router.model,
      advisor: () => hostEnabled(advisorCommand.plugin) ? advisor.route() : undefined,
      currentModelRoute: () => ({model:router.model,profile:router.credentialProfile,revision:router.routeRevision}),
      ...projectContext,
      services: {
        ...(hostEnabled("agent-harness") ? harness.services : {}),
        'service.workflow.pluginTemplates': (input: { action: 'list' } | { action: 'read' | 'resolve'; name: string }) => {
          if (input.action === 'list') {
            return { value: plugins.flatMap(plugin => [...(plugin.workflows?.keys() ?? [])]
              .map(name => `${plugin.manifest.name}:${name}`)).sort() };
          }
          const separator = input.name.indexOf(':');
          const owner = plugins.find(plugin => plugin.manifest.name === input.name.slice(0, separator));
          const selector = input.name.slice(separator + 1);
          const canonical = owner?.workflowAliases?.get(selector) ?? selector;
          const code = owner?.workflows?.get(canonical);
          if (input.action === 'resolve' && owner && code !== undefined) {
            return { value: { canonicalName: `${owner.manifest.name}:${canonical}`, code } };
          }
          return { value: code };
        },
        "service.agent.instructions": async (input: {toolNames?: readonly string[]}, signal, {cwd} = options) => {
          const base=hostEnabled("agent-harness")?await harness.services["service.agent.instructions"](input):{value:""};
          const budget = config.config.agent?.skillListingChars;
          const index = input.toolNames?.includes("skills") && config.config.agent?.skills !== false
            ? await (await skills(cwd)).renderIndex(signal, typeof budget === 'number' && Number.isInteger(budget) &&
              budget >= 256 && budget <= 65_536 ? budget : undefined) : "";
          return {value:[base.value,index].filter(Boolean).join("\n\n")};
        },
        "service.network.configure": async ({ config }: { config: any }) => ({
          value: network.configure(config),
        }),
        "service.usage.quota": readQuota,
        "service.skills.load": async ({ name }: { name: string }, signal, {cwd} = options) => ({
          value: await (await skills(cwd)).load(name, signal),
        }),
        'service.agent.open':async(args:any)=>{
          if(!hub)return{deny:'Enable agent-hub to open a side conversation; /btw --once <question> works without it'};
          return{value:await hub.open(args,{approve:onApproval,ask:onAsk,inputSource:()=>core.isUserInvocation?'user':'agent',resolveWorkspace:value=>core.workspace.resolve(value,{directory:true}),workspace:()=>core.workspace.list().filter(entry=>entry.path!==core.workspace.root)})};
        },
        ...(hub
          ? {
              "service.agent.control": async (args: any) => ({
                value: await hub.control(args, {
                  approve: onApproval,
                  ask: onAsk,
                  inputSource:()=>core.isUserInvocation?"user":"agent",
                  resolveWorkspace:value=>core.workspace.resolve(value,{directory:true}),
                  workspace:()=>core.workspace.list().filter(entry=>entry.path!==core.workspace.root),
                }),
              }),
            }
          : {}),
      },
      sessionId: adopt?.id ?? resumedSessionId ?? options.sessionId,
      provider,
      approvals: sessionApprovals,
      persistApprovals: approvals.save,
      rules: [
        ...(config.config.permissions?.rules ?? []),
        { tool: "skills", decision: "allow" },
        { tool: "task_plan", decision: "allow" },
        { tool: "enter_plan_mode", readOnly: true, decision: "allow" },
        { tool: "workflow_run", decision: "allow" },
        { tool: "extension_list", decision: "allow" },
        { tool: "agent_message", decision: "allow" },
      ],
      toolNames: config.config.agent?.tools as string[] | undefined,
      controlTools: config.config.agent?.controlTools as string[] | undefined,
      deferredTools: config.config.agent?.deferredTools as string[] | undefined,
      toolOverrides: toolOverrides(),
      tools: [
        ...builtinTools.filter(tool=>!builtinNames || (builtinNames as string[]).includes(tool.name)),
        ...(hostEnabled("agent-harness") ? [harness.tool] : []),
        ...(config.config.agent?.skills===false ? [] : [skillTool]),
        ...(hostEnabled(extensions.plugin.manifest.name) ? [extensions.tool] : []),
        ...(hostEnabled(market.plugin.manifest.name) ? [market.tool] : []),
        ...(hub && hostEnabled(hub.plugin.manifest.name) ? [hub.tool] : []),
      ],
      compaction:
        config.config.compaction?.enabled === false
          ? undefined
          : {
              budget: new TokenBudget({
                contextWindow: 32768,
                ...config.config.compaction,
              }),
              limits: () => config.config.compaction ?? {},
              summarize: createSummarizer(request=>core.streamModel(request),()=>core.getContextWindow()),
              fork: createSummarizer,
            },
      onApproval,
      onAsk,
      onBackgroundHumanOwner: context => closing ? undefined :
        (options.onBackgroundHumanOwner ?? humanRequests?.onBackgroundHumanOwner)?.(context),
      sessions: store,
      plugins: [
        ...(hostEnabled(harness.plugin.manifest.name) ? [harness.plugin] : []),
        ...plugins.map((p) => ({
          manifest: p.manifest,
          hooks: p.hooks,
          tier: p.tier,
          events: p.events,
          controllers:p.controllers,
        })),
        ...[controls,advisor.plugin,setup.plugin,sessionPlugin,extensions.plugin,market.plugin,auth.plugin,...(hub?[hub.plugin]:[])]
          .filter(plugin=>hostEnabled(plugin.manifest.name)),
      ],
      extraTools: extensionTools(plugins, lspTool),
    };
    const events = adopt?.events ?? resumedEvents;
    const core =
      events.length > 0
        ? AgentCore.resume(coreOptions, events)
        : new AgentCore(coreOptions);
    cores.add(core);void core.whenClosed.then(()=>cores.delete(core));harnesses.set(core,harness);sessionPlugins.set(core,sessionPlugin);
    const agentControl=coreOptions.services?.['service.agent.control'];
    if(agentControl)core.runtime.setResolver('service.agent.control',agentControl,{settleOnCancel:true,preserveResultOnCancel:true});
    hub?.bind({approve:onApproval,ask:onAsk,inputSource:()=>core.isUserInvocation?"user":"agent",resolveWorkspace:value=>core.workspace.resolve(value,{directory:true}),workspace:()=>core.workspace.list().filter(entry=>entry.path!==core.workspace.root)});
    installSessionServices(core, store, options.cwd);
    installPluginServices(core,userExtensionControl,(args,signal)=>market.tool.execute({signal},args));
    return core;
  };

  const resume: BuiltApp["resume"] = async (id, approve, ask) => {
    const meta = await store.findByPrefix(id, options.cwd);
    if (!meta) throw new Error("Session not found or ambiguous");
    const session = await store.load(meta.id, options.cwd);
    return createCore(approve, ask, { id: meta.id, events: session.events });
  };
  const reloadPlugins = async (core: AgentCore): Promise<string> => {
    if (core.isClosed) throw Error('Cannot reload a closed session');
    if (pluginChangeActive||hub?.isBusy()||[...cores].some(item=>item.isClosed||item.getState() === "running" || item.hasActiveOperations))
      return pluginReloadBusy;
    if(hub&&!hub.beginPluginReload())return pluginReloadBusy;
    pluginChangeActive=true;
    let replacedPlugins = false;
    try{
    const nextClaudeOptions = await claudeOptions();
    const pendingErrors=await extensions.applyPending(()=>{pluginFilesDirty=true;});
    await extensions.refresh();
    const next = await loadPluginsFromDisk([...new Set([...dirs,...extensions.boundDirectories()])], disabled(), extensions.enabled(), accepts, nextClaudeOptions);
    next.plugins = next.plugins.filter(
      (p) => !config.config.disabledPlugins?.includes(p.manifest.name)
    );
    const nextSubagentTypes = composePluginAgentRoles(baseSubagentTypes, next.plugins, router.profiles, next.errors);
    const nextLspTool = lspForPlugins(next.plugins);
    const nextTools = extensionTools(next.plugins, nextLspTool);
    let targets:AgentCore[]=[];
    await store.replaceWith(()=>prepareRepository(next.plugins),()=>{
      targets=[...cores];
      if(!targets.includes(core)||hub?.isBusy()||targets.some(item=>item.isClosed||item.getState()==='running'||item.hasActiveOperations))
        throw Error('Wait until all sessions finish before /reload.');
      for(const target of targets)target.replacePlugins(
      [
        ...(hostEnabled("agent-harness",next.plugins) && harnesses.get(target) ? [harnesses.get(target)!.plugin] : []),
        ...next.plugins.map((p) => ({
          manifest: p.manifest,
          hooks: p.hooks,
          tier: p.tier,
          events: p.events,
          controllers:p.controllers,
        })),
        ...[controls,advisor.plugin,setup.plugin,sessionPlugins.get(target)!,extensions.plugin,market.plugin,auth.plugin,...(hub?[hub.plugin]:[])]
          .filter(plugin=>hostEnabled(plugin.manifest.name,next.plugins)),
      ],
      nextTools,
      toolOverrides(next.plugins), nextSubagentTypes
    );});
    await Promise.allSettled(plugins.map((p) => p.dispose?.()));
    plugins.splice(0, plugins.length, ...next.plugins);
    subagentTypes = nextSubagentTypes;
    lspTool = nextLspTool;
    errors.splice(0,errors.length,...next.errors);
    syncMcpContributions(plugins);
    replacedPlugins = true;
    pluginFilesDirty = false;
    await Promise.all(targets.map(target=>target.duringPluginReload(()=>target.host.emit("session.reload", {
      plugins: plugins.map((p) => ({
        name: p.manifest.name,
        version: p.manifest.version,
        tier: p.tier,
      })),
    }))));
    try{await hub?.reloadPlugins();}catch(error){throw Error(`Main plugins reloaded, but managed agent reload failed: ${String(error)}`);}
    const resultErrors=[...pendingErrors,...next.errors.map(e=>e.error)];
    return `Reloaded ${plugins.length} plugins.${resultErrors.length?' Errors: '+resultErrors.join('; '):' '}`;
    }finally{hub?.endPluginReload(!replacedPlugins&&!pluginFilesDirty);finishPluginChange();}
  };
  const commands = ():AppCommand[] =>
    [
      ...new Map<string,AppCommand>([
        ...plugins
          .flatMap(plugin=>(plugin.commands??[]).map(command=>({...command,
            ...(command.execution||command.ui?{plugin:plugin.manifest.name}:{}),
            ...(command.ui?{ui:{site:`plugin-${plugin.manifest.name}-${command.ui.site}`}}:{}),
          })))
          .map((command) => [command.name, command] as const),
        [
          "/reload",
          { name: "/reload", description: "Reload disk plugins" },
        ] as const,
        ['/chat',{name:'/chat',description:'Return to the main conversation'}] as const,
        ['/recover',{name:'/recover',description:'Review recovered messages',usage:'/recover [show|retry|discard N]'}] as const,
        ...(config.config.agent?.skills !== false && (!Array.isArray(config.config.agent?.tools) || config.config.agent.tools.includes('skills'))
          ? [['/skill', {name:'/skill', description:'Run a saved skill', usage:'/skill <name> [instructions]'}] as const] : []),
        ...(hostTaskCommand() ? [['/tasks',{name:'/tasks',description:'Inspect background tasks and review their requests',
          usage:'/tasks [review [id]|status <id>|stop <id>|continue <id> <instructions>]',execution:'immediate',plugin:'session-manager'}] as const] : []),
        ['/windows',{name:'/windows',description:'Find, focus or reopen a terminal window'}] as const,
        [
          "/extensions",
          {
            name: "/extensions",
            description: "Manage extensions",
            usage:
              "/extensions list|install|update|enable|disable|remove [name] [ref]",
          },
        ] as const,
        ...(hostAgentCommand()
          ? [
              [
                "/agents",
                {
                  name: "/agents",
                  plugin:'agent-hub',
                  description: "Manage independent agents",
                  execution:'immediate' as const,
                  usage:
                    "/agents [create|send|stop|archive|merge|parent] [id/name] [prompt]",
                },
              ] as const,
            ]
          : []),
        ...['/workspace','/settings', '/providers', '/models', '/tasks', '/continue'].map(name => [name, {name,description:name==='/workspace'?'List or attach working directories':name==='/tasks'?'Show saved task progress':name==='/continue'?'Continue unfinished work':'Manage model providers and connections',usage:name}] as const),
        ['/setup',{name:'/setup',description:'Set up a model and choose optional tools',usage:'/setup',ui:{site:'plugin-setup-guide-setup'}}] as const,
        ...(hostAdvisorCommand()?[[advisorCommand.name,advisorCommand] as const]:[]),
        ...["/auth", "/login", "/logout"].map(
          (name) =>
            [
              name,
              {
                name,
                description: "Manage provider access",
                usage: `${name} [profile] [ENV_VAR]`,
              },
            ] as const
        ),
        ...sessionCommandNames.filter(name => !plugins.some(plugin => plugin.commands?.some(command => command.name === name))).map(
          (name) =>
            [
              name,
              {
                name,
                plugin: sessionPlugin.manifest.name,
                ...(['/history', '/sessions', '/resume'].includes(name) ? {ui: {site: 'plugin-session-manager-sessions'}} : {}),
                description: ["/history", "/sessions", "/resume"].includes(name) ? "Search and resume saved chats" : "Manage saved sessions",
                usage: `${name} [name, id or search]`,
              },
            ] as const
        ),
        [
          "/model",
          {
            name: "/model",
            description: "Choose a model profile",
            usage: "/model [profile or model]",
          },
        ] as const,
        [
          "/marketplace",
          {
            name: "/marketplace",
            description: "Manage plugin marketplaces",
            usage: "/marketplace [list|add source|update name|remove name]",
          },
        ] as const,
      ]).values(),
    ].filter(command=> {
      if(plugins.some(p=>p.commands?.some(c=>c.name===command.name)))return true;
      const owners:Record<string,string>={
        '/agents':'agent-hub',
        '/setup':setup.plugin.manifest.name,
        '/workspace':'agent-harness','/tasks':'agent-harness','/continue':'agent-harness',
        '/settings':controls.manifest.name,'/providers':controls.manifest.name,'/models':controls.manifest.name,'/model':controls.manifest.name,
        '/auth':auth.plugin.manifest.name,'/login':auth.plugin.manifest.name,'/logout':auth.plugin.manifest.name,
        '/extensions':extensions.plugin.manifest.name,'/marketplace':market.plugin.manifest.name,
        ...Object.fromEntries(['/sessions','/history','/resume','/fork','/rename','/archive','/unarchive'].map(name=>[name,sessionPlugin.manifest.name]))};
      return !owners[command.name] || hostEnabled(owners[command.name]);
    }).sort((a, b) => a.name.localeCompare(b.name));
  let savedRules = structuredClone(config.config.ui?.rules ?? []);
  let saveQueue = Promise.resolve();
  const savePlacement: BuiltApp["savePlacement"] = (rule) => {
    const operation = saveQueue.then(async () => {
      const result = await savePlacementRule(options.cwd, rule, savedRules);
      savedRules = result.rules;
      return result.path;
    });
    saveQueue = operation.then(
      () => {},
      () => {}
    );
    return operation;
  };
  const layoutPath = path.join(storage.paths.state, "layout.json");
  const loadLayout = () =>
    readFile(layoutPath, "utf8")
      .then(JSON.parse)
      .catch(() => undefined);
  let layoutWrites = Promise.resolve();
  const saveLayout = (layout: unknown) => {
    const next = layoutWrites.then(async () => {
      await mkdir(path.dirname(layoutPath), { recursive: true });
      await writeFile(layoutPath + ".tmp", JSON.stringify(layout, null, 2));
      await rename(layoutPath + ".tmp", layoutPath);
    });
    layoutWrites = next.catch(() => {});
    return next;
  };
  return {
    close: signal => {
      let unbind=()=>{};
      if(signal){const source=AbortSignal.any([signal]),abort=()=>closeCancellation.abort(source.reason);source.addEventListener('abort',abort,{once:true});if(source.aborted)abort();unbind=()=>source.removeEventListener('abort',abort);}
      closing=true;extensions.closePending();pluginChangeListeners.clear();
      const work=closePromise??=Promise.resolve().then(async () => {
        humanRequests=undefined;
        await hub?.close(closeCancellation.signal);
        await Promise.allSettled([...cores].map(core=>core.close(closeCancellation.signal)));cores.clear();
        await Promise.allSettled(plugins.map((p) => p.dispose?.()));
        await store.dispose();
        await network.close();
      });
      void work.then(unbind,unbind);return work;
    },
    bindHumanRequests(handlers){
      if(closing)throw Error('The application is closed');
      const binding=Object.freeze({...handlers});humanUiRegistered=true;humanRequests=binding;
      return()=>{if(humanRequests===binding)humanRequests=undefined;};
    },
    storage,
    loadLayout,
    saveLayout,
    resume,
    config,
    plugins,
    pluginErrors: errors,
    store,
    resumedEvents,
    createCore,
    reloadPlugins,
    onPluginChanges: listener => {
      pluginChangeListeners.add(listener);
      return () => { pluginChangeListeners.delete(listener); };
    },
    commands,
    bindHistoryPresenter: (core, presenter) => {
      const history = sessionPlugins.get(core);
      if (!history || !core.host.hasPlugin('session-manager', 'trusted'))throw new Error('History is unavailable for this session');
      return history.bindPresenter(presenter);
    },
    shouldOfferSetup:async()=>!options.resumeSessionId&&!options.continueLatest&&resumedEvents.length===0&&hostEnabled(setup.plugin.manifest.name)&&await setup.shouldOffer(),
    savePlacement,
  };
}

function resolveProvider(
  config: Record<string, unknown>,
  env: NodeJS.ProcessEnv
): ProviderSettings {
  const providers = (config.providers ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const def = providers.default ?? {};
  const type = def.type as ProviderProfile["type"];
  const baseUrl =
    (env.AGENT_BASE_URL as string) ??
    (def.baseUrl as string) ??
    (type === "anthropic"
      ? "https://api.anthropic.com/v1"
      : type === "gemini"
      ? "https://generativelanguage.googleapis.com/v1beta"
      : type === "openai-responses"
      ? "https://api.openai.com/v1"
      : "http://127.0.0.1:11434/v1");
  const apiKey =
    env.AGENT_API_KEY ??
    (def.apiKeyEnv ? env[String(def.apiKeyEnv)] : (def.apiKey as string)) ??
    (type ? "" : "ollama");
  const model =
    (env.AGENT_MODEL as string) ??
    (def.model as string) ??
    (config.model as string) ??
    "gemma4:31b-cloud";
  return {
    baseUrl,
    apiKey,
    model,
    type: def.type as ProviderProfile["type"],
    reasoningEffort: def.reasoningEffort as string | undefined,
  };
}

function defaultPluginDirs(cwd: string, env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME ?? env.USERPROFILE ?? "";
  const dirs: string[] = [];
  if (home) dirs.push(path.join(home, ".agent-compositor", "plugins"));
  dirs.push(
    path.join(cwd, "plugins"),
    path.join(cwd, ".agent-compositor/plugins")
  );
  return dirs;
}

function resolveDir(p: string, cwd: string): string {
  return path.isAbsolute(p) ? p : path.join(cwd, p);
}
