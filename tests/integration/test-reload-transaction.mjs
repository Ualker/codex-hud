import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withNativeWrapper, until } from '../helpers/native-wrapper-fixture.mjs';

await withNativeWrapper(async ({ root, env, tmux, pane, option, snapshot, launch, control }) => {
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'anchor', 'exec sleep 120');
  const shim = path.join(root, 'simulate.cjs');
  fs.writeFileSync(shim, `
if (process.argv[1]?.endsWith('/observer/control.js') && process.env.SIMULATE === 'ipc') {
  const net = require('node:net'), original = net.createConnection;
  let count = 0;
  net.createConnection = function(...args) {
    if (++count === 2) throw new Error('test reload connection unavailable');
    return original.apply(this, args);
  };
  require('node:module').syncBuiltinESMExports();
}
if (process.argv[2] === '--observe' && process.env.CODEX_HUD_RELOAD_TOKEN &&
    require('node:fs').existsSync(process.env.HOME + '/fail-candidate')) process.exit(75);
`);
  fs.appendFileSync(path.join(root, 'bin', 'probe.cjs'), fs.readFileSync(shim));
  const client = env;
  const host = await launch({ caller: { ...client, CODEX_HUD_ICONS: 'ascii', CODEX_HUD_HIDE_TITLES: '1' } });
  const proposed = { ...client, CODEX_HUD_ICONS: 'nerd', CODEX_HUD_HIDE_TITLES: '0', PATH: env.PATH + ':/unused' };
  const args = ['--reload', '--target', host.session];
  const config = () => ['settings', 'hide_titles', 'path', 'node'].map(k => option(host.session, k))
    .concat(tmux('show-environment', '-t', host.main, 'CODEX_HUD_ICONS'));
  const original = config(), pid = host.diagnostics().pid;
  const inspect = () => JSON.parse(control(['--doctor', '--json'])).panes.find(p => p.pane === host.main);
  assert.equal(inspect().settingsStatus, 'current');
  tmux('set-option', '-t', host.main, '@codex_hud_hide_titles', '0');
  assert.equal(inspect().settingsStatus, 'drift', 'sensitive setting differs from the running observer');
  const strict = JSON.parse(control(['--doctor', '--strict', '--json'], client, 1));
  assert.ok(strict.strict.issues.some(i => i.code === 'settings-drift'));
  tmux('set-option', '-t', host.main, '@codex_hud_hide_titles', '1');
  assert.match(control([...args, '--dry-run'], proposed), /icons ascii -> nerd.*height auto -> auto/);
  function preserved() {
    assert.deepEqual(config(), original);
    assert.equal(pane(host.main, '#{@codex_hud_reload}#{@codex_hud_candidate}#{@codex_hud_next_settings}'), '');
    assert.equal(host.observer().CODEX_HUD_HIDE_TITLES, '1');
    assert.equal(host.observer().CODEX_HUD_ICONS, 'ascii');
    host.assertIntact();
  }
  assert.match(control(args, { ...proposed, SIMULATE: 'ipc' }, 1), /test reload connection unavailable/);
  assert.equal(host.diagnostics().pid, pid);
  preserved();
  const marker = path.join(env.HOME, 'fail-candidate');
  fs.writeFileSync(marker, '');
  assert.match(control(args, proposed, 1), /Original settings retained/);
  fs.unlinkSync(marker);
  await until(() => {
    const d = host.diagnostics();
    return d?.pid !== pid && d?.binding.awaitingSessionId && snapshot(host.session, 'bound')?.ownerPid === d.pid;
  }, 'the supervisor did not restart from committed settings');
  preserved();
  assert.match(control(args, proposed), /Reloaded observer/);
  assert.equal(host.observer().CODEX_HUD_ICONS, 'nerd');
  assert.equal(host.observer().CODEX_HUD_HIDE_TITLES, '0');
  assert.equal(option(host.session, 'hide_titles'), '0');
  assert.equal(option(host.session, 'path'), proposed.PATH);
  assert.equal(inspect().settingsStatus, 'current');
  const firstGeneration = host.diagnostics().pid;
  const withDefault = { ...client, CODEX_HUD_DEFAULT_ICONS: 'standard', CODEX_HUD_FOOTER_HEIGHT: 'stable' };
  assert.match(control([...args, '--dry-run'], withDefault), /icons nerd -> nerd.*height auto -> stable/);
  assert.match(control(args, withDefault), /Reloaded observer/);
  assert.notEqual(host.diagnostics().pid, firstGeneration);
  assert.equal(host.diagnostics().terminalStyle.stableHeight, true);
  assert.equal(host.diagnostics().terminalStyle.nerd, true);
  assert.equal(inspect().settingsStatus, 'current');
  host.assertIntact();
});
console.log('test-reload-transaction: PASS');
