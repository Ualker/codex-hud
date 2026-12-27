import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { applyPaneHeightMeasured, readPaneHeightSettings } from '../../dist/collectors/pane-height.js';

// Exercise the real renderer and tmux while the user is typing in Codex.
// A late policy write and one failed resize must both recover without focus.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hf-')));
const env = {
  HOME: root, TMUX_TMPDIR: root, PATH: process.env.PATH, TERM: 'xterm-256color',
  LANG: 'en_US.UTF-8', SHELL: '/bin/sh', REAL_TMUX: execFileSync('which', ['tmux'], { encoding: 'utf8' }).trim(),
};
const tmux = (...args) => execFileSync(env.REAL_TMUX, args, { env, encoding: 'utf8', timeout: 8000 }).trim();
const session = 'height-test';
const set = (key, value) => tmux('set-option', '-t', session, '@codex_hud_' + key, value);
const pane = (id, field) => tmux('display-message', '-p', '-t', id, '#{' + field + '}');
async function until(check, label) {
  const start = Date.now();
  while (Date.now() - start < 12_000) {
    if (check()) return;
    await delay(50);
  }
  assert.fail(label);
}

try {
  fs.writeFileSync(path.join(root, 'tmux'), `#!/bin/sh
if [ "$1" = show-options ] && [ "$2" = -t ]; then
  "$REAL_TMUX" "$@" || exit 1
  touch "$HOME/policy-read"
  exit 0
fi
case "$*" in
  if-shell*"@codex_hud_fit_height"*)
    if [ ! -e "$HOME/failed" ]; then touch "$HOME/failed"; exit 1; fi ;;
esac
exec "$REAL_TMUX" "$@"
`, { mode: 0o755 });
  const main = tmux('-f', '/dev/null', 'new-session', '-d', '-s', session, '-x', '139', '-y', '48',
    '-P', '-F', '#{pane_id}', 'sleep 60');
  const hud = tmux('split-window', '-d', '-v', '-t', main, '-l', '3', '-P', '-F', '#{pane_id}',
    'env', 'PATH=' + root + ':' + env.PATH, 'CODEX_HUD_CWD=' + root, 'CODEX_HUD_MAIN_PANE=' + main,
    'CODEX_HUD_TMUX_SESSION=' + session, process.execPath, path.resolve('dist/index.js'));
  set('main_pane', main);
  set('pane', hud);
  await until(() => fs.existsSync(path.join(root, 'policy-read')), 'renderer did not read tmux options');
  set('height_adaptive', '1');
  set('height_min', '7');
  set('height_max', '12');
  set('height', '3');
  await until(() => fs.existsSync(path.join(root, 'failed')), 'missing startup options were never retried');
  await until(() => pane(hud, 'pane_height') === '7', 'failed resize was mistaken for a user drag');
  assert.equal(pane(hud, '@codex_hud_fit_height'), '7');
  assert.equal(pane(main, 'pane_active'), '1');
  const mainPid = pane(main, 'pane_pid');
  tmux('send-keys', '-t', hud, 'v');
  await until(() => pane(hud, 'pane_height') === '1', 'v did not fold the HUD');
  assert.equal(pane(hud, '@codex_hud_collapsed'), '7');
  await delay(350);
  assert.equal(pane(hud, 'pane_height'), '1', 'auto-fit must stay paused while folded');
  const side = tmux('split-window', '-h', '-d', '-t', main, '-P', '-F', '#{pane_id}', 'sleep 60');
  tmux('send-keys', '-t', hud, 'V');
  await until(() => pane(hud, 'pane_height') === '7', 'V must restore across a shared horizontal border');
  assert.equal(pane(main, 'pane_height'), pane(side, 'pane_height'));
  assert.equal(pane(hud, '@codex_hud_collapsed'), '');
  // tmux changes pane_height before the renderer receives its command
  // response and SIGWINCH. Exercise independent gestures, not key repeats.
  await delay(350);
  tmux('send-keys', '-t', hud, 'v');
  await until(() => pane(hud, 'pane_height') === '1', 'fold after splitting');
  await delay(350);
  tmux('resize-pane', '-t', hud, '-y', '5');
  execFileSync('bin/codex-hud-resize', [session, 'pane-resized'], { env });
  assert.equal(pane(hud, '@codex_hud_collapsed'), '');
  assert.equal(pane(hud, '@codex_hud_manual_height'), '5');
  assert.equal(pane(hud, 'pane_height'), '5', 'drag must end the one-row lock');
  await delay(350);
  tmux('send-keys', '-t', hud, 'v');
  await until(() => pane(hud, '@codex_hud_collapsed') === '5', 'fold after a manual drag');
  await delay(350);
  const nested = tmux('split-window', '-v', '-d', '-t', side, '-P', '-F', '#{pane_id}', 'sleep 60');
  const heightsBefore = [main, side, nested].map(id => pane(id, 'pane_height'));
  tmux('send-keys', '-t', hud, 'v');
  await until(() => pane(hud, '@codex_hud_collapsed') === '', 'unfold must release an unsafe layout');
  assert.deepEqual([main, side, nested].map(id => pane(id, 'pane_height')), heightsBefore);
  assert.equal(pane(hud, 'pane_height'), '1');
  tmux('resize-pane', '-t', hud, '-y', '6');
  execFileSync('bin/codex-hud-resize', [session, 'pane-resized'], { env });
  assert.equal(pane(hud, '@codex_hud_manual_height'), '6');
  tmux('kill-pane', '-t', nested);
  tmux('kill-pane', '-t', side);
  assert.equal(pane(main, 'pane_active'), '1');
  assert.equal(pane(main, 'pane_pid'), mainPid);
  tmux('send-keys', '-t', hud, 'C-c');
  await until(() => tmux('list-panes', '-t', session, '-F', '#{pane_id}') === main, 'renderer did not exit');
  tmux('resize-window', '-t', session, '-y', '9');
  const small = tmux('split-window', '-d', '-t', main, '-l', '2', '-P', '-F', '#{pane_id}', 'sleep 30');
  set('pane', small);
  process.env.TMUX_TMPDIR = root;
  delete process.env.TMUX;
  assert.deepEqual(await applyPaneHeightMeasured(session, small, 12, 2), { applied: true, actualRows: 4 });
  assert.equal(pane(main, 'pane_height'), '4', 'automatic growth leaves room for typing');
  assert.equal(pane(small, '@codex_hud_height'), '4');
  assert.equal(pane(small, '@codex_hud_fit_height'), '12', 'remember the target for a taller window');
  // A hidden companion can still publish a smaller preferred height. A plain
  // resize-pane on it would unzoom the main pane and expose two HUDs.
  tmux('resize-pane', '-Z', '-t', main);
  assert.deepEqual(await applyPaneHeightMeasured(session, small, 3, 4), { applied: false });
  assert.equal(pane(main, 'window_zoomed_flag'), '1');
  set('manual_height', '3');
  execFileSync('bin/codex-hud-resize', [session, 'client-resized'], { env });
  assert.equal(pane(main, 'window_zoomed_flag'), '1', 'a resize hook must preserve a zoomed main pane');
  assert.equal(pane(small, '@codex_hud_height'), '4');
  tmux('set-option', '-u', '-t', session, '@codex_hud_manual_height');
  tmux('resize-pane', '-Z', '-t', main);
  assert.equal(pane(small, 'pane_height'), '4');
  tmux('resize-window', '-t', session, '-y', '24');
  tmux('resize-pane', '-t', small, '-y', '5');
  const other = tmux('split-window', '-v', '-b', '-d', '-t', main, '-l', '11', '-P', '-F', '#{pane_id}', 'sleep 30');
  const heights = () => [other, main, small].map(id => Number(pane(id, 'pane_height')));
  assert.deepEqual(heights(), [11, 6, 5]);
  assert.deepEqual(await applyPaneHeightMeasured(session, small, 12, 5), { applied: true, actualRows: 7 });
  assert.deepEqual(heights(), [11, 4, 7], 'fit uses only the rows available beside the main pane');
  const hook = () => execFileSync('bin/codex-hud-resize', [session, 'client-resized'], { env });
  tmux('resize-pane', '-t', small, '-y', '5');
  hook();
  assert.deepEqual(heights(), [11, 4, 7], 'the hook uses the same limit');
  set('height_adaptive', '0');
  set('manual_height', '7');
  assert.deepEqual(await applyPaneHeightMeasured(session, small, 1, 7, { collapsed: true }), { applied: true, actualRows: 1 });
  assert.equal((await readPaneHeightSettings(session)).collapsedFrom, 7);
  assert.equal(pane(small, '@codex_hud_manual_height'), '7');
  hook();
  assert.deepEqual(heights(), [11, 10, 1]);
  assert.deepEqual(await applyPaneHeightMeasured(session, small, 7, 1), { applied: false });
  assert.deepEqual(await applyPaneHeightMeasured(session, small, 7, 1, { collapsed: false }), { applied: true, actualRows: 7 });
  assert.equal((await readPaneHeightSettings(session)).collapsedFrom, undefined);
  assert.equal(pane(small, '@codex_hud_manual_height'), '7');
  assert.deepEqual(heights(), [11, 4, 7]);
  console.log('test-height-fit: PASS (main focused, delayed registration, retry after failed resize)');
} finally {
  try { tmux('kill-server'); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
