import assert from 'node:assert/strict';
import { currentPanel } from '../helpers/panel-lease.mjs';
import { withNativeWrapper, until } from '../helpers/native-wrapper-fixture.mjs';

await withNativeWrapper(async ({ env, tmux, pane, option, snapshot, launch, control }) => {
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'anchor', 'exec sleep 120');
  const host = await launch({ caller: { ...env, CODEX_HUD_ICONS: 'standard', CODEX_HUD_ASCII: '1',
    CODEX_HUD_HIDE_TITLES: '1', CODEX_HUD_LANG: 'en', CODEX_HUD_NOTIFY_CMD: 'echo reserved' } });
  const { main, session } = host;
  const saved = () => snapshot(session, 'settings');
  const original = saved(), pid = host.diagnostics().pid;
  const { key, see, close } = await currentPanel(pane(main, '#{@codex_hud_channel}'), main, until);
  try {
    await see(/Current/);
    key('i');
    await see(/Footer screen unrecognized/);
    key('R');
    await see(/wait for a verified thread/);
    key('r');
    await see(/Footer (checking|screen unrecognized)/);
    key('q');
    await see(/i inspect/);
    key('v');
    await see(/changes are not saved/);
    key('i');
    await see(/CODEX_HUD_ICONS=standard/);
    key('\r');
    await see(/Preview only/);
    assert.deepEqual(saved(), original);
    key('q');
    await see(/i inspect/);
    // Simulate the shared provider registration without connecting to a daemon.
    tmux('set-option', '-t', main, '@codex_hud_provider', 'shared');
    key('v');
    await see(/Enter applies to this window/);
    key('iithg');
    await see(/ codex-hud/);
    assert.deepEqual(saved(), original);
    tmux('set-option', '-pt', main, '@codex_hud_reload', 'in-progress');
    key('\r');
    await see(/Cannot verify/);
    assert.deepEqual(saved(), original);
    tmux('set-option', '-put', main, '@codex_hud_reload');
    key('\r');
    await until(() => saved().CODEX_HUD_ICONS === 'nerd' && host.diagnostics().terminalStyle.nerd,
      'style did not reach the provider routing snapshot');
    const expected = { ...original, CODEX_HUD_ICONS: 'nerd', CODEX_HUD_THEME: 'blue-purple-light', CODEX_HUD_FOOTER_HEIGHT: 'stable' };
    delete expected.CODEX_HUD_ASCII;
    assert.deepEqual(saved(), expected);
    assert.equal(host.diagnostics().terminalStyle.ascii, false);
    assert.equal(host.diagnostics().terminalStyle.light, true);
    assert.equal(host.diagnostics().terminalStyle.stableHeight, true);
    assert.equal(option(session, 'hide_titles'), '1');
    assert.equal(host.diagnostics().pid, pid);
    assert.equal(JSON.parse(control(['--doctor', '--json'])).panes.find(p => p.pane === main).settingsStatus, 'current');
    key('v');
    await see(/CODEX_HUD_ICONS=nerd/);
    key('i');
    await see(/CODEX_HUD_ICONS=ascii/);
    key('q');
    await see(/i inspect/);
    assert.deepEqual(saved(), expected);
    host.assertIntact();
  } finally {
    close();
    await until(() => host.diagnostics().panelOpen === false, 'panel lease still active');
  }
});
console.log('test-panel-appearance: PASS');
