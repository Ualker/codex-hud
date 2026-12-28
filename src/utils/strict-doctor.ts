import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { pidOfProcessUuid, processTableStarts, readProcStartTimes, readProcessTable } from '../collectors/process-probes.js';
import { bindingIssues } from './diagnostics-contract.js';
import { footerIssue, type FooterHealth } from '../statusline/health.js';

const exec = promisify(execFile);
type Data = Record<string, unknown>;
type Issue = { code: string; message: string; tmuxSession?: string; pane?: string };
type Pane = { pid: number; dead: boolean; supervisor: number; job?: { server: number; token: string } };
type Observation = { tmuxSession: string; pane: string; diagnosticsStatus: string; buildStatus: string; settingsStatus?: string; footer?: FooterHealth };
export interface Registration {
  session: string;
  checkout: string;
  namespace: string;
  native: boolean;
  companion: string;
  main: string;
  publisher: string;
  bound: Data | null;
  runtime: Data | null;
  panes: Map<string, Pane>;
  provider?: string;
  channel?: string;
  height?: number;
  settingsId?: string;
  hidden?: boolean;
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
function publisherTree(table: string, sessions: Registration[]) {
  const parents = new Map<number, number>();
  const commands = new Map<number, RegExpExecArray>();
  const publishers = new Map<number, { checkout: string; observer: boolean }>();
  const panes = new Map<number, string>();
  const nativeMains = new Set<string>();
  const overrides = new Set<number>();
  for (const session of sessions) {
    if (session.native) nativeMains.add(session.main);
    for (const [id, pane] of session.panes) if (!pane.dead && pane.pid) panes.set(pane.pid, id);
  }
  for (const row of table.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(row);
    if (!match) continue;
    const pid = Number(match[1]);
    parents.set(pid, Number(match[2]));
    if (match[3].includes(' -c tui.status_line_provider={server="codex-hud",tool="statusline"}')) overrides.add(pid);
    // Match the actual publisher argv. A prompt or shell mentioning index.js
    // is not evidence. Never copy command lines into diagnostic output.
    const argv = match[3].startsWith(process.execPath + ' ') ? 'node' + match[3].slice(process.execPath.length) : match[3];
    // Support Node executables installed under paths with spaces (e.g. macOS Application Support/fnm).
    const entry = /^((?:\/.+\/)?node(?:js)?)\s+(\/.+)\/dist\/index\.js( --observe)?$/.exec(argv);
    if (entry) commands.set(pid, entry);
  }
  // An adopted supervisor is a direct child of this pane's tmux server.
  // A common ancestor alone is never enough to assign a job to a pane.
  for (const session of sessions) {
    const pane = session.panes.get(session.main);
    if (!session.native || !pane?.job || pane.dead || panes.has(pane.supervisor)) continue;
    const job = object(session.runtime?.job);
    if (job.token === pane.job.token && job.server === pane.job.server && pane.job.server > 1 &&
        parents.get(pane.pid) === pane.job.server && parents.get(pane.supervisor) === pane.job.server &&
        session.runtime?.parentPid === pane.supervisor && session.runtime.mainPid === pane.pid) {
      panes.set(pane.supervisor, session.main);
    }
  }
  function paneFor(pid: number, exclude?: number) {
    const seen = new Set<number>();
    while (pid && pid !== exclude && !seen.has(pid)) {
      if (panes.has(pid)) return panes.get(pid);
      seen.add(pid);
      pid = parents.get(pid) ?? 0;
    }
  }
  const byPane = new Map<string, Set<string>>();
  for (const [pid, [, executable, raw, flag]] of commands) {
    const pane = paneFor(pid);
    // Do not probe arbitrary paths from unrelated command lines. A path
    // mangled by a restricted process listing is not a checkout mismatch.
    if (!pane || (/\s/.test(executable) && !fs.existsSync(executable)) ||
        !fs.existsSync(path.join(raw, 'dist', 'index.js'))) continue;
    // Ordinary projects launched by Codex can also run node dist/index.js.
    if (!flag && nativeMains.has(pane) && !fs.existsSync(path.join(raw, 'bin', 'codex-hud'))) continue;
    const checkout = canonical(raw)!;
    publishers.set(pid, { checkout, observer: !!flag });
    const roots = byPane.get(pane) ?? new Set<string>();
    roots.add(checkout);
    byPane.set(pane, roots);
  }
  return { parents, publishers, paneFor, byPane, overrides };
}

// A single process walk per report covers both the normal observer health
// check and the stricter deployment checks. Never return process arguments.
export async function inspectProcesses(sessions: Registration[], strict: boolean) {
  if (!sessions.length || (!strict && !sessions.some(s => s.native))) {
    return { ...publisherTree('', sessions), starts: undefined };
  }
  const table = await readProcessTable();
  const pids = new Set<string>();
  for (const { runtime } of sessions) {
    if (typeof runtime?.pid === 'number') pids.add(String(runtime.pid));
    if (!strict) continue;
    const binding = object(runtime?.binding);
    const daemon = pidOfProcessUuid(binding.daemonProcessUuid);
    if (daemon) pids.add(daemon);
    if (typeof binding.tuiPid === 'number') pids.add(String(binding.tuiPid));
  }
  const starts = (await processTableStarts())?.births ?? readProcStartTimes(pids) ?? undefined;
  return { ...publisherTree(table ?? '', sessions), starts };
}

type Inventory = Awaited<ReturnType<typeof inspectProcesses>>;

// The observer shares the Codex pane, never its input stream. Verify the
// whole supervisor -> observer chain and main pane, including process birth,
// before attributing memory or CPU to a live native HUD.
export function publisherIssue(session: Registration, pane: Pane, inventory: Inventory) {
  const { runtime, main, bound } = session;
  if (!session.native) {
    if (runtime?.role === 'observer' || (runtime?.parentPid !== undefined &&
        runtime.pid !== pane.pid && runtime.parentPid !== pane.pid)) return 'pane-changed';
    return;
  }
  if (session.companion || runtime?.role !== 'observer' || runtime.schemaVersion !== 1 ||
      runtime.namespace !== session.namespace || !pane.pid ||
      runtime.mainPane !== main || runtime.mainPid !== pane.pid || runtime.parentPid !== pane.supervisor ||
      !Number.isSafeInteger(pane.supervisor) || pane.supervisor <= 0) return 'pane-changed';
  const pid = Number(runtime.pid);
  const publisher = inventory.publishers.get(pid);
  if (!publisher?.observer || publisher.checkout !== canonical(session.checkout)) {
    return 'renderer-unverified';
  }
  if (!!runtime.job !== !!pane.job || inventory.parents.get(pid) !== pane.supervisor ||
      inventory.parents.get(pane.supervisor) !== (pane.job?.server ?? pane.pid) ||
      inventory.paneFor(pid) !== main) return 'renderer-owner';
  const binding = object(runtime.binding);
  if (binding.sessionId && !bound) return 'binding-owner';
  if (bound) {
    if (bound.ownerPid !== pid || bound.tmuxSession !== session.session || bound.namespace !== session.namespace ||
        bound.sessionId !== binding.sessionId) return 'binding-owner';
    const birth = inventory.starts?.get(String(pid));
    if (!birth || bound.ownerStartedAt !== birth) return 'binding-generation';
  }
}

function checkBinding(
  session: Registration, runtime: Data, inventory: Inventory,
  issue: (code: string, message: string) => void,
) {
  const { main, bound } = session;
  const pid = Number(runtime.pid);
  const binding = object(runtime.binding);
  for (const problem of bindingIssues(session, runtime, bound)) issue(problem.code, problem.message);
  const started = inventory.starts?.get(String(pid));
  if (!session.native && started !== undefined && bound?.ownerStartedAt !== undefined && bound.ownerStartedAt !== started) {
    issue('binding-generation', 'The binding was published by another process generation.');
  }
  for (const key of ['renderer', 'observer', 'rollout', 'session']) {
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
    // A helper under the observer must never be accepted as the Codex client.
    const actual = inventory.paneFor(binding.tuiPid, session.native ? Number(runtime.parentPid) : undefined);
    if (inventory.parents.size && (!inventory.parents.has(binding.tuiPid) || !actual)) {
      issue('client-unverified', 'Unable to trace the reported Codex client to its main pane.');
    } else if (actual && actual !== main) issue('client-owner', 'The Codex client belongs to another pane.');
    const birth = inventory.starts?.get(String(binding.tuiPid));
    if ((session.native || (birth !== undefined && typeof binding.tuiStartedAt === 'number')) &&
        (!birth || binding.tuiStartedAt !== birth)) {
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
  sessions: Registration[], observations: Observation[], inventory: Inventory, errors: string[],
) {
  const issues: Issue[] = errors.map(message => ({ code: 'environment', message }));
  if (buildPending) issues.push({ code: 'build-pending', message: 'Compiled files do not match this checkout. Run npm run build.' });
  if (!codexAvailable(root)) issues.push({ code: 'codex-unavailable', message: 'A working Codex CLI is required on PATH.' });
  try {
    await exec(process.execPath, [path.join(root, 'scripts/runtime-dependencies.mjs'), root, 'verify'], { timeout: 6000 });
  } catch {
    issues.push({ code: 'dependencies', message: 'Could not verify the lockfile or load the HUD dependencies.' });
  }

  const processScan = inventory.parents.size > 0;
  const liveBySession = new Map(observations.map(item => [item.tmuxSession, item]));
  let checked = 0;
  const claimed = new Map<string, string>();
  const skipped = new Set<string>();
  const verified = new Set<number>();

  for (const session of sessions) {
    const { publisher: hud, main, runtime, panes, bound } = session;
    const registered = panes.get(hud);
    const roots = [canonical(session.checkout), canonical(object(runtime?.build).root),
      ...(inventory.byPane.get(hud) ?? [])].filter(Boolean);
    const scopes = [session.namespace, runtime?.namespace, bound?.namespace].filter(Boolean);
    const foreign = (roots.length && !roots.includes(root)) || (scopes.length && !scopes.includes(namespace));
    if (foreign) {
      for (const id of panes.keys()) skipped.add(id);
      continue;
    }
    if (!session.native && !hud && !main && !session.checkout && !session.namespace && !runtime && !session.bound) continue;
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
      issue('hud-missing', 'Registered HUD publisher pane is missing from this session.');
      continue;
    }
    if (!main || (!session.native && main === hud) || !panes.has(main) || panes.get(main)?.dead) {
      issue('main-pane', 'The registered main pane is missing, dead or identical to its companion.');
    }
    const live = liveBySession.get(session.session);
    if (!live || live.pane !== hud || live.diagnosticsStatus !== 'fresh' || !runtime) {
      issue(live?.diagnosticsStatus ?? 'unverified-scope', 'Cannot verify a fresh diagnostic snapshot for this HUD.');
      skipped.add(hud);
      continue;
    }
    if (live.buildStatus !== 'current') issue('build-' + live.buildStatus, 'Running build is ' + live.buildStatus + '.');
    if (live.footer) {
      const failure = footerIssue(live.footer, main);
      if (failure) issue(failure.code, failure.message);
    }
    if (live.settingsStatus === 'drift') {
      issue('settings-drift', 'Saved HUD settings differ from the running observer. Review --reload --dry-run.');
    }
    const pid = Number(runtime.pid);
    if (processScan && inventory.publishers.get(pid)?.observer !== session.native) {
      issue('renderer-unverified', 'Unable to confirm the HUD publisher command and pane for this PID.');
    } else if (processScan && inventory.paneFor(pid) !== hud) {
      issue('renderer-owner', 'The diagnostic process belongs to another pane.');
    }
    verified.add(pid);
    const identities = checkBinding(session, runtime, inventory, issue);
    for (const identity of identities) {
      const other = claimed.get(identity);
      if (other && other !== hud) issue('identity-conflict', 'A process or connection is already claimed by ' + other + '.');
      claimed.set(identity, hud);
    }
  }
  for (const [pid, { checkout }] of inventory.publishers) {
    if (checkout !== root || verified.has(pid)) continue;
    const pane = inventory.paneFor(pid);
    if (!pane || skipped.has(pane)) continue;
    const session = sessions.find(item => item.panes.has(pane));
    issues.push({ code: 'renderer-unregistered', message: 'A HUD publisher has no matching registration.',
      tmuxSession: session?.session, pane });
  }
  if (checked && !processScan) issues.push({ code: 'process-scan-unavailable', message: 'Cannot verify HUD ownership. Check access to ps.' });
  if (!checked && !errors.length) issues.push({ code: 'no-huds', message: 'No HUDs to verify for this checkout and Codex data on this tmux server.' });
  return { ok: !issues.length, checked, processScan, issues };
}
