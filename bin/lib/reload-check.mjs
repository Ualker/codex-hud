import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const [session, hud, main, mainPid, oldPanePid, oldNode, oldBinding, timestamp] = process.argv.slice(2);
const started = Number(timestamp);
const format = [
  '#{pane_id}', '#{pane_pid}', '#{pane_dead}', '#{@codex_hud_main_pane}', '#{@codex_hud_pane}',
  '#{@codex_hud_namespace}', '#{@codex_hud_bound}', '#{@codex_hud_diagnostics}',
].join('|');

function decode(value) {
  if (!value) return null;
  try {
    return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
  } catch {
    throw new Error('Invalid HUD session metadata.');
  }
}

// Diagnostic and binding writes are independent. Wait for the same new
// renderer to own both, including the first completed session lookup.
function observe(expected) {
  const rows = execFileSync('tmux', ['list-panes', '-s', '-t', session, '-F', format], {
    encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
  }).trimEnd().split('\n').map(row => row.split('|'));
  if (!rows.some(([pane, pid, dead]) => pane === main && pid === mainPid && dead === '0')) {
    throw new Error('Main pane changed during reload.');
  }
  const row = rows.find(([pane]) => pane === hud);
  if (!row || row[2] !== '0') throw new Error('HUD pane exited during reload.');
  const [, pid, , registeredMain, registeredHud, namespace, binding, diagnostics] = row;
  if (registeredMain !== main || registeredHud !== hud) throw new Error('HUD pane registration changed.');
  const runtime = decode(diagnostics);
  if (pid === oldPanePid || !runtime || String(runtime.pid) === oldNode) return null;
  const updated = Date.parse(runtime.updatedAt);
  const check = runtime.binding;
  if (!(updated >= started && updated <= Date.now()) || !(check?.lastCheckAt >= started) || check.error ||
      runtime.mainPane !== main || check.paneId !== main || (namespace && runtime.namespace !== namespace) ||
      runtime.collectors?.renderer?.status === 'error' || runtime.collectors?.rollout?.status === 'error') return null;
  const current = decode(binding);
  if (current && (current.ownerPid !== runtime.pid || current.tmuxSession !== session ||
      current.namespace !== runtime.namespace || current.sessionId !== check.sessionId)) return null;
  if (expected?.sessionId && current?.sessionId !== expected.sessionId) {
    if (current?.sessionId) throw new Error('HUD resolved a different thread after reload.');
    return null;
  }
  // A ready session may not have a rollout or even a thread ID yet.
  if (!current && (check.sessionId || check.awaitingSessionId || expected?.freshPrompt)) return null;
  return runtime.pid;
}

async function verify() {
  const expected = decode(oldBinding);
  const deadline = performance.now() + 8000;
  let previous;
  while (performance.now() < deadline) {
    const pid = observe(expected);
    if (pid && pid === previous) return pid;
    previous = pid;
    await delay(150);
  }
  throw new Error('Timed out waiting for fresh HUD diagnostics and the original binding.');
}

try {
  process.stdout.write(String(await verify()));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
