import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildState, currentBuildId } from '../../scripts/build-identity.mjs';

const inspectOnly = process.argv[2] === '--inspect';
const control = process.argv[2] === '--signal';
const toolsOff = process.argv[2] === '--tools-off';
const [session, hud, main, mainPid, oldPanePid, oldNode, oldBinding, timestamp, root, expectedNamespace] =
  process.argv.slice(inspectOnly || control || toolsOff ? 3 : 2);
const started = Number(timestamp);
const format = [
  '#{pane_id}', '#{pane_pid}', '#{pane_dead}', '#{@codex_hud_main_pane}', '#{@codex_hud_pane}',
  '#{@codex_hud_namespace}', '#{@codex_hud_bound}', '#{@codex_hud_diagnostics}', '#{pane_height}',
  ...(toolsOff ? ['#{@codex_hud_ui}'] : []),
].join('|');

function decode(value) {
  if (!value) return null;
  try {
    return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
  } catch {
    throw new Error('Invalid HUD session metadata.');
  }
}

// Each activity, label or approval update republishes the binding. A
// refreshed payload is safe only while both the owner and the thread (or
// the same pending prompt) are unchanged. Never accept a lost publication.
function sameBindingIdentity(previous, current) {
  if (previous === current) return true;
  if (!previous || !current) return false;
  const before = decode(previous), after = decode(current);
  if (!before || !after || !(typeof before.sessionId === 'string' && before.sessionId ||
      before.sessionId === null && before.freshPrompt === true)) return false;
  return ['namespace', 'tmuxSession', 'sessionId', 'ownerPid', 'ownerStartedAt',
    'freshPrompt', 'previousSessionId', 'codexExited'].every(key => before[key] === after[key]);
}

function exactSessionTarget(name) {
  if (/^\$\d+$/.test(name) || (name.startsWith('=') && name.endsWith(':'))) return name;
  return name.startsWith('=') ? `${name}:` : `=${name}:`;
}

function registeredHud() {
  const rows = execFileSync('tmux', ['list-panes', '-s', '-t', exactSessionTarget(session), '-F', format], {
    encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
  }).trimEnd().split('\n').map(row => row.split('|'));
  if (!rows.some(([pane, pid, dead]) => pane === main && pid === mainPid && dead === '0')) {
    throw new Error('Main pane changed during reload.');
  }
  const row = rows.find(([pane]) => pane === hud);
  if (!row || row[3] !== main || row[4] !== hud || (expectedNamespace && row[5] !== expectedNamespace)) {
    throw new Error('HUD pane registration changed.');
  }
  return row;
}

// The launch command is only a seed. A later 't' is persisted immediately,
// while the renderer periodically republishes its live preferences. Require
// both snapshots so a stale 'off' cannot authorize showing a public frame.
async function checkToolsOff() {
  const { recentDiagnostic } = await import('../../dist/utils/diagnostics-contract.js');
  const [, pid, dead, , , namespace, , diagnostics, , ui] = registeredHud();
  const runtime = decode(diagnostics);
  if (dead !== '0' || pid !== oldPanePid || String(runtime?.pid) !== oldNode ||
      String(runtime?.parentPid) !== pid || runtime.mainPane !== main || runtime.namespace !== namespace ||
      !recentDiagnostic(Date.parse(runtime.updatedAt)) || runtime.preferences?.tools !== 'off' ||
      decode(ui)?.preferences?.tools !== 'off') {
    throw new Error('Cannot verify that tool details are hidden.');
  }
}

// Never authorize a restart across checkouts, even for identical code.
function buildStatus(runtime, id = currentBuildId(root)) {
  const { build } = runtime;
  if (!build?.root) return 'unknown';
  if (!path.isAbsolute(build.root) || fs.realpathSync(build.root) !== fs.realpathSync(root)) {
    throw new Error('The running HUD belongs to a different checkout.');
  }
  return buildState(runtime, root, id);
}

// One disk read for the entire server inventory. The wrapper independently
// matches each candidate PID to the pane's live renderer process.
function listOutdated(checkout) {
  const id = currentBuildId(checkout);
  if (!id) return;
  for (const line of fs.readFileSync(0, 'utf8').split('\n')) {
    const [pane, state, , data] = line.split('|', 4);
    if (state !== 'live' || !data) continue;
    let runtime;
    try { runtime = decode(data); } catch { continue; }
    if (Number.isSafeInteger(runtime?.pid) && buildState(runtime, checkout, id) === 'outdated') {
      console.log(pane, runtime.pid);
    }
  }
}

