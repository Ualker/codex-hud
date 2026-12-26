import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { headerControlAt, renderToStdout } from '../../dist/render/index.js';

// Use the actual terminal's row boundaries as the oracle. A width calculation
// can be internally consistent yet cause the whole frame to scroll in tmux.
if (process.argv[2] === '--emit') {
  const now = new Date();
  renderToStdout({
    config: {}, git: { isGitRepo: false },
    project: { cwd: '/demo', projectName: 'demo' },
    session: { id: 'test', title: '部署⚡\uFE0EOK', cwd: '/demo', startTime: now },
    turnActivity: { phase: 'thinking', since: now, lastActivityAt: now },
  });
  assert.equal(headerControlAt(51, 1), 'view');
  assert.equal(headerControlAt(59, 1), 'help');
  fs.writeFileSync(process.argv[3], 'ok');
  await delay(12_000);
} else {
  const home = fs.mkdtempSync('/tmp/hud-glyph-');
  const socket = home + '/s';
  const ready = home + '/ready';
  const env = { ...process.env, HOME: home };
  delete env.TMUX;
  delete env.TMUX_PANE;
  const tmux = (...args) => execFileSync('tmux', ['-u', '-f', '/dev/null', '-S', socket, ...args],
    { encoding: 'utf8', env, timeout: 3000 });
  try {
    tmux('new-session', '-d', '-s', 'test', '-x', '60', '-y', '4', process.execPath, fileURLToPath(import.meta.url), '--emit', ready);
    const deadline = Date.now() + 6000;
    let screen = '';
    do {
      await delay(35);
      screen = tmux('capture-pane', '-p', '-t', 'test');
    } while ((!fs.existsSync(ready) || !screen.includes('Thinking')) && Date.now() < deadline);
    assert.ok(fs.existsSync(ready), 'the renderer confirmed both click targets');
    const [heading, activity] = screen.split('\n');
    assert.match(heading, /部署⚡.*OK.*\[view\] \[\?\]$/, screen);
    assert.match(activity, /Thinking/, screen);
  } finally {
    try {
      if (fs.existsSync(socket)) tmux('kill-server');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
}
console.log('test-grapheme-pane: PASS');
