import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { getProcessStartTimesMs } from '../collectors/process-start-times.js';
import { isHudBindingOwnerAlive } from '../collectors/open-huds.js';
import { settings, root, tmux } from '../observer/settings.js';
import { proof } from '../observer/handoff.js';
import { control } from '../panel/endpoint.js';
import { bindingIssues, observerMatches } from '../utils/diagnostics-contract.js';
import { listPanes } from '../statusline/panes.js';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { decodeOption } from '../utils/strict-doctor.js';

export function fields(target: string, ...keys: string[]) {
  return tmux('display-message', '-pt', target, keys.map(k => '#{' + k + '}').join('\t')).split('\t');
}

// The previous launcher stored "bash -c <cd ... && exec env ... bash renderer>".
// Decode only the plain/backslash-quoted words emitted by printf %q. Never
// execute a pane command or print its values. Reject unfamiliar quoting.
export function splitSettings(command: string, main: string, session: string, start: string, polling: boolean) {
  const raw = command.match(/^bash -c "(cd .*?)"$/)?.[1]?.replace(/\\([\\"$])/g, '$1') ?? command;
  const words: string[] = [];
  let word = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\\' && i + 1 < raw.length) word += raw[++i];
    else if (c === ' ') { if (word) words.push(word); word = ''; }
    else if (/["'$|\x00-\x1f\x7f\x60;]/.test(c)) throw new Error('Cannot safely decode split HUD settings');
    else word += c;
  }
  if (word) words.push(word);
  if (words[0] !== 'cd' || words.slice(2, 5).join(' ') !== '&& exec env' ||
      words.at(-2) !== 'bash' || words.at(-1) !== root + '/bin/codex-hud-renderer') {
    throw new Error('Unrecognized split HUD launcher');
  }
  const env: NodeJS.ProcessEnv = Object.create(null);
  for (let i = 5; i < words.length - 2; i++) {
    if (words[i] === '-u' && /^[A-Z_]+$/.test(words[i + 1])) { i++; continue; }
    const field = /^([A-Z_]+)=(.*)$/.exec(words[i]);
    if (!field || field[1] in env) throw new Error('Unexpected split HUD environment');
    env[field[1]] = field[2];
  }
  if (env.CODEX_HUD_MAIN_PANE !== main || env.CODEX_HUD_TMUX_SESSION !== session ||
      env.CODEX_HUD_SESSION_START !== start || !/^[1-9]\d*$/.test(start) ||
      getCodexDataNamespace({ ...env, HOME: process.env.HOME }, { strict: true }) !== getCodexDataNamespace()) {
    throw new Error('Split launcher belongs to another pane, generation or data directory');
  }
  // This flag was inherited from the server, absent from the old command.
  // The live watcher reports whether it actually subscribed or used polling.
  if (polling) env.CHOKIDAR_USEPOLLING = '1';
  return env;
}

function ps(pid: number, format: string) {
  return execFileSync('ps', ['-ww', '-p', String(pid), '-o', format],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 2000 }).trim();
}

export function foreground(p: { pid: string; tty: string; tui: number }) {
  const [parent, tty, stat, ...exe] = ps(p.tui, 'ppid=,tty=,stat=,comm=').split(/\s+/);
  if (parent !== p.pid || '/dev/' + tty !== p.tty || !stat?.includes('+') || !/(^|\/)codex$/.test(exe.join(' '))) {
    throw new Error('Cannot confirm the original foreground Codex process');
  }
}

export async function inspect(main: string, socket: string, build: string) {
  const p = (await listPanes(socket)).find(row => row.main === main);
  if (!p || p.problem || p.embedded) throw new Error(p?.problem ?? 'Expected a verified shared Codex session');
  const [session, sid, pid, tty, hud, layout, marker, zoom, count, active, mode, retired, start, node, cwd, hide,
    encoded, diag, window, server, ns, sync, disabled, job, channel, supervisor, mainPid, provider] = fields(main, 'session_name', 'session_id', 'pane_pid', 'pane_tty',
    '@codex_hud_pane', '@codex_hud_layout', '@codex_hud_native', 'window_zoomed_flag', 'window_panes',
    'pane_active', 'pane_in_mode', '@codex_hud_unmanaged', '@codex_hud_session_start', '@codex_hud_node',
    '@codex_hud_cwd', '@codex_hud_hide_titles', '@codex_hud_bound', '@codex_hud_diagnostics', 'window_id',
    'pid', '@codex_hud_namespace', 'synchronize-panes', 'pane_input_off', '@codex_hud_job', '@codex_hud_channel',
    '@codex_hud_supervisor', '@codex_hud_main_pid', '@codex_hud_provider');
  if (sync !== '0' || disabled !== '0') throw new Error('Disable synchronized input and enable the main pane first');
  const adopted = layout === 'native';
  if (!session.startsWith('codex-hud-') || retired || active !== '1' || mode !== '0' ||
      !/^\$\d+$/.test(sid) || !/^@\d+$/.test(window) || (adopted
        ? count !== '1' || hud || zoom !== '0' || mainPid !== pid || provider !== 'shared' || !/^[a-f0-9]{32}$/.test(job)
        : layout || count !== '2' || !/^%\d+$/.test(hud) || hud === main)) {
    throw new Error('Expected a focused, unmodified HUD outside copy mode');
  }
  if (zoom === '1' ? marker !== String(p.tui) : !!marker) throw new Error('Preserved a manual zoom or stale HUD marker');
  const d = decodeOption(diag), b = decodeOption(encoded), binding = d?.binding as Record<string, unknown>;
  if (!d || !b || !binding || !Number.isSafeInteger(d.pid) || !b.ownerStartedAt || d.pid !== b.ownerPid ||
      d.namespace !== ns || bindingIssues({ session, main, namespace: ns }, d, b).length ||
      b.sessionId !== p.thread || binding.sessionId !== p.thread || binding.tuiPid !== p.tui ||
      binding.source !== 'daemon-connection' || binding.reliability !== 'verified' || !binding.daemonConnectionId ||
      !binding.daemonProcessUuid || b.approvalNeeded || b.likelyInterrupted || !await isHudBindingOwnerAlive(b)) {
    throw new Error('HUD publisher changed or Codex is waiting for input');
  }
  const owner = Number(d.pid);
  const hp = String(d.parentPid);
  if (!node.startsWith('/') || realpathSync(node) !== process.execPath || !statSync(cwd).isDirectory() ||
      ps(owner, 'ppid=,command=').replace(/^(\d+)\s+/, '$1 ') !== hp + ' ' + node + ' ' + root + '/dist/index.js' + (adopted ? ' --observe' : '')) {
    throw new Error('Cannot verify the running HUD process');
  }
  const times = await getProcessStartTimesMs([String(p.tui)]);
  if (times.get(String(p.tui)) !== binding.tuiStartedAt) throw new Error('Codex client generation changed');
  foreground({ ...p, pid, tty });
  const target = { ...p, sid, session, pid, tty, hud, hp, owner, generation: b.ownerStartedAt, node, cwd, ns,
    encoded, zoom, marker, layout, identity: proof(binding, build), server, window };
  if (adopted) {
    if (d.panelOpen || !observerMatches(d, pid, [supervisor, server, job].join(':')) ||
        ps(Number(hp), 'ppid=') !== server || ps(Number(pid), 'ppid=') !== server) {
      throw new Error('Cannot verify the migrated observer or a panel is open');
    }
    await control(channel, 'check', main, owner);
    return { ...target, job, channel, saved: '' };
  }
  const [hsid, hwindow, parent, registered, dead, copying, command] = fields(hud, 'session_id', 'window_id',
    'pane_pid', '@codex_hud_supervisor', 'pane_dead', 'pane_in_mode', 'pane_start_command');
  if (hp !== parent || registered !== hp || hsid !== sid || hwindow !== window || dead !== '0' || copying !== '0') {
    throw new Error('Split publisher changed');
  }
  const resources = d.resources as { subscriptions?: { pollMs?: number } };
  if (!resources?.subscriptions) throw new Error('Missing live watcher settings');
  const launch = splitSettings(command, main, session, start, !!resources.subscriptions.pollMs);
  const saved = settings(launch);
  if ((launch.CODEX_HUD_HIDE_TITLES ?? '0') !== hide) throw new Error('Cannot verify title privacy');
  return { ...target, saved, job: '', channel: '' };
}

export type Target = Awaited<ReturnType<typeof inspect>>;

export async function recheck(p: Target, socket: string, build: string) {
  const now = await inspect(p.main, socket, build);
  for (const k of ['sid', 'session', 'window', 'server', 'pid', 'tty', 'hud', 'hp', 'owner', 'generation',
    'node', 'cwd', 'saved', 'ns', 'zoom', 'marker', 'identity', 'layout', 'job', 'channel'] as const) {
    if (p[k] !== now[k]) throw new Error('HUD changed during migration');
  }
  return now;
}

export function fixed(p: Target) {
  return { session_id: p.sid, window_id: p.window, pane_id: p.main, pane_pid: p.pid, pane_dead: 0, pane_active: 1,
    pane_in_mode: 0, pane_input_off: 0, 'synchronize-panes': 0, window_panes: p.layout ? 1 : 2, window_zoomed_flag: p.zoom, '@codex_hud_native': p.marker,
    '@codex_hud_main_pane': p.main, '@codex_hud_pane': p.hud, '@codex_hud_layout': p.layout, '@codex_hud_unmanaged': '',
    '@codex_hud_namespace': p.ns,
    ...(p.layout && { '@codex_hud_supervisor': p.hp, '@codex_hud_channel': p.channel, '@codex_hud_main_pid': p.pid }) };
}
