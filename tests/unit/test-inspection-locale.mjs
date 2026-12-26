import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const zh = process.argv[2] === 'zh';
if (zh) process.env.CODEX_HUD_LANG = 'zh';
else delete process.env.CODEX_HUD_LANG;
const { renderInspection } = await import('../../dist/render/inspection.js');
const { renderHelp } = await import('../../dist/render/help.js');
const { renderLabelEditor } = await import('../../dist/render/label-editor.js');
const { stripAnsi, visualLength } = await import('../../dist/render/colors.js');
const { setToolDetailsMode } = await import('../../dist/render/lines/activity-line.js');
const now = Date.now();
const turn = { phase: 'thinking', since: new Date(now - 9000), lastActivityAt: new Date(now), turnId: 'turn-3' };
const failure = { name: 'exec', status: 'error', timestamp: new Date(now - 2000), endedAtMs: now - 1200,
  result: { kind: 'exited', exitCode: 7 }, target: 'npm test', summary: 'npm test --verbose' };
const data = {
  displayMode: 'single', hudSession: 'local-tmux', session: { id: 'local-id', title: 'local title' },
  project: { cwd: '/work/example' }, bindingInfo: { source: 'daemon-connection', evidence: 'reconnect',
    reliability: 'inferred', lastCheckAt: now - 3000 },
  turnActivity: turn, toolActivity: { turn: { lastFailure: failure } },
  rateLimitsObservedAt: new Date(now - 10000), rateLimitsSource: 'account logs',
  rateLimits: { primary: { used_percent: 25, window_minutes: 300, resets_at: Math.floor(now / 1000) + 600 },
    secondary: { used_percent: 100, window_minutes: 10080, resets_at: Math.floor(now / 1000) - 5 } },
  quotaProjections: { 300: { baselineMs: 120000 } },
};
function inspect(input) {
  const lines = [0, 1, 2].flatMap(inspectionPage => renderInspection({ ...input, inspectionPage }, 100, 10));
  assert.ok(lines.every(line => visualLength(line) <= 100));
  return stripAnsi(lines.join('\n'));
}
const first = inspect(data);
for (const value of ['exit 7', 'turn-3', 'local title', 'npm test', '--doctor --share', '5h', '2m',
  ...(zh ? ['最近失败', '唯一恢复记录', '账号日志', '预测依据', '过期额度', '思考中']
         : ['Last failure', 'Unique resume', 'account logs', 'estimate based on', 'Expired readings', 'thinking'])]) {
  assert.ok(first.includes(value), value + '\n' + first);
}
assert.doesNotMatch(first, /verbose/);
setToolDetailsMode('full');
assert.match(inspect(data), /npm test --verbose/);
setToolDetailsMode('off');
assert.doesNotMatch(inspect(data), /npm test/);
assert.match(inspect(data), /exit 7/);
process.env.CODEX_HUD_HIDE_TITLES = '1';
assert.doesNotMatch(inspect(data), /local title/);
delete process.env.CODEX_HUD_HIDE_TITLES;
const peer = inspect({ ...data, displayMode: 'overview', overviewSelectionId: 'peer', overview: {
  sessions: [{ id: 'peer', tmuxSession: 'remote-target', tmuxPane: '%8', title: 'other title', cwd: '/remote' }],
} });
assert.match(peer, /remote-target/);
assert.doesNotMatch(peer, /local title|local-id|exit 7|turn-3|daemon-connection/);
assert.doesNotMatch(inspect({ ...data, paneFreshSession: true }), /local title|exit 7/);
const help = stripAnsi(renderHelp(data, 140, 16).join('\n'));
assert.match(help, zh ? /b: 返回/ : /b: back/);
assert.match(help, zh ? /v: 收起/ : /v: fold/);
for (const width of [16, 25, 32, 60, 120]) {
  for (const render of [renderInspection, renderHelp]) {
    const lines = render(data, width, 4);
    assert.ok(lines.length <= 4 && lines.every(line => visualLength(line) <= width), stripAnsi(lines.join('\n')));
  }
}
assert.match(stripAnsi(renderLabelEditor('demo', 50).join(' ')), zh ? /修改 HUD 标签/ : /Rename this HUD/);
if (!zh) {
  execFileSync(process.execPath, [process.argv[1], 'zh'], { stdio: 'inherit' });
  console.log('test-inspection-locale: PASS');
}
