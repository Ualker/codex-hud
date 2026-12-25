import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { pidOfProcessUuid, processTableStarts, readProcStartTimes, readProcessTable } from '../collectors/process-probes.js';
import { recentDiagnostic } from './diagnostics-contract.js';

const exec = promisify(execFile);
type Data = Record<string, unknown>;
type Issue = { code: string; message: string; tmuxSession?: string; pane?: string };
type Pane = { pid: number; dead: boolean };
type Observation = { tmuxSession: string; pane: string; diagnosticsStatus: string; buildStatus: string };
export interface Registration {
  session: string;
  checkout: string;
  namespace: string;
  hud: string;
  main: string;
  bound: string;
  runtime: Data | null;
  panes: Map<string, Pane>;
}

function object(value: unknown): Data {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
}

export function decodeOption(value: string): Data | null {
  if (!value) return null;
  try {
    const data = JSON.parse(Buffer.from(value, 'base64').toString());
    return data && typeof data === 'object' ? data : null;
  } catch { return null; }
}

function canonical(file: unknown): string | undefined {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return;
  try { return fs.realpathSync(file); } catch { return file; }
}

function codexAvailable(root: string): boolean {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const file = path.resolve(dir, 'codex');
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return canonical(file) !== canonical(path.join(root, 'bin/codex-hud'));
    } catch { /* Search the next PATH entry. */ }
  }
  return false;
}

// Only the tmux server being checked defines the set of panes. Other sockets
// may be running the same checkout, with exactly the same pane IDs.
function rendererInventory(table: string, sessions: Registration[]) {
  const parents = new Map<number, number>();
  const renderers = new Map<number, string>();
  const panes = new Map<number, string>();
  for (const session of sessions) {
    for (const [id, pane] of session.panes) if (!pane.dead && pane.pid) panes.set(pane.pid, id);
  }
  for (const row of table.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(row);
    if (!match) continue;
    const pid = Number(match[1]);
    parents.set(pid, Number(match[2]));
    // Match the actual renderer argv. A prompt or shell mentioning index.js
    // is not evidence. Never copy command lines into diagnostic output.
    const argv = match[3].startsWith(process.execPath + ' ') ? 'node' + match[3].slice(process.execPath.length) : match[3];
    // Support Node executables installed under paths with spaces (e.g. macOS Application Support/fnm).
    const entry = /^(?:\/.+\/)?node(?:js)?\s+(\/.+)\/dist\/index\.js$/.exec(argv);
    if (entry) renderers.set(pid, entry[1]);
  }
  function paneFor(pid: number) {
    const seen = new Set<number>();
    while (pid && !seen.has(pid)) {
      if (panes.has(pid)) return panes.get(pid);
      seen.add(pid);
      pid = parents.get(pid) ?? 0;
    }
  }
  const byPane = new Map<string, Set<string>>();
  for (const [pid, raw] of renderers) {
    const pane = paneFor(pid);
    // Do not probe arbitrary paths from unrelated command lines. A path
    // mangled by a restricted process listing is not a checkout mismatch.
    if (!pane || !fs.existsSync(path.join(raw, 'dist', 'index.js'))) {
      renderers.delete(pid);
      continue;
    }
    const checkout = canonical(raw)!;
    renderers.set(pid, checkout);
    const roots = byPane.get(pane) ?? new Set<string>();
    roots.add(checkout);
    byPane.set(pane, roots);
  }
  return { parents, renderers, paneFor, byPane };
}

