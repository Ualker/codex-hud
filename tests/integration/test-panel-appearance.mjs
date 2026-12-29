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
    key('rq');
    await see(/i inspect/);
    key('o');
    await see(/j\/k|Overview/);
    key('s');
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
    const source = await launch({ caller: { ...env, CODEX_HUD_LABEL: 'CopyFixture', CODEX_HUD_LANG: 'zh',
      CODEX_HUD_ICONS: 'ascii', CODEX_HUD_HIGH_CONTRAST: '1', CODEX_HUD_TOOL_DETAILS: 'off', CODEX_HUD_COLORS: 'ctx=#74CCDD',
      CODEX_HUD_HIDE_TITLES: '0', CODEX_HUD_NOTIFY_CMD: 'echo private' } });
    const before = snapshot(source.session, 'settings');
    key('\x14');
    await see(/CopyFixture/);
    key('/CopyFixture\r');
    await see(/CopyFixture/);
    key('V');
    await see(/Style from %\d+.*Apply here only/);
    assert.deepEqual(saved(), expected, 'copy is a preview until Enter');
    key('q');
    await see(/CopyFixture/);
    assert.deepEqual(saved(), expected, 'cancel is side-effect free');
    key('V');
    await see(/CODEX_HUD_HIGH_CONTRAST=1/);
    key('b');
    await see(/ascii  dark/);
    key('b');
    await see(/high contrast/);
    key('\r');
    await until(() => saved().CODEX_HUD_ICONS === 'ascii' && host.diagnostics().terminalStyle.highContrast,
      'did not apply the selected style to the current window');
    assert.deepEqual(saved(), { ...expected, CODEX_HUD_ICONS: 'ascii', CODEX_HUD_HIGH_CONTRAST: '1',
      CODEX_HUD_THEME: 'blue-purple', CODEX_HUD_FOOTER_HEIGHT: 'auto', CODEX_HUD_COLORS: 'ctx=#74CCDD' });
    assert.deepEqual(host.diagnostics().terminalStyle.colors, { ctx: '#74CCDD' });
    assert.deepEqual(snapshot(source.session, 'settings'), before, 'source must not change');
    source.assertIntact();
    host.assertIntact();
  } finally {
    close();
    await until(() => host.diagnostics().panelOpen === false, 'panel lease still active');
  }
});
console.log('test-panel-appearance: PASS');
