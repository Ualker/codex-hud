import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { Daemon } from './daemon.js';
import { providerVersion } from './registration.js';
import { listPanes } from './panes.js';
import { getCodexHome } from '../utils/codex-path.js';
import { tmux } from '../observer/settings.js';

async function manage() {
  const [action, ...args] = process.argv.slice(2);
  if (action !== 'launch' && action !== 'preview' && action !== 'reload') throw new Error('Unknown provider action');
  if (action === 'launch' ? args.length !== 1 || !args[0] : args.length !== 0) throw new Error('Invalid provider arguments');
  const node = process.argv0;
  if (!node.startsWith('/') || realpathSync(node) !== process.execPath) throw new Error('Expected an absolute Node executable');
  const socket = tmux('display-message', '-p', '#{socket_path}');
  if (!socket || !socket.startsWith('/')) throw new Error('Cannot locate the tmux server');
  const launch = action === 'launch';
  const targets = launch ? [] : (await listPanes(socket)).filter(p => !p.embedded);
  // A resource readiness probe needs one thread ID, not an exclusive pane.
  // Rendering still refuses to publish private details for ambiguous routes.
  const bad = targets.find(p => p.problem && p.problem !== 'ambiguous thread');
  if (bad) throw new Error('Unverified HUD ' + bad.main + ' (' + bad.problem + ')');
  // The local unix:// transport keeps normal TUI launches on the shared
  // daemon even when the CLI is given per-invocation display overrides.
  if (launch && !existsSync(join(getCodexHome(), 'app-server-control/app-server-control.sock'))) {
    execFileSync(args[0], ['app-server', 'daemon', 'start'], { stdio: 'ignore', timeout: 15_000 });
  }
  const daemon = new Daemon();
  try {
    await daemon.open();
    const threads = [...new Set(targets.map(p => p.thread))];
    const { changed, build } = await daemon.prepare(threads, socket, true, node, action);
    if (!launch) {
      const count = threads.length + (threads.length === 1 ? ' thread' : ' threads');
      const registration = 'registration ' + (changed ? 'update' : 'unchanged');
      const release = providerVersion ? 'HUD v' + providerVersion + ', ' : '';
      console.log(action === 'preview'
        ? 'Preview native provider ' + build + ' on disk (' + release + count + ', ' + registration + ', running build not probed)'
        : 'Verified native provider ' + build + ' (' + release + count + ', ' + registration + ')');
    }
  } finally { daemon.close(); }
}

manage().catch(error => {
  // Avoid leaking either the command line or any layer of config/read.
  const reason = error instanceof Error && !('code' in error) ? error.message : 'local daemon unavailable';
  console.error('Codex HUD: ' + reason);
  process.exitCode = 1;
});
