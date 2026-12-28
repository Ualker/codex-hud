import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { currentBuildId } from '../../scripts/build-identity.mjs';
import { isHudBindingOwnerAlive } from '../collectors/open-huds.js';
import { proof } from '../observer/handoff.js';
import { guard } from '../utils/tmux-server.js';
import { root, tmux } from '../observer/settings.js';
import { control } from '../panel/endpoint.js';
import { Daemon } from '../statusline/daemon.js';
import { bindingIssues, observerMatches } from '../utils/diagnostics-contract.js';
import { decodeOption } from '../utils/strict-doctor.js';
import { fields, fixed, inspect, recheck, type Target } from './pane.js';
import { FooterRefresh } from './provider.js';
import { composer } from './screen.js';

// Let any in-flight preference change finish its finally block. Stop
// before retiring the split, or complete verification if already committed.
let cancelled = false;
for (const signal of ['SIGINT', 'SIGHUP', 'SIGTERM']) {
  process.on(signal, () => { cancelled = true; });
}
function checkpoint() {
  if (cancelled) throw new Error('Migration cancelled');
}

// Keep the encoded settings (which may contain a notification command) off
// argv. All interpolated identifiers were checked before queueing the block.
function apply(input: string) {
  const reply = execFileSync('tmux', ['-u', 'source-file', '-'], {
    input: input + '\n', encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (reply.trim() !== 'applied') throw new Error('Pane changed before HUD handoff');
}

async function stage(p: Target, token: string) {
  const { main, pid, saved } = p;
  const reserve = guard({ ...fixed(p), '@codex_hud_supervisor': '', '@codex_hud_stage': '', '@codex_hud_ready': '',
    '@codex_hud_main_pid': '', '@codex_hud_channel': '', '@codex_hud_job': '', '@codex_hud_settings': '' });
  apply([
    "if-shell -F -t " + main + " '" + reserve + "' {",
    'set-option -p -t ' + main + ' @codex_hud_stage ' + saved,
    'set-option -p -t ' + main + ' @codex_hud_job ' + token,
    "run-shell -b -t " + main + " 'exec /bin/bash #{q:@codex_hud_root}/bin/codex-hud-observer --adopt " +
      main + ' ' + pid + ' ' + token + "'",
    'display-message -p applied', '}',
  ].join('\n'));
  const limit = Date.now() + 30_000;
  while (Date.now() < limit) {
    await wait(180);
    const [owner, supervisor, channel, ready] = fields(main, '@codex_hud_job', '@codex_hud_supervisor',
      '@codex_hud_channel', '@codex_hud_ready');
    if (owner !== token) throw new Error('New observer could not start');
    if (!ready) continue;
    const match = /^([1-9]\d*)-([a-f0-9]{64})$/.exec(ready);
    if (!match || match[2] !== p.identity || !/^[1-9]\d*$/.test(supervisor)) {
      throw new Error('New observer did not resolve the same client, thread, connection and build');
    }
    const child = Number(match[1]);
    await control(channel, 'check', main, child);
    return { token, supervisor, channel, child, ready };
  }
  throw new Error('New observer did not confirm the original connection in time');
}

type Candidate = Awaited<ReturnType<typeof stage>>;

function activate(p: Target, job: Candidate) {
  const { main, hud, hp, saved } = p;
  const owner = guard({ ...fixed(p), '@codex_hud_supervisor': job.supervisor, '@codex_hud_main_pid': p.pid,
    '@codex_hud_job': job.token, '@codex_hud_ready': job.ready, '@codex_hud_channel': job.channel,
    '@codex_hud_stage': saved, '@codex_hud_bound': p.encoded });
  const companion = guard({ session_id: p.sid, window_id: p.window, pane_id: hud, pane_pid: hp, pane_dead: 0, pane_in_mode: 0,
    '@codex_hud_supervisor': hp, '@codex_hud_main_pane': main, '@codex_hud_pane': hud });
  // Both guards and the retirement run in one tmux command queue. Never
  // address a pane by position or let a lost session fall back to a prefix.
  const obsolete = ['pane', 'native', 'auto', 'base_height', 'fit_height', 'height', 'height_adaptive',
    'height_max', 'height_min', 'position', 'toggle_key', 'switch_notice'];
  apply([
    "if-shell -F -t " + main + " '" + owner + "' {",
    "if-shell -F -t " + hud + " '" + companion + "' {",
    'kill-pane -t ' + hud,
    ...obsolete.map(k => 'set-option -qu -t ' + main + ' @codex_hud_' + k),
    'set-option -t ' + main + ' @codex_hud_settings ' + saved,
    'set-option -t ' + main + ' @codex_hud_provider shared',
    'set-option -puq -t ' + main + ' @codex_hud_stage',
    'set-option -puq -t ' + main + ' @codex_hud_ready',
    'set-option -t ' + main + ' @codex_hud_layout native',
    'display-message -p applied', '}', '}',
  ].join('\n'));
}

async function confirm(p: Target, job: Candidate, build: string) {
  const limit = Date.now() + 20_000;
  while (Date.now() < limit) {
    await wait(200);
    const [sid, pid, layout, hud, supervisor, channel, bound, diagnostic] = fields(p.main, 'session_id', 'pane_pid',
      '@codex_hud_layout', '@codex_hud_pane', '@codex_hud_supervisor', '@codex_hud_channel',
      '@codex_hud_bound', '@codex_hud_diagnostics');
    if (sid !== p.sid || pid !== p.pid || hud || layout !== 'native' ||
        supervisor !== job.supervisor || channel !== job.channel) break;
    const b = decodeOption(bound), d = decodeOption(diagnostic);
    if (!b || !d || d.pid !== job.child || !observerMatches(d, pid, [supervisor, p.server, job.token].join(':')) ||
        bindingIssues({ ...p, namespace: p.ns }, d, b).length) continue;
    if (proof(d.binding as Record<string, unknown>, build) !== p.identity || !await isHudBindingOwnerAlive(b)) break;
    await control(channel, 'check', p.main, job.child);
    return;
  }
  throw new Error('Layout changed but observer confirmation failed. Check codex-hud --doctor --strict.');
}

async function run() {
  const [main, preview] = process.argv.slice(2);
  if (!/^%\d+$/.test(main) || !/^[01]$/.test(preview)) throw new Error('Expected one exact HUD target');
  const [socket, layout, adopted] = fields(main, 'socket_path', '@codex_hud_layout', '@codex_hud_job');
  if (layout === 'native' && !adopted) throw new Error('Already migrated. Use codex-hud --reload --target ' + main);
  const build = currentBuildId(root);
  if (!build || !socket?.startsWith('/')) throw new Error('Cannot verify disk build or tmux server');
  const p = await inspect(main, socket, build);
  const token = p.job || randomBytes(16).toString('hex');
  const verify = () => recheck(p, socket, build);
  const ui = new FooterRefresh(p, token, verify);
  const from = ui.mode();
  if (p.layout && from === 'native') {
    console.log('Native HUD already active on ' + main + ', no changes.');
    return;
  }
  const daemon = new Daemon();
  try {
    await daemon.open();
    await daemon.checkThread(p.thread);
    await daemon.checkPreference();
    await daemon.prepare([p.thread], socket, true, p.node, 'preview');
    if (preview === '1') {
      console.log('Would migrate ' + main + ' (Codex PID ' + p.tui + '), ' +
        (from === 'native' ? 'keep native footer' : 'refresh HUD via Command Center (no Enter)') +
        (p.layout ? ', keep existing observer' : ', verify observer, retire split ' + p.hud));
      return;
    }
    // A migrated process launched before the provider override existed.
    // A later Codex preferences refresh can restore its default footer.
    checkpoint();
    const job = p.layout ? null : await stage(p, token);
    // Keep the reservation until the new observer has read it. Releasing it
    // during startup makes tmux cover the prompt with a failed-job message.
    checkpoint();
    await verify();
    if (ui.mode() !== from) throw new Error('Codex footer changed');
    await daemon.prepare([p.thread], socket, true, p.node, 'reload');
    await daemon.checkThread(p.thread);
    checkpoint();
    if (from === 'classic') await ui.refresh(daemon, from, 'native');
    const final = await verify();
    if (job) await control(job.channel, 'check', main, job.child);
    if (ui.mode() !== 'native' || currentBuildId(root) !== build) throw new Error('Native footer or build changed');
    checkpoint();
    if (!job) {
      console.log('Restored native HUD on ' + main + ', retained Codex PID ' + p.tui + ' and original thread.');
      return;
    }
    activate(final, job);
    await confirm(p, job, build);
    console.log('Migrated ' + main + ', retained Codex PID ' + p.tui + ' and original thread, retired ' + p.hud);
  } catch (error) {
    const [owner, live, companion] = fields(main, '@codex_hud_job', '@codex_hud_layout', '@codex_hud_pane');
    if (owner === token && live === p.layout && companion === p.hud) {
      try {
        if (ui.refreshed && from === 'classic') {
          const current = composer(ui.screen());
          if (current === 'native' || current === 'failed') {
            await verify();
            await ui.refresh(daemon, current, 'classic');
          }
        }
      } finally {
        if (!p.layout) {
          const reservation = guard({ '@codex_hud_job': token, '@codex_hud_layout': '', pane_pid: p.pid });
          tmux('if-shell', '-F', '-t', main, reservation, 'set-option -puq -t ' + main +
            ' @codex_hud_job ; set-option -puq -t ' + main + ' @codex_hud_stage', '');
        }
      }
    }
    throw error;
  } finally { daemon.close(); }
}

run().catch(error => {
  const reason = error instanceof Error && !('cmd' in error) && !('code' in error) ? error.message : 'Cannot verify the target or daemon';
  console.error('Codex HUD migration: ' + reason);
  process.exitCode = 1;
});
