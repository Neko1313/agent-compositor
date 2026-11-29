import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, readdir } from 'node:fs/promises';
import { devNull } from 'node:os';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  const workerConfig = env ? ['-c', 'core.fsmonitor=false'] : [];
  return exec('git', ['-c', `core.hooksPath=${devNull}`, ...workerConfig, ...args],
    { cwd, env, timeout: 30_000, maxBuffer: 1_000_000 });
}

/** Supply a start point to create a branch, or attach a branch already reserved by the caller. */
export function addGitWorktree(cwd: string, directory: string, branch: string, startPoint?: string, env?: NodeJS.ProcessEnv) {
  const args = startPoint === undefined ? ['--', directory, branch] : ['-b', branch, '--', directory, startPoint];
  return git(cwd, ['worktree', 'add', ...args], env);
}

function workerGitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const path = (env.PATH ?? process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter);
  return {
    ...(path ? { PATH: path } : {}),
    HOME: env.HOME,
    SystemRoot: env.SystemRoot,
    LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_COMMITTER_NAME: 'Agent Compositor',
    GIT_COMMITTER_EMAIL: 'agent-compositor@localhost',
  };
}

async function lstatIfPresent(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function registeredWorktrees(cwd: string, env: NodeJS.ProcessEnv) {
  const { stdout } = await git(cwd, ['worktree', 'list', '--porcelain', '-z'], env);
  return stdout.split('\0\0').map(record => record.split('\0'));
}

async function reflog(cwd: string, ref: string, env: NodeJS.ProcessEnv) {
  const { stdout } = await git(cwd, ['reflog', 'show', '--format=%H%x00%gD%x00%gs', ref], env);
  return stdout;
}

type WorktreeDisposition = 'removed' | 'retained';
interface WorkerLeaseRequest { cwd: string; agentId: string; signal: AbortSignal }

/** Create isolated worker checkouts and release worktrees still at their pristine baseline. */
export function createWorkerWorktrees(stateDir: string, processEnvironment = process.env) {
  const env = workerGitEnvironment(processEnvironment);
  return async ({ cwd, signal }: WorkerLeaseRequest) => {
    signal.throwIfAborted();
    const sourceCwd = await realpath(cwd);
    const source = await realpath((await git(sourceCwd, ['rev-parse', '--show-toplevel'], env)).stdout.replace(/\r?\n$/u, ''));
    const subdirectory = relative(source, sourceCwd);
    if (subdirectory === '..' || subdirectory.startsWith('..' + sep) || isAbsolute(subdirectory))
      throw Error('Worker directory must be inside the Git checkout.');
    const commit = (await git(source, ['rev-parse', '--verify', 'HEAD^{commit}'], env)).stdout.trim();
    if (subdirectory) {
      const target = commit + ':' + subdirectory.split(sep).join('/');
      const kind = await git(source, ['cat-file', '-t', target], env).then(result => result.stdout.trim(), () => undefined);
      if (kind !== 'tree') throw Error('Worker directory must be a directory in committed HEAD.');
    }
    const state = await realpath(stateDir);
    const parent = join(state, 'worker-worktrees');
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const parentStat = await lstat(parent);
    if (!parentStat.isDirectory() || (process.platform !== 'win32' && (parentStat.mode & 0o077) !== 0)) {
      throw Error('The worker worktree directory must be a private directory.');
    }
    const id = randomUUID();
    const directory = join(parent, id);
    const workerCwd = join(directory, subdirectory);
    const branch = `agent-worker/${id}`;
    const ref = `refs/heads/${branch}`;
    const gitFilePath = join(directory, '.git');
    let baseline: { gitFile: string; admin: string; headLog: string; branchLog: string } | undefined;
    let leaseClose: Promise<WorktreeDisposition> | undefined;

    const removePristine = async (): Promise<WorktreeDisposition> => {
      try {
        if (await realpath(parent) !== parent) return 'retained';
        const records = await registeredWorktrees(source, env);
        const registered = records.find(record => record.includes(`worktree ${directory}`));
        const info = await lstatIfPresent(directory);
        if (info) {
          if (!baseline || !info.isDirectory() || await realpath(directory) !== directory ||
            !registered?.includes(`branch ${ref}`) || !registered.includes(`HEAD ${commit}`) ||
            !(await lstat(gitFilePath)).isFile() || await readFile(gitFilePath, 'utf8') !== baseline.gitFile) return 'retained';
          const [headLog, branchLog, administrativeFiles, index, status] = await Promise.all([
            reflog(directory, 'HEAD', env),
            reflog(directory, ref, env),
            readdir(baseline.admin),
            git(directory, ['ls-files', '-v', '-z'], env),
            git(directory, ['-c', 'core.untrackedCache=false', '-c', 'core.ignoreStat=false',
              '-c', 'core.trustctime=true', '-c', 'core.checkStat=default', '-c', 'core.fileMode=true',
              'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=none'], env),
          ]);
          if (headLog !== baseline.headLog || branchLog !== baseline.branchLog ||
            administrativeFiles.some(name => /^(?:MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|rebase-apply|rebase-merge|sequencer)$/.test(name)) ||
            index.stdout.split('\0').some(entry => entry && !entry.startsWith('H ')) || status.stdout) return 'retained';
          await git(source, ['worktree', 'remove', '--', directory], env);
        } else if (registered || records.some(record => record.includes(`branch ${ref}`))) {
          return 'retained';
        }
        // Compare the old value before deleting the branch.
        await git(source, ['update-ref', '-d', ref, commit], env);
        return 'removed';
      } catch { return 'retained'; }
    };
    const close = () => leaseClose ??= removePristine();

    signal.throwIfAborted();
    await git(source, ['update-ref', '--create-reflog', ref, commit, ''], env);
    try {
      // Let a mutating Git process settle before touching its worktree or branch during cleanup.
      signal.throwIfAborted();
      await addGitWorktree(source, directory, branch, undefined, env);
      const [gitFile, admin, headLog, branchLog] = await Promise.all([
        readFile(gitFilePath, 'utf8'),
        git(directory, ['rev-parse', '--absolute-git-dir'], env).then(result => result.stdout.replace(/\r?\n$/u, '')),
        reflog(directory, 'HEAD', env),
        reflog(directory, ref, env),
      ]);
      baseline = { gitFile, admin, headLog, branchLog };
      signal.throwIfAborted();
      if (await realpath(workerCwd).catch(() => undefined) !== workerCwd ||
          !(await lstatIfPresent(workerCwd))?.isDirectory())
        throw Error('The worker directory is unavailable in the new worktree.');
      signal.throwIfAborted();
      return { cwd: workerCwd, root: directory, branch, close };
    } catch (error) {
      if (await close() === 'retained') {
        throw Error(`Unable to allocate a worker worktree. Retained ${directory} on ${branch} for review.`, { cause: error });
      }
      throw error;
    }
  };
}