function checkBinding(
  session: Registration, runtime: Data, bound: Data | null,
  inventory: ReturnType<typeof rendererInventory> & { starts?: ReadonlyMap<string, number> },
  issue: (code: string, message: string) => void,
) {
  const { main } = session;
  const pid = Number(runtime.pid);
  const binding = object(runtime.binding);
  if (runtime.mainPane !== main || binding.paneId !== main) issue('binding-pane', 'Binding and registration disagree on the main pane.');
  if (binding.error) issue('binding-error', 'The latest session lookup failed.');
  if (binding.publicationPending) issue('binding-publication', 'The HUD is retrying publication of its binding.');
  if (typeof binding.lastCheckAt !== 'number' || !(binding.lastCheckAt > 0)) {
    issue('binding-pending', 'The first session lookup has not completed.');
  } else if (!recentDiagnostic(binding.lastCheckAt)) {
    // A renderer may keep publishing while a binding probe is stuck.
    issue('binding-stale', 'No recent session lookup has completed.');
  } else if (binding.sessionId && !binding.error && (binding.waitingReason || binding.reliability === 'pending')) {
    issue('binding-pending', 'The last known thread is still being verified.');
  }
  // A previously published prompt cannot disprove a new ownership failure.
  const ready = !binding.waitingReason &&
    (binding.awaitingSessionId === true || binding.source === 'session-ready');
  const thread = typeof binding.sessionId === 'string' && binding.sessionId.trim();
  if (!thread && !(binding.sessionId === null && ready)) issue('unbound', 'No verified thread or ready prompt.');
  if (!bound || bound.ownerPid !== runtime.pid || bound.tmuxSession !== session.session ||
      bound.namespace !== session.namespace || bound.sessionId !== binding.sessionId ||
      (!binding.sessionId && bound.freshPrompt !== true)) {
    issue('binding-owner', 'The published binding does not match this renderer and thread.');
  }
  const started = inventory.starts?.get(String(pid));
  if (started !== undefined && bound?.ownerStartedAt !== undefined && bound.ownerStartedAt !== started) {
    issue('binding-generation', 'The binding was published by another process generation.');
  }
  if (bound?.codexExited === true) issue('codex-exited', 'The bound Codex process exited.');
  for (const key of ['renderer', 'rollout', 'session']) {
    if (object(object(runtime.collectors)[key]).status === 'error') issue('collector-error', 'Current collector failure in ' + key + '.');
  }
  const access = object(object(runtime.sqlite).access);
  if (typeof access.consecutiveFailures === 'number' && access.consecutiveFailures >= 2) {
    issue('sqlite-unavailable', 'Repeated SQLite access failures are still active.');
  }
  // Several independent clients can legitimately resume the same thread.
  // Only process and connection identities are exclusive.
  const identities = ['renderer/' + pid];
  if (typeof binding.tuiPid === 'number' && binding.tuiPid > 0) {
    identities.push('client/' + binding.tuiPid);
    const actual = inventory.paneFor(binding.tuiPid);
    if (inventory.parents.size && (!inventory.parents.has(binding.tuiPid) || !actual)) {
      issue('client-unverified', 'Unable to trace the reported Codex client to its main pane.');
    } else if (actual && actual !== main) issue('client-owner', 'The Codex client belongs to another pane.');
    const birth = inventory.starts?.get(String(binding.tuiPid));
    if (birth !== undefined && typeof binding.tuiStartedAt === 'number' && binding.tuiStartedAt !== birth) {
      issue('client-generation', 'The registered Codex client PID has been reused.');
    }
  }
  if (binding.daemonProcessUuid && binding.daemonConnectionId != null) {
    identities.push('connection/' + binding.daemonProcessUuid + '/' + binding.daemonConnectionId);
    const daemon = pidOfProcessUuid(binding.daemonProcessUuid);
    if (!daemon || (inventory.parents.size && !inventory.parents.has(Number(daemon)))) {
      issue('daemon-unverified', 'Unable to confirm the reported Codex server process.');
    } else {
      const birth = inventory.starts?.get(daemon);
      if (birth !== undefined && typeof binding.daemonStartedAt === 'number' && binding.daemonStartedAt !== birth) {
        issue('daemon-generation', 'The registered Codex server PID has been reused.');
      }
    }
  }
  return identities;
}

