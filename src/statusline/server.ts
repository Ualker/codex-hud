import { once } from 'node:events';
import { closeSync, constants, openSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { WriteStream } from 'node:tty';
import { Popup } from './details.js';
import { respond } from './mcp.js';
import { paneRoutes } from './panes.js';
import { FooterViews } from './views.js';

// MCP stdio is piped. In embedded mode the controlling tty is the actual
// Codex pane. Keep one handle for the lifetime of this process.
function terminal() {
  try {
    const fd = openSync('/dev/tty', constants.O_WRONLY | constants.O_NOCTTY);
    try {
      const tty = new WriteStream(fd) as WriteStream & { _refreshSize?: () => void };
      tty.on('error', () => report('tty'));
      tty.unref();
      return tty;
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  } catch (error) {
    if (!['ENXIO', 'ENOENT', 'ENODEV', 'ENOTTY'].includes((error as NodeJS.ErrnoException).code ?? '')) report('tty');
  }
}

const reported = new Set<string>();
const socket = process.argv[2] === '--tmux' ? process.argv[3] : undefined;
const routes = socket ? paneRoutes(socket) : undefined;
const tty = socket ? undefined : terminal();
function terminalSize() {
  // Node caches the size and refreshes only stdout/stderr on SIGWINCH.
  // MCP children are a different process group and don't get that signal.
  tty?._refreshSize?.();
  return tty?.columns ? { width: tty.columns, height: tty.rows || undefined } : undefined;
}
function report(source: string) {
  if (reported.has(source)) return;
  reported.add(source);
  process.stderr.write('Codex HUD: ' + source + ' unavailable. Omitting optional data.\n');
}

const popup = process.argv.find(arg => arg === '--popup' || arg.startsWith('--popup=/'));
const directory = popup?.startsWith('--popup=') ? popup.slice('--popup='.length) : undefined;

const views = new FooterViews({
  routes, terminalSize, report,
  popup: popup ? owner => new Popup(directory, owner, report) : undefined,
});
const render = views.render.bind(views);

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
process.stdout.on('error', error => {
  if ((error as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0);
  throw error;
});
if (popup) {
  process.on('exit', () => views.close());
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
}

// readline can deliver an entire buffered chunk after pause(). Consume the
// next message only after stdout drains, even during a burst of requests.
try {
  for await (const line of input) {
    const response = await respond(line, !!socket, render);
    if (response && !process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...response }) + '\n')) {
      await once(process.stdout, 'drain');
    }
  }
} finally { views.close(); }
