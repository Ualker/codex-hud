import assert from 'node:assert/strict';
import { renderInspection } from '../../dist/render/inspection.js';
import { renderHelp } from '../../dist/render/help.js';
import { panelChrome } from '../../dist/render/panel-chrome.js';
import { setAppearance, stripAnsi, visualLength } from '../../dist/render/colors.js';

const check = {
  thread: '01900000-1234-1234-1234-123456789abc', build: 'b'.repeat(64), pane: '%17', recovery: true,
  cpu: { percentOfCore: 0.32, windowMs: 32_000 }, rss: 56 * 1024 * 1024,
  result: { settings: 'current', canRecover: true, footer: {
    visible: 'classic', launch: 'migrated', provider: 'shared', compact: true, requestBuild: 'current',
  } },
};
const now = Date.now();
const data = {
  displayMode: 'single', inspectionVisible: true, windowHealth: check, hudSession: 'test', project: { cwd: '/work/demo' },
  bindingInfo: { reliability: 'verified', source: 'daemon-connection', lastCheckAt: now, error: null },
  rateLimits: { primary: { used_percent: 74, window_minutes: 300, resets_at: Math.floor(now / 1000) + 500 } },
  quotaProjections: { 300: { baselineMs: 120000, exhaustsAtMs: now + 240_000 } },
};
const inspect = (override = {}) => renderInspection({ ...data, ...override }, 122, 100, true).map(stripAnsi).join('\n');
assert.match(inspect(), /Footer Codex default.*tmux usage visible/);
assert.match(inspect(), /codex-hud --migrate --target %17 --dry-run/);
assert.match(inspect(), /HUD RSS 56\.0 MiB.*CPU 0\.32%/);
assert.match(inspect(), /5h empty in /);
assert.doesNotMatch(inspect({ quotaProjections: { 300: { baselineMs: 120000, exhaustsAtMs: now + 700_000 } } }), /empty in/);
assert.doesNotMatch(inspect({ bindingInfo: { ...data.bindingInfo, reliability: 'pending' } }), /--migrate/);
check.result.canRecover = false;
check.result.settings = 'drift';
Object.assign(check.result.footer, { compact: false, compactBlocked: 'width', ambiguous: true });
assert.match(inspect(), /needs more space.*Multiple windows.*Saved settings.*--doctor --strict/s);
assert.doesNotMatch(inspect(), /--migrate/);
for (const mode of ['nerd', 'ascii', 'standard']) {
  setAppearance({ mode, theme: 'blue-purple', height: 'auto' });
  for (const width of [16, 24, 44, 76, 120]) {
    const chrome = panelChrome(data, width, 16, 'current');
    const lines = [...chrome.top, ...chrome.bottom, ...renderHelp(data, width, 200, true),
      ...renderInspection(data, width, 200, true)];
    for (const line of lines) {
      assert.ok(visualLength(line) <= width, width + ' ' + stripAnsi(line));
      if (mode === 'ascii') assert.match(stripAnsi(line), /^[ -~]*$/);
    }
  }
  assert.match(inspect({ session: { id: 'a', title: '测试 · café' } }), /测试 · café/);
}
console.log('test-window-health: PASS');
