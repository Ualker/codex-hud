import assert from 'node:assert/strict';
import { root } from '../../dist/observer/settings.js';
import { splitSettings } from '../../dist/migration/pane.js';
import { proof } from '../../dist/observer/handoff.js';
import { guard } from '../../dist/utils/tmux-server.js';
import { FooterRefresh } from '../../dist/migration/provider.js';
import { canOpenCenter, center, composer, help, promptProblem, resumeKey, sessionList } from '../../dist/migration/screen.js';
import { renderStatusline } from '../../dist/statusline/render.js';
import { statuslineFixture } from '../fixtures/statusline.mjs';
const prompt = '› Ask Codex to do anything';
const screen = { cursor: true, x: 2, y: 2, lines: ['history', '───', prompt, '───', '  Ready · Fast', '  ← for agents · ? for shortcuts'] };
assert.equal(composer(screen), 'classic');
for (const change of [{ cursor: false }, { x: 3 }, { y: 1 }, { lines: screen.lines.map(s => s === prompt ? '› unsent draft' : s) },
  { lines: [...screen.lines, '  1. Allow once', '  enter confirm'] }]) {
  assert.equal(composer({ ...screen, ...change }), undefined, 'no input in drafts, history, or overlays');
}
const native = ['  ✦ GPT  ✓ Ready', '  CTX 42%'];
const footer = lines => ({ ...screen, lines: [...screen.lines.slice(0, 4), ...lines, screen.lines.at(-1)] });
assert.equal(composer(footer(native)), 'native');
assert.equal(composer(footer([...native, '  Turn 2s'])), 'native');
assert.equal(composer(footer(native.slice(0, 1))), 'failed');
assert.equal(composer(footer(['  Status line unavailable · /statusline'])), 'failed');
assert.equal(composer(footer(['  GPT-6.3 Astra default · /work/a/', '  long-checkout/directory'])), 'classic');
assert.equal(composer(footer(['  unrelated', '  second line'])), undefined);
assert.equal(composer(footer(['  Some footer', '  CTX not a measurement'])), undefined);
assert.equal(composer(footer(['  Some footer', '  CTX 123%'])), undefined);
assert.match(promptProblem({ ...screen, cursor: false }).message, /Unrecognized Codex screen/);
const fixture = statuslineFixture();
for (const columns of [48, 72, 100, 135]) {
  for (const icons of [{ ascii: true }, { ascii: false }, { ascii: false, nerd: true }]) {
    for (const chinese of [false, true]) {
      const rows = renderStatusline(fixture.state, fixture.data, columns, { color: true, ...icons, chinese })
        .map(line => '  ' + line.map(cell => cell.value).join(''));
      assert.equal(composer(footer(rows)), 'native', rows.join('\n'));
      const small = renderStatusline(fixture.state, fixture.data, columns, { color: true, ...icons, chinese }, 13)
        .map(line => '  ' + line.map(cell => cell.value).join(''));
      assert.equal(small.length, 1);
      assert.equal(composer(footer(small)), 'native', small[0]);
    }
  }
}
assert.equal(composer(footer(['  GPT-6.3 Astra persistent | Ready', '  CTX —  Workspace'])), 'native');
assert.equal(composer(footer(['  CTX —  GPT-6.3 Astra persistent | Ready'])), 'native');
assert.equal(composer(footer(['  ✦ GPT-6.3 Astra persistent | Ready …'])), 'failed');
assert.notEqual(composer(footer(['  CTX 101%'])), 'native');
assert.notEqual(composer(footer(['  CTX not a measurement'])), 'native');
assert.equal(composer(footer(['  C38% 5h 64% 7d 42%'])), 'native');
assert.equal(composer(footer(['  7d 0% C—'])), 'native');
assert.notEqual(composer(footer(['  C101%'])), 'native');
assert.notEqual(composer(footer(['  C30% and a note'])), 'native');
assert.equal(composer(footer(['  GPT-6.3 Astra persistent | Ready', '  CTX 已用 ▮▮▮▮ 28%'])), 'native');
assert.equal(composer({ ...screen, lines: [...screen.lines.slice(0, -1), '  New activity · enter copy & follow · esc clear'] }), undefined);
assert(canOpenCenter(screen, 'classic'));
const selecting = { ...screen, cursor: false, lines: [...screen.lines.slice(0, -1),
  '  New activity · ⌃c copy · enter copy & follow · esc clear          Persistent (1h)'] };
assert.equal(composer(selecting), undefined);
assert.match(promptProblem(selecting).message, /Esc to clear/);
assert.match(promptProblem({ ...selecting, lines: ['enter copy+↓ · esc'] }).message, /Esc to clear/);
const draft = { ...screen, lines: screen.lines.map(s => s === prompt ? '› my private draft' : s) };
assert.equal(composer(draft), undefined);
assert.match(promptProblem(draft).message, /Draft preserved/);
assert.doesNotMatch(promptProblem(draft).message, /private/);
assert.doesNotMatch(promptProblem({ ...selecting, lines: [...selecting.lines, 'menu'] }).message, /Esc/);
assert(!canOpenCenter(draft, 'classic'));
assert(!canOpenCenter(selecting, 'classic'));
assert(!canOpenCenter(screen, 'native'));
assert(!canOpenCenter({ ...screen, lines: [...screen.lines.slice(0, -1), '  ? for shortcuts'] }, 'classic'));
const dock = rows => ({ cursor: false, lines: ['  Command Center  by Project', '   All 4   Needs you 0',
  ...rows].map(row => row.padEnd(36) + '│') });
