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
const localRuntime = {
  ...data, pendingBytes: 2048,
  inspectionRuntime: { historyBytes: 1536 * 1024, backlogMs: 3200, rssBytes: 74 * 1024 * 1024,
    cadence: { idleReason: 'working', renderMs: 500, rolloutFallbackMs: 2000 } },
  collectorHealth: { rollout: { status: 'fresh', lastAttemptAt: new Date(now - 123), lastSuccessAt: new Date(now) } },
};
const perf = inspect(localRuntime);
assert.match(perf, zh ? /会话日志 1\.5 MiB.*上次采集耗时 123ms/ : /Session log 1\.5 MiB.*Last collection 123ms/);
assert.match(perf, zh ? /日志积压 2048 字节.*已积压 3\.2s/ : /Log backlog: 2048 bytes.*queued for 3\.2s/);
assert.match(perf, zh ? /HUD RSS 74\.0 MiB.*调度 工作中.*刷新 500ms.*日志兜底轮询 2\.0s/
  : /HUD RSS 74\.0 MiB.*Cadence working.*Refresh 500ms.*Log fallback 2\.0s/);
const asleep = inspect({ ...localRuntime, pendingBytes: 0,
  inspectionRuntime: { historyBytes: 0, cadence: { idleReason: 'deep-idle', renderMs: 3000, rolloutFallbackMs: 10000 } } });
assert.match(asleep, zh ? /会话日志 0 B.*深度休眠.*刷新 3\.0s.*日志兜底轮询 10s/s
  : /Session log 0 B.*deep idle.*Refresh 3\.0s.*Log fallback 10s/s);
