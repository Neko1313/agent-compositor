import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { open, readlink, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import type { CommandLauncher, CommandProcess } from './execution.js';

const runtimeMounts = ['/usr', '/bin', '/sbin', '/lib', '/lib64'];
const virtualMounts = ['/dev', '/proc', '/sys', '/etc', '/run'];
const broadRoots = ['/', '/home', '/root', '/tmp', '/var', '/var/tmp'];
const bubblewrap = '/usr/bin/bwrap';

function within(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === '' || (path !== '..' && !path.startsWith('../') && !isAbsolute(path));
}

export function bubblewrapShell(
  workspaceFor: (cwd: string) => string | undefined,
  home: string,
  privatePaths: readonly string[],
): CommandLauncher {
  return async (command, cwd) => {
    if (process.platform !== 'linux') throw Error('The bubblewrap shell sandbox requires Linux.');
    const root = workspaceFor(cwd);
    if (!root || !isAbsolute(root) || !within(root, cwd) || broadRoots.includes(root) ||
        [...runtimeMounts, ...virtualMounts].some(path => within(path, root) || within(root, path))) {
      throw Error('The shell sandbox requires a project directory outside system paths.');
    }

    const hidden: string[] = [];
    for (const path of [home, ...privatePaths, join(root, '.agent-compositor')]) {
      let canonical: string;
      try { canonical = await realpath(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (canonical === root || (path !== home && within(canonical, root))) {
        throw Error('The shell sandbox cannot expose the host home or private storage as a workspace.');
      }
      if (within(root, canonical) && (await stat(canonical)).isDirectory()) hidden.push(canonical);
    }
    // Mount only the outermost protected locations. Their contents are absent.
    hidden.sort((a, b) => a.length - b.length);
    const masks = hidden.filter((path, index) => !hidden.slice(0, index).some(parent => within(parent, path)));
    if (masks.some(path => within(path, cwd))) throw Error('The shell sandbox cannot start in private storage.');

    const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      // Use the opened directory so a concurrent path replacement cannot change the mount source.
      if (await readlink(`/proc/self/fd/${directory.fd}`) !== root) throw Error('The sandbox workspace moved before launch.');
      const args = [
        '--die-with-parent', '--new-session', '--unshare-user', '--disable-userns',
        '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--cap-drop', 'ALL',
        ...runtimeMounts.flatMap(path => ['--ro-bind-try', path, path]),
        '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
        '--dir', '/tmp/compositor-home',
        '--bind-fd', '3', root,
        ...masks.flatMap(path => ['--tmpfs', path]),
        '--clearenv', '--setenv', 'HOME', '/tmp/compositor-home', '--setenv', 'TMPDIR', '/tmp',
        '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'LANG', 'C.UTF-8',
        '--chdir', cwd, '--', '/bin/sh', '-c', command,
      ];
      // The fourth descriptor is the workspace. Stdout and stderr remain pipes.
      const child = spawn(bubblewrap, args, {cwd:'/', env:{}, stdio:['ignore','pipe','pipe',directory.fd], detached:true}) as CommandProcess;
      const release = () => { void directory.close().catch(() => {}); };
      child.once('spawn', release);
      child.once('error', release);
      return child;
    } catch (error) {
      await directory.close();
      throw error;
    }
  };
}
