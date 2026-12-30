import { once } from 'node:events';
import { closeSync, constants, openSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { WriteStream } from 'node:tty';
import { Popup } from './details.js';
import { respond } from './mcp.js';
import { paneRoutes } from './panes.js';
import { FooterViews } from './views.js';
import { WinConsoleSizeMonitor } from './win-console-size.js';

// MCP stdio is piped. On POSIX in embedded mode the controlling tty is the
// actual Codex pane. On Windows, Codex isolates MCP children in a hidden
// 120x30 console, so WinConsoleSizeMonitor reads the parent Codex console.
function terminal() {
  if (process.platform === 'win32') return undefined;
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
    const code = (error as NodeJS.ErrnoException).code ?? '';
    if (!['ENXIO', 'ENOENT', 'ENODEV', 'ENOTTY', 'EACCES', 'EINVAL'].includes(code)) report('tty');
  }
}

function envDimension(name: string) {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 && value <= 512 ? value : undefined;
}

const reported = new Set<string>();
const socket = process.argv[2] === '--tmux' ? process.argv[3] : undefined;
const routes = socket ? paneRoutes(socket) : undefined;
const tty = socket ? undefined : terminal();
const winConsole = !socket && process.platform === 'win32' ? new WinConsoleSizeMonitor() : undefined;
async function terminalSize() {
  if (winConsole) {
    const live = await winConsole.read();
    if (live) return live;
    return { width: envDimension('COLUMNS') ?? 120, height: envDimension('LINES') };
  }
  // Node caches the size and refreshes only stdout/stderr on SIGWINCH.
  // MCP children are a different process group and don't get that signal.
  tty?._refreshSize?.();
  if (tty?.columns) return { width: tty.columns, height: tty.rows || undefined };
  return undefined;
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
function shutdown() {
  views.close();
  winConsole?.close();
}

if (popup || winConsole) {
  process.on('exit', shutdown);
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
} finally { shutdown(); }