assert.doesNotMatch(asleep, /RSS|积压|backlog/);
for (const [status, started] of [['fresh', now + 100], ['error', now - 100], ['stale', now - 100]]) {
  const pending = inspect({ ...localRuntime,
    collectorHealth: { rollout: { status, lastAttemptAt: new Date(started), lastSuccessAt: new Date(now) } } });
  assert.doesNotMatch(pending, /Last collection|上次采集耗时/, 'an in-flight or failed read has no duration yet');
}
for (const state of [{ paneFreshSession: true }, { boundWithoutRollout: true }, { session: undefined },
  { bindingInfo: { waitingReason: 'pending' } }]) {
  const waiting = inspect({ ...localRuntime, ...state });
  assert.match(waiting, /HUD RSS/);
  assert.doesNotMatch(waiting, /1\.5 MiB|123ms|2048|3\.2s/, 'do not reuse a prior session’s measurements');
}
const other = inspect({ ...localRuntime, displayMode: 'overview', overview: { sessions: [{ id: 'other', tmuxSession: 'hud-other' }] } });
assert.doesNotMatch(other, /HUD RSS|1\.5 MiB|123ms|2048|3\.2s/, 'a peer is not the local process');
for (const width of [20, 25, 32, 48, 60, 80]) {
  const lines = renderInspection(localRuntime, width, 80, true);
  assert.ok(lines.every(line => visualLength(line) <= width));
  assert.ok(lines.some(line => stripAnsi(line).includes('HUD RSS 74.0 MiB')));
}
const diagnostics = { ...data,
  configSources: [
    { key: 'tools', source: 'env', value: 'targets' }, { key: 'layout', source: 'default', value: 'standard' },
    { key: 'pinned', source: 'preferences', value: 'private-ids' }, { key: 'label', source: 'preferences', value: 'private-label' },
  ],
  bindingInfo: { ...data.bindingInfo, history: [
    { at: now - 12_000, from: 'unbound', to: 'feed1337', reason: 'connect-line' },
    { at: now - 38_000, from: 'face1337', to: 'unbound', reason: 'Connection logs unavailable' },
  ] },
  approvalWaitMs: 2500,
  toolActivity: { ...data.toolActivity, turn: { ...data.toolActivity.turn, timing: {
    startedAtMs: now - 20_000, toolMs: 4000, toolStartedAtMs: now - 7000, partial: true,
  } }, recentFailures: [
    { name: 'exec', summary: 'npm test', turnId: turn.turnId, endedAtMs: failure.endedAtMs, exitCode: 7 },
    { name: 'exec', summary: 'cargo build', turnId: 'turn-2', endedAtMs: now - 67_000, exitCode: 22 },
  ] },
};
const realNow = Date.now;
try {
  Date.now = () => now;
  const screen = inspect(diagnostics);
  assert.match(screen, zh ? /估计回合耗时 20s · 工具 11s · 其他 9.0s/ : /Estimated turn 20s · tools 11s · other 9.0s/);
  assert.match(screen, zh ? /等待审批 2.5s.*重叠/ : /approval wait 2.5s.*overlap/);
  assert.match(screen, zh ? /归属变更.*未绑定.*feed1337.*终端连接记录.*face1337.*连接日志不可用/s
    : /Binding changes.*unbound.*feed1337.*TUI connection log.*face1337.*Connection logs unavailable/s);
  assert.equal(screen.match(/exit 7\b/g)?.length, 1, 'current failure should appear only once');
  assert.match(screen, /cargo build · exit 22 · turn-2/);
  assert.match(screen, zh ? /工具文字=目标 \(环境变量\).*布局=标准 \(默认\).*置顶 \(偏好设置\)/s
    : /tools=targets \(env\).*layout=standard \(default\).*pinned \(preferences\)/s);
  assert.doesNotMatch(screen, /private-label|private-ids/);
  const completed = inspect({ ...diagnostics, toolActivity: { turn: { timing: {
    startedAtMs: now - 60_000, endedAtMs: now - 25_000, toolMs: 13_000, partial: false,
  } } } });
  assert.match(completed, zh ? /回合耗时 35s · 工具 13s · 其他 22s/ : /Turn time 35s · tools 13s · other 22s/);
} finally {
  Date.now = realNow;
}
setToolDetailsMode('full');
assert.match(inspect(data), /npm test --verbose/);
setToolDetailsMode('off');
assert.doesNotMatch(inspect(data), /npm test/);
assert.match(inspect(data), /exit 7/);
assert.doesNotMatch(inspect(diagnostics), /cargo build/);
assert.match(inspect(diagnostics), /exit 22/);
process.env.CODEX_HUD_HIDE_TITLES = '1';
assert.doesNotMatch(inspect(data), /local title/);
delete process.env.CODEX_HUD_HIDE_TITLES;
const peer = inspect({ ...diagnostics, displayMode: 'overview', overviewSelectionId: 'peer', overview: {
  sessions: [{ id: 'peer', tmuxSession: 'remote-target', tmuxPane: '%8', title: 'other title', cwd: '/remote' }],
} });
assert.match(peer, /remote-target/);
for (const [state, expected] of [
  ['offline', zh ? /会话已离线/ : /Session offline/],
  ['changed', zh ? /目标窗格已变更/ : /Target changed/],
  ['loading', zh ? /正在核对会话/ : /Checking session/],
  ['settled', zh ? /待办已解决/ : /Resolved/],
]) {
  const overviewInspection = state === 'settled' ? { state, row: { id: 'peer', tmuxSession: 'remote-target' } } : { state };
  assert.match(inspect({ ...diagnostics, displayMode: 'overview', overviewInspection }), expected);
}
assert.doesNotMatch(peer, /local title|local-id|exit 7|turn-3|daemon-connection|feed1337|exit 22|审批 2.5s|wait 2.5s/);
assert.doesNotMatch(inspect({ ...diagnostics, paneFreshSession: true }), /local title|exit 7|exit 22|审批 2.5s|wait 2.5s/);
const help = stripAnsi(renderHelp(data, 140, 16).join('\n'));
assert.match(help, zh ? /b: 返回/ : /b: back/);
const panelHelp = stripAnsi(renderHelp(data, 140, 16, true).join('\n'));
assert.match(panelHelp, zh ? /Tab \/ Shift\+Tab: 切页签/ : /Tab \/ Shift\+Tab: switch tabs/);
assert.match(panelHelp, zh ? /f: 其他在线会话待办/ : /f: issues in live peers/);
const peerHelp = stripAnsi(renderHelp({ ...data, displayMode: 'overview', overviewPeersOnly: true }, 140, 16, true).join('\n'));
assert.match(peerHelp, zh ? /f: 返回总览/ : /f: back to overview/);
assert.doesNotMatch(panelHelp, /v: fold|v: 收起|f: all issues/);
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
