import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, extname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stopProcess } from './execution.js';

type Message = Record<string, unknown>;
const headerLimit = 8192;
const bodyLimit = 4 * 1024 * 1024;

export async function languageServerProcess(command: string, extras: Record<string, string> = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|LANG|LC_ALL)$/i.test(key)));
  const env = Object.fromEntries(
    [...Object.entries(base), ...Object.entries(extras)].map(([key, value]) =>
      [key.toUpperCase() === 'PATH' ? 'PATH' : key, value]),
  );
  const directories = (env.PATH ?? '').split(delimiter).filter(isAbsolute);
  env.PATH = directories.join(delimiter);
  if (isAbsolute(command)) return { command, env };
  const names = process.platform === 'win32' && !extname(command) ? [command + '.exe'] : [command];
  for (const directory of directories) {
    for (const name of names) {
      const file = join(directory, name);
      try {
        if (!(await stat(file)).isFile()) continue;
        await access(file, constants.X_OK);
        return { command: file, env };
      } catch {
        // A later PATH directory can still contain an executable.
      }
    }
  }
  throw Error(`Could not find the configured language server ${command} on PATH.`);
}

function configurationSection(settings: unknown, section: unknown): unknown {
  if (typeof section !== 'string' || !section) return settings ?? null;
  let value = settings;
  if (value && typeof value === 'object' && Object.hasOwn(value, section)) return (value as Message)[section];
  for (const key of section.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return null;
    value = (value as Message)[key];
  }
  return value ?? null;
}

export class LspConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffered: Buffer = Buffer.alloc(0);
  private size: number | undefined;
  private nextId = 0;
  private failure?: Error;
  private closed = false;
  private crashed = false;
  private pending?: { id: number; resolve: (result: unknown) => void; reject: (error: Error) => void };
  onNotification?: (method: string, params: unknown) => void;
  get isUsable(): boolean { return !this.failure; }
  get hasCrashed(): boolean { return this.crashed; }

  constructor(
    command: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; settings?: unknown; shutdownTimeout?: number },
    private readonly workspaceFolder: { uri: string; name: string },
  ) {
    this.settings = options.settings;
    this.shutdownTimeout = options.shutdownTimeout ?? 500;
    this.child = spawn(command, args, {
      cwd: options.cwd, env: options.env, stdio: 'pipe', windowsHide: true, detached: process.platform !== 'win32',
    });
    this.child.stderr.resume();
    this.child.on('error', () => this.crash('Could not start the configured language server.'));
    this.child.on('exit', () => this.crash('The language server exited.'));
    this.child.stdin.on('error', () => this.crash('The language server input closed.'));
    this.child.stdout.on('error', () => this.crash('The language server output closed.'));
    this.child.stdout.on('data', (chunk: Buffer) => {
      if (this.failure) return;
      try {
        this.receive(chunk);
      } catch {
        this.fail('The language server sent an invalid or oversized message.');
        this.close();
      }
    });
  }

  private readonly settings: unknown;
  private readonly shutdownTimeout: number;

  private fail(message: string): void {
    this.failure ??= Error(message);
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(this.failure);
  }

  private crash(message: string): void {
    if (!this.failure) this.crashed = true;
    this.fail(message);
    this.close();
  }

  cancel(signal: AbortSignal): void {
    this.fail(signal.reason?.name === 'TimeoutError' ? 'The language server timed out.' : 'Language server request cancelled.');
    this.close();
  }

  private write(message: Message): void {
    if (this.failure) throw this.failure;
    const body = JSON.stringify({ jsonrpc: '2.0', ...message });
    const length = Buffer.byteLength(body);
    if (length > bodyLimit) throw Error('The client message exceeds the language server protocol limit.');
    this.child.stdin.write(`Content-Length: ${length}\r\n\r\n${body}`);
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, params });
  }

  async request(method: string, params?: unknown): Promise<unknown> {
    if (this.failure) throw this.failure;
    if (this.pending) throw Error('A language server request is already active.');
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending = { id, resolve, reject };
      try {
        this.write({ id, method, params });
      } catch {
        this.fail('Could not write to the language server.');
      }
    });
  }

  private receive(chunk: Buffer): void {
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk;
    while (this.buffered.length) {
      if (this.size === undefined) {
        const end = this.buffered.indexOf('\r\n\r\n');
        if (end < 0 && this.buffered.length <= headerLimit) return;
        if (end < 0 || end > headerLimit) throw Error('Invalid LSP header.');
        const header = this.buffered.subarray(0, end).toString('ascii');
        const lengths = [...header.matchAll(/^Content-Length:[ \t]*(\d+)[ \t]*\r?$/gim)];
        const length = Number(lengths[0]?.[1]);
        if (lengths.length !== 1 || length < 1 || length > bodyLimit) throw Error('Invalid LSP length.');
        this.size = length;
        this.buffered = this.buffered.subarray(end + 4);
      }
      if (this.buffered.length < this.size) return;
      const body = this.buffered.subarray(0, this.size);
      this.buffered = this.buffered.subarray(this.size);
      this.size = undefined;
      this.dispatch(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
    }
  }

  private dispatch(message: Message): void {
    if (message?.jsonrpc !== '2.0') throw Error('Invalid JSON-RPC version.');
    const { id, method, params } = message;
    if (typeof method === 'string') {
      if (id === undefined) {
        this.onNotification?.(method, params);
        return;
      }
      if (method === 'workspace/configuration') {
        const items = (params as { items?: { section?: unknown }[] } | undefined)?.items;
        if (Array.isArray(items) && items.length > 64) {
          this.write({ id, error: { code: -32602, message: 'Too many configuration sections.' } });
          return;
        }
        const result = Array.isArray(items) ? items.map(item => configurationSection(this.settings, item?.section)) : [];
        this.write({ id, result });
      } else if (method === 'workspace/workspaceFolders') {
        this.write({ id, result: [this.workspaceFolder] });
      } else if (method === 'workspace/applyEdit') {
        this.write({ id, result: { applied: false, failureReason: 'Use the Compositor edit tool.' } });
      } else {
        this.write({ id, error: { code: -32601, message: 'Unsupported client method.' } });
      }
      return;
    }
    const pending = this.pending;
    if (!pending || pending.id !== id) return;
    this.pending = undefined;
    if (message.error) pending.reject(Error('The language server rejected the request.'));
    else if ('result' in message) pending.resolve(message.result);
    else pending.reject(Error('The language server response had no result.'));
  }

  async shutdown(): Promise<void> {
    const exited = new Promise<void>(resolve => this.child.once('close', () => resolve()));
    try {
      await Promise.race([
        delay(this.shutdownTimeout, undefined, { ref: false }),
        this.request('shutdown').then(async () => {
          this.notify('exit');
          this.child.stdin.end();
          await exited;
        }),
      ]);
    } catch {
      // Cleanup must also work for crashed or cancelled servers.
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.fail('The language server connection closed.');
    stopProcess(this.child);
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
  }
}
