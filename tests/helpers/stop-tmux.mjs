import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

function running(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

export async function waitForExit(children) {
  const end = Date.now() + 6000;
  for (;;) {
    const live = children.filter(child => child && child.exitCode === null && child.signalCode === null);
    if (!live.length) return;
    if (Date.now() >= end) throw new Error('Fixture children still running: ' + live.map(child => child.pid).join(', '));
    await delay(40);
  }
}

// kill-server acknowledges shutdown before supervisors finish exit traps
// and Node flushes compile caches. Wait for the writers, then let the caller
// remove its own root. Never inherit the developer's tmux socket.
export async function stopTmux(tmpdir, name = 'default') {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('Unexpected fixture socket name');
  if (!isAbsolute(tmpdir)) throw new Error('Expected an absolute TMUX_TMPDIR');
  if (!existsSync(tmpdir)) return;
  const root = realpathSync(tmpdir);
  const privateDirectory = path => {
    const stat = lstatSync(path);
    return stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077);
  };
  if (['/tmp', '/private/tmp', '/'].includes(root) || !lstatSync(tmpdir).isDirectory() ||
      !(privateDirectory(root) || privateDirectory(dirname(root)))) {
    throw new Error('Expected a private TMUX_TMPDIR');
  }
  const socket = join(root, 'tmux-' + process.getuid(), name);
  if (!existsSync(socket)) return;
  const stat = lstatSync(socket);
  if (!privateDirectory(dirname(socket)) || !stat.isSocket() || stat.uid !== process.getuid()) throw new Error('Unexpected fixture socket');
  const invoke = (...args) => {
    const result = spawnSync('tmux', ['-u', '-S', socket, ...args], { encoding: 'utf8', timeout: 5000 });
    if (result.error) throw result.error;
    if (result.status !== 0 && !/no server running|[Cc]onnection refused|[Nn]o such file/.test(result.stderr)) {
      throw new Error('Private tmux shutdown failed at ' + args[0] + ' (exit ' + result.status + ')');
    }
    return result.stdout;
  };
  const pids = new Set();
  const add = pid => { if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) pids.add(pid); };
  const panes = invoke('list-panes', '-a', '-F', '#{pid} #{pane_pid} #{@codex_hud_supervisor} #{@codex_hud_diagnostics}');
  for (const line of panes.trimEnd().split('\n')) {
    const [server, owner, supervisor, diagnostics] = line.split(' ');
    for (const pid of [server, owner, supervisor]) add(Number(pid));
    if (diagnostics) {
      let runtime;
      try { runtime = JSON.parse(Buffer.from(diagnostics, 'base64')); }
      catch { continue; } // fixtures intentionally exercising malformed diagnostics
      if (runtime?.role === 'observer' && runtime.parentPid === Number(supervisor)) add(runtime.pid);
    }
  }
  for (const pid of invoke('list-clients', '-F', '#{client_pid}').trim().split('\n')) add(Number(pid));
  invoke('kill-server');
  const end = Date.now() + 6000;
  do {
    const remaining = [...pids].filter(running);
    if (!remaining.length) return;
    if (Date.now() > end) {
      // Container PID 1 can leave zombies around after all FDs are closed.
      const states = spawnSync('ps', ['-o', 'stat=', '-p', remaining.join(',')], { encoding: 'utf8', timeout: 1500 });
      if (states.status === 0 && states.stdout.trim().split(/\s+/).every(s => s.startsWith('Z'))) return;
      if (remaining.some(running)) throw new Error('Fixture workers still running after shutdown: ' + remaining.join(', '));
      return;
    }
    await delay(40);
  } while (true);
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await stopTmux(process.argv[2]);
