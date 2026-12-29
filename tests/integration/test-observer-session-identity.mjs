import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { withNativeWrapper, until } from '../helpers/native-wrapper-fixture.mjs';
import { currentPanel } from '../helpers/panel-lease.mjs';

await withNativeWrapper(async ({ env, tmux, pane, snapshot, option, launch, control }) => {
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'bootstrap', 'exec sleep 120');
  const { main, session, codex } = await launch();
  const sid = pane(main, '#{session_id}');
  const channel = pane(main, '#{@codex_hud_channel}');
  const inside = { ...env, TMUX_PANE: main, TMUX: pane(main, '#{socket_path},#{pid},0') };
  const owner = snapshot(sid, 'bound').ownerPid;
  const renamed = 'private review';
  tmux('rename-session', '-t', sid, renamed);
  const decoy = tmux('new-session', '-d', '-s', session, '-P', '-F', '#{session_id}', 'exec sleep 120');
  assert.equal(snapshot(sid, 'bound').tmuxSid, sid);
  for (const [settings, reason] of [[{ CODEX_HUD_HIDE_TITLES: '1' }, /HUD may show titles/],
    [{ CODEX_HUD_TOOL_DETAILS: 'off' }, /HUD may show tool details/]]) {
    assert.match(control(['--no-daemon', 'resume', 'fixture'], { ...inside, ...settings }, 1), reason);
    process.kill(codex.pid, 0);
  }
  const panel = await currentPanel(channel, main, until);
  try {
    await panel.see(/Current/);
    panel.key('rNew label\r');
    await until(() => snapshot(sid, 'bound')?.label === 'New label' &&
      snapshot(sid, 'ui')?.preferences.label === 'New label', 'new label on the original session');
    await until(() => snapshot(sid, 'bound').tmuxSession === renamed &&
      snapshot(sid, 'diagnostics').panelOpen, 'renamed observer did not refresh its display name');
  } finally { panel.close(); }
  assert.match(control(['--reload', '--target', main, '--dry-run']), /Would reload/);
  assert.equal(snapshot(sid, 'bound').ownerPid, owner);
  for (const name of ['bound', 'ui', 'cwd', 'diagnostics', 'attention', 'read']) {
    assert.equal(option(decoy, name), '', 'no publications to the reused name: ' + name);
  }
  process.kill(codex.pid, 0);
});

// Rename synchronously before new-session returns to the launcher. A
// replacement takes the old name before any of the settings are written.
await withNativeWrapper(async ({ root, tmux, option, launch, sessions }) => {
  tmux('-f', '/dev/null', 'new-session', '-d', '-s', 'bootstrap', 'exec sleep 120');
  const shim = path.join(root, 'bin/tmux');
  fs.renameSync(shim, shim + '.real');
  fs.writeFileSync(shim, `#!/bin/sh
set -eu
if [ "$1" = new-session ]; then
  result=$("$0.real" "$@")
  sid=\${result%% *}
  original=$("$0.real" display-message -p -t "$sid:" '#{session_name}')
  "$0.real" rename-session -t "$sid" a-renamed
  "$0.real" new-session -d -s "$original" 'exec sleep 120'
  printf '%s\\n' "$result"
  exit 0
fi
exec "$0.real" "$@"
`, { mode: 0o755 });
  const { session, assertIntact } = await launch();
  assert.equal(session, 'a-renamed');
  assertIntact();
  const replacement = sessions().find(s => s.startsWith('codex-hud-'));
  assert.ok(replacement);
  for (const name of ['layout', 'settings', 'root', 'cwd', 'main_pane', 'namespace', 'channel', 'diagnostics']) {
    assert.equal(option(replacement, name), '', 'launcher must not set ' + name + ' on a reused name');
  }
});
console.log('test-observer-session-identity: PASS (privacy, rename, name reuse and startup)');