async function signalRenderer(signal, checkout) {
  if (!['USR1', 'USR2'].includes(signal)) throw new Error('Invalid HUD control signal.');
  const [, pid, dead, , , namespace, encoded, diagnostics] = registeredHud();
  const runtime = decode(diagnostics);
  const binding = decode(encoded);
  // A pane ID survives respawn. Matching an arbitrary descendant named
  // dist/index.js cannot authorize a signal to its new occupant.
  if (dead !== '0' || pid !== oldPanePid || !Number.isSafeInteger(runtime?.pid) || String(runtime.pid) !== oldNode ||
      runtime.mainPane !== main || runtime.binding?.paneId !== main || runtime.namespace !== namespace ||
      (binding && (binding.ownerPid !== runtime.pid || binding.tmuxSession !== session || binding.namespace !== namespace)) ||
      (checkout && (!runtime.build?.root || fs.realpathSync(runtime.build.root) !== fs.realpathSync(checkout)))) {
    throw new Error('Cannot verify the registered HUD process. No signal sent.');
  }
  // The session clock can predate many reloads. Only an observed renderer
  // birth can distinguish a recycled PID. Never trust a cached PID here.
  const expected = [binding?.ownerStartedAt, runtime.ownerStartedAt].filter(value => value !== undefined);
  if (expected.length) {
    const { readProcStartTimes, readProcessTable, processTableStarts } =
      await import('../../dist/collectors/process-probes.js');
    let starts = readProcStartTimes([oldNode]);
    if (!starts) {
      await readProcessTable();
      starts = (await processTableStarts())?.births;
    }
    if (expected.some(birth => !Number.isFinite(birth) || birth !== starts?.get(oldNode))) {
      throw new Error('HUD process start time changed or is unavailable. No signal sent.');
    }
    const latest = registeredHud();
    if (latest[1] !== pid || latest[2] !== '0' || !sameBindingIdentity(encoded, latest[6])) {
      throw new Error('HUD changed while verifying ownership. No signal sent.');
    }
  }
  process.kill(runtime.pid, 'SIG' + signal);
}

function inspect() {
  const [, pid, dead, , , namespace, binding, diagnostics, height] = registeredHud();
  if ((dead === '1' ? 'dead' : pid) !== oldPanePid || !sameBindingIdentity(oldBinding, binding)) {
    throw new Error('HUD changed during reload preparation.');
  }
  const current = decode(binding);
  if (current && (current.tmuxSession !== session || current.namespace !== namespace)) {
    throw new Error('HUD binding belongs to a different session.');
  }
  const disk = currentBuildId(root);
  const shortId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) ? id.slice(0, 12) : 'unknown';
  const report = (status, runtime) => [status, shortId(runtime?.build?.id), shortId(disk), height].join('|');
  if (dead === '1') return report('unknown');
  if (!oldNode) throw new Error('Cannot verify the running HUD process.');
  const runtime = decode(diagnostics);
  if (current && String(current.ownerPid) !== oldNode) throw new Error('Stale HUD binding.');
  if (!runtime) return report('unknown');
  if (String(runtime.pid) !== oldNode || runtime.mainPane !== main || runtime.binding?.paneId !== main ||
      runtime.namespace !== namespace) throw new Error('HUD diagnostics do not match the running pane.');
  return report(buildStatus(runtime, disk), runtime);
}

// Diagnostic and binding writes are independent. Wait for the same new
// renderer to own both, including the first completed session lookup.
function observe(expected, bindingIssues) {
  const [, pid, dead, , , namespace, binding, diagnostics] = registeredHud();
  if (dead !== '0') throw new Error('HUD pane exited during reload.');
  const runtime = decode(diagnostics);
  if (pid === oldPanePid || !runtime || String(runtime.pid) === oldNode) return null;
  const updated = Date.parse(runtime.updatedAt);
  const check = runtime.binding;
  if (!(updated >= started && updated <= Date.now()) || !(check?.lastCheckAt >= started) ||
      (namespace && runtime.namespace !== namespace) ||
      ['renderer', 'rollout', 'session'].some(key => runtime.collectors?.[key]?.status === 'error')) return null;
  const current = decode(binding);
  if (bindingIssues({ session, main, namespace: namespace || runtime.namespace }, runtime, current).length) return null;
  if (expected?.sessionId && current?.sessionId !== expected.sessionId) {
    if (current?.sessionId) throw new Error('HUD resolved a different thread after reload.');
    return null;
  }
  if (root) {
    const state = buildStatus(runtime);
    if (state === 'unknown') return null;
    if (state !== 'current') throw new Error('The reloaded HUD did not start from the current build.');
  }
  return runtime.pid;
}

async function verify() {
  const { bindingIssues } = await import('../../dist/utils/diagnostics-contract.js');
  const expected = decode(oldBinding);
  const deadline = performance.now() + 8000;
  let previous;
  while (performance.now() < deadline) {
    const pid = observe(expected, bindingIssues);
    if (pid && pid === previous) return pid;
    previous = pid;
    await delay(150);
  }
  throw new Error('Timed out waiting for fresh HUD diagnostics and the original binding.');
}

try {
  if (process.argv[2] === '--list') listOutdated(process.argv[3]);
  else if (process.argv[2] === '--config') {
    const { AGENT_INACTIVITY_TIMEOUT_ENV, parseAgentInactivityTimeoutMs } =
      await import('../../dist/collectors/agent-activity.js');
    parseAgentInactivityTimeoutMs(process.env[AGENT_INACTIVITY_TIMEOUT_ENV]);
  } else if (toolsOff) await checkToolsOff();
  else if (control) await signalRenderer(...process.argv.slice(9));
  else process.stdout.write(String(inspectOnly ? inspect() : await verify()));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
