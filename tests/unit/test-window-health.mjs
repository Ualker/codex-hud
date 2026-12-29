import assert from 'node:assert/strict';
import { renderInspection } from '../../dist/render/inspection.js';
import { renderHelp } from '../../dist/render/help.js';
import { panelChrome } from '../../dist/render/panel-chrome.js';
import { setAppearance, stripAnsi, visualLength } from '../../dist/render/colors.js';

const check = {
  thread: '01900000-1234-1234-1234-123456789abc', build: 'b'.repeat(64), version: '4.12.3', pane: '%17', recovery: true,
  cpu: { percentOfCore: 0.32, windowMs: 32_000 }, rss: 56 * 1024 * 1024,
  result: { settings: 'current', footer: {
    visible: 'classic', launch: 'override', provider: 'shared', requestBuild: 'current',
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
assert.match(inspect(), /Footer Codex default.*Review \/statusline and launch options/s);
assert.match(inspect(), /HUD RSS 56\.0 MiB.*CPU 0\.32%/);
assert.ok(inspect().includes('HUD v4.12.3  Build bbbbbbbbbbbb'));
assert.match(inspect(), /5h empty in /);
assert.doesNotMatch(inspect({ quotaProjections: { 300: { baselineMs: 120000, exhaustsAtMs: now + 700_000 } } }), /empty in/);
check.result.footer.visible = 'native';
assert.match(inspect(), /Native footer visible\. No recovery needed/);
check.result.footer.phase = 'scanning';
check.result.footer.quota = { pool: 'codex', windows: [{ name: '7d', left: 10 }] };
assert.match(inspect(), /Reading history.*Native quota remaining 7d 10%.*last log entry/s);
assert.doesNotMatch(inspect(), /No recovery needed/);
check.result.footer.phase = 'appending';
check.result.footer.since = now - 7000;
check.result.footer.lastRequestAt = now;
check.result.footer.changes = [{ phase: 'ready', at: now - 9000 }, { phase: 'appending', at: now - 7000 }];
assert.match(inspect(), /Waiting for a complete log entry.*History changes.*Ready.*Appending/s);
assert.match(inspect({ rateLimitsSource: 'native footer' }), /No current allowance in logs.*Quota: native footer/s);
delete check.result.footer.changes;
check.result.footer.phase = 'catching-up';
assert.match(inspect(), /Catching up on history/);
check.result.footer.phase = 'failed';
assert.match(inspect(), /History unavailable.*r recheck.*R recovery.*doctor --strict/s);
delete check.result.footer.phase;
delete check.result.footer.quota;
check.result.footer.requestBuild = 'outdated';
assert.match(inspect(), /Provider build is outdated.*--reload-native --dry-run/s);
check.result.settings = 'drift';
check.result.footer.ambiguous = true;
assert.match(inspect(), /Multiple windows.*Saved settings.*--doctor --strict/s);
assert.doesNotMatch(inspect(), /--reload-native/);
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
