import { execFile } from 'node:child_process';
import { closeSync, constants, openSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { WriteStream } from 'node:tty';
import { isRecord } from '../protocol/tool-call.js';
import { terminalStyle } from '../render/colors.js';
import { AsyncSnapshotCache } from '../utils/async-snapshot-cache.js';
import { ActivityTracker, type Activity } from './activity.js';
import { Popup } from './details.js';
import { paneRoutes } from './panes.js';
import { renderStatusline, toUiTree } from './render.js';
import { OutputRate, type Reading, type Snapshot } from './snapshot.js';

const uri = 'ui://codex-hud/footer';
const version: string = createRequire(import.meta.url)('../../package.json').version;
const resource = { name: 'Codex HUD', mimeType: 'application/json', uri };
const tool = {
  name: 'statusline', title: resource.name,
  description: 'Display the active Codex thread in the terminal footer.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  _meta: { 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: uri }] } },
};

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
function footerWidth(): number {
  // Node caches the size and refreshes only stdout/stderr on SIGWINCH.
  // MCP children are a different process group and don't get that signal.
  tty?._refreshSize?.();
  return tty?.columns ? Math.max(1, tty.columns - 4) : 56;
}
function report(source: string) {
  if (reported.has(source)) return;
  reported.add(source);
  process.stderr.write('Codex HUD: ' + source + ' unavailable. Omitting optional data.\n');
}

// Only need HEAD, never enumerate untracked files or run worktree filters.
function branch(cwd: string): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    execFile('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'],
      { cwd, timeout: 1200, maxBuffer: 8192, env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' } },
      (error, stdout, stderr) => {
        if (!error) resolve(stdout.trim());
        else if (error.code === 1) resolve('detached');
        else if (stderr.includes('not a git repository')) resolve(undefined);
        else reject(error);
      });
  });
}

const details = process.argv.includes('--popup');
let popup: Popup | undefined;
let popupOwner: number | undefined;

class Thread {
  private wasIdle = false;
  private readonly rate = new OutputRate();
  private readonly activity: AsyncSnapshotCache<Activity>;
  private readonly git: AsyncSnapshotCache<string | undefined>;

  constructor(readonly id: string, readonly cwd: string) {
    const tracker = new ActivityTracker();
    this.activity = new AsyncSnapshotCache<Activity>({}, () => tracker.read(id), { ttlMs: 200, staleAfterMs: 6000, errorRetryMs: 3000 });
    this.git = new AsyncSnapshotCache<string | undefined>(undefined, () => branch(cwd), { ttlMs: 3500 });
  }

  render(snapshot: Snapshot) {
    // Respond from the current snapshot immediately. Slow reads never hold
    // the MCP request open or populate another thread's cache.
    const now = Date.now();
    const idle = snapshot.thread.agent.state === 'ready';
    const health = this.activity.getHealth();
    const transition = idle !== this.wasIdle;
    this.wasIdle = idle;
    if (transition || !idle || !health.lastSuccessAt || now - health.lastSuccessAt.getTime() > 4000 || this.activity.get().agents?.length) {
      void this.activity.refresh(transition).catch(() => report('thread history'));
    }
    void this.git.refresh().catch(() => report('Git branch'));
    const current = health.status === 'fresh' ? this.activity.get() : {};
    const data: Reading = {
      ...current, now, tps: this.rate.update(snapshot.thread, now),
      branch: this.git.getHealth().status === 'fresh' ? this.git.get() : undefined,
    };
    void routes?.refresh().catch(() => { /* Expire stale routing on a stalled tmux server. */ });
    const route = routes?.getHealth().status === 'fresh'
      ? routes.get().find(p => p.thread === this.id) : undefined;
    if (details) {
      const owner = routes ? route?.tui : process.ppid;
      try {
        if (owner !== popupOwner) {
          popup?.close();
          popupOwner = owner;
          popup = owner ? new Popup(undefined, owner) : undefined;
        }
        const visible = route?.hideTitles ? { ...snapshot, thread: { ...snapshot.thread, name: undefined } } : snapshot;
        data.details = popup?.publish(visible, data, route?.style?.chinese);
      }
      catch { report('details popup'); }
    }
    const columns = routes ? (route ? Math.max(1, route.width - 4) : 32) : footerWidth();
    return toUiTree(renderStatusline(snapshot, data, columns, route?.style ?? terminalStyle));
  }
}

let active: Thread | undefined;
function isSnapshot(value: unknown): value is Snapshot {
  if (!isRecord(value) || !isRecord(value.thread)) return false;
  const { id, agent, model, workspace, usage } = value.thread;
  return typeof id === 'string' && !!id && isRecord(agent) && typeof agent.state === 'string' &&
    ['starting', 'thinking', 'working', 'waiting', 'ready'].includes(agent.state) &&
    isRecord(model) && typeof model.display_name === 'string' && isRecord(workspace) &&
    typeof workspace.cwd === 'string' && isAbsolute(workspace.cwd) && !workspace.cwd.includes('\0') &&
    isRecord(usage) && isRecord(usage.context) &&
    (value.account == null || (isRecord(value.account) && (value.account.rate_limits == null ||
      (Array.isArray(value.account.rate_limits) && value.account.rate_limits.every(isRecord)))));
}

const invalid = { error: { code: -32602, message: 'Invalid statusline parameters' } };
function dispatch(method: string, params: Record<string, unknown>) {
  switch (method) {
    case 'initialize':
      return { result: { protocolVersion: params.protocolVersion, capabilities: { resources: {}, tools: {} },
        serverInfo: { name: 'codex-hud', version } } };
    case 'ping': return { result: {} };
    case 'tools/list': return { result: { tools: [tool] } };
    case 'tools/call':
      return params.name === tool.name
        ? { result: { content: [{ type: 'text', text: 'Select Codex HUD in /statusline.' }] } } : invalid;
    case 'resources/list': return { result: { resources: [resource] } };
    case 'resources/templates/list': return { result: { resourceTemplates: [] } };
    case 'resources/read': {
      // Probe the exact loaded thread without publishing a synthetic snapshot.
      if (params.uri === 'ui://codex-hud/ready' && socket) {
        return { result: { contents: [{ uri: params.uri, text: 'ready' }] } };
      }
      if (params.uri !== uri || !isRecord(params._meta)) return invalid;
      const state = params._meta['com.openai/codex-statusline-state'];
      if (!isSnapshot(state)) return invalid;
      const { id, workspace } = state.thread;
      if (!active || active.id !== id || active.cwd !== workspace.cwd) active = new Thread(id, workspace.cwd);
      const content = JSON.stringify(active.render(state));
      return { result: { contents: [{ uri, mimeType: resource.mimeType, text: content }] } };
    }
    default: return { error: { code: -32601, message: 'Method not found' } };
  }
}

function respond(line: string) {
  let request: unknown;
  try { request = JSON.parse(line); }
  catch { return { id: null, error: { code: -32700, message: 'Parse error' } }; }
  if (!isRecord(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return { id: null, error: { code: -32600, message: 'Invalid request' } };
  }
  const { id, method, params } = request;
  if (id == null) return; // Notification
  try { return { id, ...dispatch(method, isRecord(params) ? params : {}) }; }
  catch { return { id, error: { code: -32603, message: 'Cannot render statusline' } }; }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => {
  const response = respond(line);
  if (response && !process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...response }) + '\n')) {
    input.pause();
    process.stdout.once('drain', () => input.resume());
  }
});
process.stdout.on('error', error => {
  if ((error as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0);
  throw error;
});
if (details) {
  process.on('exit', () => popup?.close());
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
}