export async function checkDeployment(
  root: string, namespace: string, buildPending: boolean,
  sessions: Registration[], observations: Observation[], errors: string[],
) {
  const issues: Issue[] = errors.map(message => ({ code: 'environment', message }));
  if (buildPending) issues.push({ code: 'build-pending', message: 'Compiled files do not match this checkout. Run npm run build.' });
  if (!codexAvailable(root)) issues.push({ code: 'codex-unavailable', message: 'A working Codex CLI is required on PATH.' });
  try {
    await exec(process.execPath, [path.join(root, 'scripts/runtime-dependencies.mjs'), root, 'verify'], { timeout: 6000 });
  } catch {
    issues.push({ code: 'dependencies', message: 'Could not verify the lockfile or load the HUD dependencies.' });
  }

  const table = sessions.length ? await readProcessTable() : null;
  const pids = new Set<string>();
  for (const { runtime } of sessions) {
    const binding = object(runtime?.binding);
    const daemon = pidOfProcessUuid(binding.daemonProcessUuid);
    if (daemon) pids.add(daemon);
    if (typeof binding.tuiPid === 'number') pids.add(String(binding.tuiPid));
    if (typeof runtime?.pid === 'number') pids.add(String(runtime.pid));
  }
  const starts = (await processTableStarts())?.births ?? readProcStartTimes(pids) ?? undefined;
  const inventory = { ...rendererInventory(table ?? '', sessions), starts };
  const processScan = inventory.parents.size > 0;
  const liveBySession = new Map(observations.map(item => [item.tmuxSession, item]));
  let checked = 0;
  const claimed = new Map<string, string>();
  const skipped = new Set<string>();
  const verified = new Set<number>();

  for (const session of sessions) {
    const { hud, main, runtime, panes } = session;
    const registered = panes.get(hud);
    const bound = decodeOption(session.bound);
    const roots = [canonical(session.checkout), canonical(object(runtime?.build).root),
      ...(inventory.byPane.get(hud) ?? [])].filter(Boolean);
    const scopes = [session.namespace, runtime?.namespace, bound?.namespace].filter(Boolean);
    const foreign = (roots.length && !roots.includes(root)) || (scopes.length && !scopes.includes(namespace));
    if (foreign) {
      for (const id of panes.keys()) skipped.add(id);
      continue;
    }
    if (!hud && !main && !session.checkout && !session.namespace && !runtime && !session.bound) continue;
    const issue = (code: string, message: string) =>
      issues.push({ code, message, tmuxSession: session.session, ...(hud ? { pane: hud } : {}) });
    checked++;

    if (canonical(session.checkout) !== root || roots.some(candidate => candidate !== root)) {
      issue('checkout-mismatch', 'Checkout registration is missing or inconsistent.');
    }
    if (session.namespace !== namespace || scopes.some(scope => scope !== namespace)) {
      issue('namespace-mismatch', 'Codex data ownership is missing or inconsistent.');
    }
    if (!registered) {
      issue('hud-missing', 'Registered HUD pane is missing from this session.');
      continue;
    }
    if (!main || main === hud || !panes.has(main) || panes.get(main)?.dead) {
      issue('main-pane', 'The registered main pane is missing, dead or identical to its HUD.');
    }
    const live = liveBySession.get(session.session);
    if (!live || live.pane !== hud || live.diagnosticsStatus !== 'fresh' || !runtime) {
      issue(live?.diagnosticsStatus ?? 'unverified-scope', 'Cannot verify a fresh diagnostic snapshot for this HUD.');
      skipped.add(hud);
      continue;
    }
    if (live.buildStatus !== 'current') issue('build-' + live.buildStatus, 'Running build is ' + live.buildStatus + '.');
    const pid = Number(runtime.pid);
    if (processScan && !inventory.renderers.has(pid)) {
      issue('renderer-unverified', 'Unable to confirm the Node renderer command and pane for this PID.');
    } else if (processScan && inventory.paneFor(pid) !== hud) {
      issue('renderer-owner', 'The diagnostic process belongs to another pane.');
    }
    verified.add(pid);
    const identities = checkBinding(session, runtime, bound, inventory, issue);
    for (const identity of identities) {
      const other = claimed.get(identity);
      if (other && other !== hud) issue('identity-conflict', 'A process or connection is already claimed by ' + other + '.');
      claimed.set(identity, hud);
    }
  }
  for (const [pid, checkout] of inventory.renderers) {
    if (checkout !== root || verified.has(pid)) continue;
    const pane = inventory.paneFor(pid);
    if (!pane || skipped.has(pane)) continue;
    const session = sessions.find(item => item.panes.has(pane));
    issues.push({ code: 'renderer-unregistered', message: 'A renderer has no matching HUD registration.',
      tmuxSession: session?.session, pane });
  }
  if (checked && !processScan) issues.push({ code: 'process-scan-unavailable', message: 'Cannot verify renderer ownership. Check access to ps.' });
  if (!checked && !errors.length) issues.push({ code: 'no-huds', message: 'No HUDs to verify for this checkout and Codex data on this tmux server.' });
  return { ok: !issues.length, checked, processScan, issues };
}
