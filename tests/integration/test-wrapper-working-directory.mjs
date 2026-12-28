import assert from 'node:assert/strict';
import fs from 'node:fs';
import { withNativeWrapper } from '../helpers/native-wrapper-fixture.mjs';

await withNativeWrapper(async ({ dir, env, tmux, launch, pane, option, control }) => {
  const projectA = dir('project-a'), projectB = dir('project b');
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'bootstrap', 'exec sleep 120');
  for (const args of [['--cd', '../project b'], [`--cd=${projectB}`], ['-C../project b'], ['-c', '--cd', '--', '-C', '../project b']]) {
    const expected = args.includes('--') ? projectA : projectB;
    const { session, main, codex, observer, assertIntact } = await launch({
      cwd: projectA, options: ['--label', 'Project label', '--layout', 'coexist'], args,
    });
    assert.equal(codex.cwd, expected);
    assert.equal(observer().cwd, expected);
    assert.equal(observer().CODEX_HUD_CWD, expected);
    assert.equal(observer().CODEX_HUD_LABEL, 'Project label');
    assert.equal(observer().CODEX_HUD_LAYOUT, 'coexist');
    assert.equal(option(session, 'cwd'), expected);
    assert.match(session, expected === projectA ? /^codex-hud-project-a-/ : /^codex-hud-project-b-/);
    const [flag, registration, ...rest] = codex.args;
    assert.equal(flag, '-c');
    assert.match(registration, /^mcp_servers\.codex-hud=.*"--popup"/);
    assert.deepEqual(rest, ['-c', 'tui.alternate_screen="always"',
      '-c', 'tui.status_line_provider={server="codex-hud",tool="statusline"}', '--no-daemon', ...args],
      'Codex argv must retain all original paths and delimiters after native options');
    const original = observer().pid;
    const extra = tmux('new-window', '-t', session, '-P', '-F', '#{pane_id}', 'exec sleep 120');
    const reload = ['--reload', '--target', session];
    assert.match(control([...reload, '--dry-run']), /Would reload/);
    assert.equal(observer().pid, original);
    assert.match(control(reload), /Reloaded observer/);
    assert.notEqual(observer().pid, original);
    assert.equal(observer().cwd, expected);
    assert.equal(observer().CODEX_HUD_LABEL, 'Project label');
    assert.equal(observer().CODEX_HUD_LAYOUT, 'coexist');
    assert.equal(pane(session + ':', '#{pane_id}'), extra, 'reload cannot steal focus from the user window');
    assertIntact();
    if (args[0] === '--cd') {
      const owner = observer().pid;
      fs.renameSync(expected, expected + '.moved');
      try {
        for (const flags of [[], ['--dry-run']]) {
          assert.ok(control([...reload, ...flags], env, 1).includes('Missing saved working directory: ' + expected));
          assert.equal(observer().pid, owner);
          assertIntact();
        }
      } finally {
        fs.renameSync(expected + '.moved', expected);
      }
    }
    assert.equal(pane(main, '#{pane_id}'), main);
    tmux('kill-session', '-t', session);
  }
});
console.log('test-wrapper-working-directory: PASS');