const tasks = dock(['  › ● A task', '  ? help · esc back · ↑/↓ move …']);
assert(center(tasks));
assert(!center({ ...tasks, cursor: true }));
assert(!center({ ...tasks, lines: ['history', ...tasks.lines] }));
assert(!center(dock(['  ? help · esc back', '  allow once'])));
const shortcuts = dock(['  Task shortcuts', '  Tasks', '  o       Resume', '  esc back']);
assert(help(shortcuts));
assert(resumeKey(shortcuts));
assert(!center(shortcuts));
assert(!resumeKey(dock(['  Task shortcuts', '  o       Stop', '  F6      Resume', '  esc back'])));
assert(!resumeKey(dock(['  Task shortcuts', '  esc back'])));
assert(!resumeKey(tasks));
const list = { cursor: false, lines: [' Resume a previous session', ' Filter:  Cwd  All', ' Type to search',
  '  No sessions yet', ' enter resume   esc exit   ⌃c exit   tab focus sort/filter', ' ⌃o comfy   ↑/↓ browse'] };
assert(sessionList(list));
assert(sessionList({ ...list, lines: [...list.lines.slice(0, -2), ' enter resume   ⌃a archive   esc exit   ⌃c exit'] }));
assert(sessionList({ ...list, lines: [...list.lines.slice(0, -2), ' enter resume   ^a archive   esc exit   ^c exit   tab focus sort/filter'] }));
assert(sessionList({ ...list, lines: [...list.lines.slice(0, -2), ' enter resume   esc exit   ^c exit'] }));
assert(!sessionList({ ...list, lines: [...list.lines.slice(0, -2), ' enter resume   ^a archive   esc exit   ^q exit'] }));
assert(!sessionList({ ...list, cursor: true }));
assert(!sessionList({ ...list, lines: ['history', ...list.lines] }));
assert(!sessionList({ ...list, lines: list.lines.filter(row => !row.includes('Type to search')) }));
assert(!sessionList({ ...list, lines: list.lines.slice(0, -2) }));
assert(!sessionList(tasks));
assert(!sessionList(screen));

// The live Codex UI changes only in response to confirmed inputs. In
// particular an unexpected return to the prompt must not receive Escape.
async function exercise(fault) {
  const next = footer(native);
  let current = screen, reads = 0;
  const sent = [];
  const ui = new FooterRefresh({ thread: 'original' }, 'token', async () => {
    assert.equal(current, tasks);
    reads++;
  });
  ui.screen = () => current;
  ui.wait = async match => { if (!match(current)) throw new Error('unexpected screen'); return current; };
  ui.key = (key, match) => {
    assert(match(current));
    sent.push(key);
    if (current === screen && key === 'Left') current = tasks;
    else if (current === tasks && key === '?') current = shortcuts;
    else if (current === shortcuts && key === 'Escape') current = tasks;
    else if (current === tasks && key === 'o') current = list;
    else if (current === list && key === 'Escape') current = fault === 'user' ? draft : tasks;
    else if (current === tasks && key === 'Escape') current = ui.refreshed ? next : screen;
    else assert.fail('unexpected key');
  };
  const daemon = {
    async checkThread(id) {
      assert.equal(id, 'original');
      if (fault === 'approval') throw new Error('approval');
    },
    async withProvider(enabled, refresh) {
      assert(enabled);
      assert.equal(current, list);
      await refresh();
    },
  };
  const result = ui.refresh(daemon, 'classic', 'native');
  if (fault) await assert.rejects(result, fault === 'approval' ? /approval/ : /unexpected screen/);
  else await result;
  assert.equal(reads, 1);
  assert.equal(current, fault === 'approval' ? screen : fault === 'user' ? draft : next);
  return sent;
}
assert.deepEqual(await exercise(), ['Left', '?', 'Escape', 'o', 'Escape', 'Escape']);
assert.deepEqual(await exercise('approval'), ['Left', '?', 'Escape', 'Escape']);
assert.deepEqual(await exercise('user'), ['Left', '?', 'Escape', 'o', 'Escape']);

const session = 'codex-hud-test';
const launcher = 'cd /tmp && exec env -u CODEX_HOME CODEX_HUD_MAIN_PANE=%1 CODEX_HUD_TMUX_SESSION=' +
  session + ' CODEX_HUD_SESSION_START=1700 CODEX_HUD_HIDE_TITLES=1 CODEX_HUD_LABEL=a\\ b bash ' +
  root.replaceAll(' ', '\\ ') + '/bin/codex-hud-renderer';
const decode = (cmd, polling = true) => splitSettings(cmd, '%1', session, '1700', polling);
const saved = decode('bash -c "' + launcher.replaceAll('\\', '\\\\') + '"');
assert.equal(saved.CODEX_HUD_HIDE_TITLES, '1');
assert.equal(saved.CODEX_HUD_LABEL, 'a b');
assert.equal(saved.CHOKIDAR_USEPOLLING, '1');
assert.equal(decode(launcher, false).CHOKIDAR_USEPOLLING, undefined);
for (const malformed of [launcher.replace('%1', '%2'), launcher.replace('1700', '1710'),
  launcher.replace('a\\ b', '$(whoami)'), launcher + ' extra', launcher.replace('/bin/', '/other/')]) {
  assert.throws(() => decode(malformed));
}
assert.throws(() => guard({ pane_pid: '12},#{pane_id}' }));
const identity = { paneId: '%1', sessionId: 'a', tuiPid: 12, tuiStartedAt: 123, daemonProcessUuid: 'b', daemonConnectionId: 9 };
for (const k of Object.keys(identity)) {
  assert.notEqual(proof(identity, 'build'), proof({ ...identity, [k]: 'changed' }, 'build'));
}
assert.notEqual(proof(identity, 'build'), proof(identity, 'another'));
console.log('test-migration: PASS (draft, guarded shortcuts, no session selection, polling and ownership)');
