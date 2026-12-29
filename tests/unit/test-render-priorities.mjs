import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const zh = process.argv[2] === 'zh';
process.env.CODEX_HUD_LANG = zh ? 'zh' : 'en';
const { renderToStdout, invalidateRenderedFrame, displayedOverviewRow, headerControlAt } = await import('../../dist/render/index.js');
const { setHudDetails } = await import('../../dist/render/detail-level.js');
const { renderToolsLine, renderTokenLine, renderSessionDetailLine } = await import('../../dist/render/lines/activity-line.js');
const { setToolDetailsMode } = await import('../../dist/render/lines/tool-display.js');
const { renderEnvironmentRows } = await import('../../dist/render/lines/environment-line.js');
const { stripAnsi, visualLength } = await import('../../dist/render/colors.js');
const { withDetectorPhases } = await import('../../dist/utils/detector-phases.js');
const now = new Date();
const before = new Date(+now - 120_000);
const base = {
  config: { model: 'gpt-6' }, git: { isGitRepo: false },
  project: { cwd: '/work/demo', projectName: 'demo', mcpCount: 2 },
  session: { id: 'H', cwd: '/work/demo', title: '检查中文任务面板'.repeat(9), startTime: before, sandboxMode: 'danger-full-access' },
  turnActivity: { phase: 'running-tool', since: before, lastActivityAt: before },
};
const sessions = Array.from({ length: 5 }, (_, i) => ({
  id: String(i), tmuxSession: 'hud-' + i, tmuxPane: '%' + (100 + i), cwd: '/demo', projectName: 'demo',
  title: '发布同步任务' + i, turnActivity: { ...base.turnActivity, phase: i === 1 ? 'interrupted' : 'idle' },
  lastActivityAt: new Date(+now - 60_000 * i), contextUsage: { percent: 25 + i * 10 },
}));
const overview = { ...base, displayMode: 'overview', overviewSelectionId: '1', overview: { sessions, namespace: 'demo', updatedAt: now } };
const notice = zh ? { uiNotice: '布局 · 共存', uiNoticeShort: 'c 共存' } : { uiNotice: 'Layout: coexist', uiNoticeShort: 'c coexist' };
const rateLimits = { primary: { used_percent: 100, window_minutes: 300 }, secondary: { used_percent: 100, window_minutes: 10080 } };

function paint(data, width, height) {
  invalidateRenderedFrame();
  let output = '';
  const { columns, rows, write } = process.stdout;
  try {
    process.stdout.columns = width;
    process.stdout.rows = height;
    process.stdout.write = value => { output += value; return true; };
    renderToStdout(data);
  } finally {
    Object.assign(process.stdout, { columns, rows, write });
  }
  const lines = stripAnsi(output).split('\n');
  assert.equal(lines.length, height);
  assert.ok(lines.every(line => visualLength(line) <= width), lines.join('\n'));
  return lines;
}

for (const layoutPreset of ['standard', 'coexist']) {
  const exited = { ...base, layoutPreset, codexExited: true,
    turnActivity: withDetectorPhases(base.turnActivity, false, false, true, before) };
  for (const width of [25, 32, 40, 80, 140]) {
    const row = paint(exited, width, 1)[0];
    assert.match(row, zh ? /已退出/ : /Codex exited/, row);
    const withoutLog = paint({ ...exited, session: undefined, turnActivity: undefined }, width, 1)[0];
    assert.match(withoutLog, zh ? /已退出/ : /Codex exited/);
  }
}
for (const width of [25, 26, 28, 32, 40, 80]) {
  for (const [phase, label] of [['failed', /失败/], ['aborted', /取消/], ['interrupted', /中断/]]) {
    const row = paint({ ...base, rateLimits, turnActivity: { ...base.turnActivity, phase } }, width, 1)[0];
    assert.match(row, /5h.*7d (?:剩余 )?0%/, row);
    if (zh) {
      assert.match(row, label);
      assert.doesNotMatch(row, /failed|aborted|interrupted/);
    }
  }
  const target = paint({ ...overview, rateLimits }, width, 1)[0];
  assert.match(target, /5h.*7d (?:剩余 )?0%.*%101/, target);
  assert.equal(displayedOverviewRow()?.id, '1');
  const capped = paint({ ...base, pendingQuestionCount: 2, turnActivity: { ...base.turnActivity, phase: 'awaiting-approval' },
    rateLimits: { ...rateLimits, spend_control_reached: true } }, width, 1)[0];
  assert.match(capped, /(?:Approval|Ask|审批|批|▲).*(?:Q2|2 to answer|待答 2).*5h.*7d (?:剩余 )?0%.*(?:spend limit|消费上限)/, capped);
}
for (const empty of [{ overviewFilter: 'running' }, { overviewSearch: 'no-match' }, { overview: { ...overview.overview, sessions: [] } }]) {
  for (const width of [40, 80, 140]) for (const height of [1, 2]) {
    const lines = paint({ ...overview, ...empty, ...notice }, width, height);
    assert.ok(lines.join('').includes(zh ? '共存' : 'coexist'), lines.join('\n'));
    assert.equal(displayedOverviewRow(), undefined);
  }
}
for (const width of [80, 100, 120, 140, 180]) {
  const before = paint(overview, width, 4);
  const after = paint({ ...overview, ...notice }, width, 4);
  assert.ok(after[0].includes(zh ? '共存' : 'coexist'));
  assert.deepEqual(before.slice(1), after.slice(1), 'header feedback must not shift unchanged table cells');
  assert.doesNotMatch(before[2], /1 {40}/, 'short titles do not need a screenful of padding');
}
const entries = Array.from({ length: 6 }, (_, i) => ({
  tmuxSession: 'codex-hud-部署任务-20262101102331-' + (1000 + i), tmuxPane: '%' + (210 + i), at: +before - i * 60_000,
}));
for (const width of [25, 40, 80]) for (const height of [1, 2, 3, 5]) {
  const input = { ...overview, sessionHistory: { selected: 4, entries } };
  const lines = paint(input, width, height);
  const picked = lines.findIndex(line => line.startsWith('> '));
  assert.ok(picked >= 0, lines.join('\n'));
  assert.match(lines[picked], /%214.*1004/);
  assert.deepEqual(headerControlAt(3, picked + 1), { historyIndex: 4 });
  assert.equal(headerControlAt(width, 1), 'help');
  assert.equal(displayedOverviewRow(), undefined, 'no underlying overview row is actionable');
  assert.doesNotMatch(lines.join('\n'), /检查中文任务面板|发布同步|\/work\/demo/);
  paint({ ...input, sessionHistory: { ...input.sessionHistory, loading: true } }, width, height);
  assert.equal(headerControlAt(3, picked + 1), null, 'loading clears stale destination hits');
  paint(base, width, height);
  assert.equal(headerControlAt(3, picked + 1), null, 'closing the overlay clears stale destination hits');
}
const help = Array.from({ length: 4 }, (_, helpPage) => paint({ ...base, helpVisible: true, helpPage }, 100, 6)).flat().join('\n');
assert.match(help, zh ? /B: 最近会话/ : /B: history/);
assert.match(help, zh ? /z: 专注/ : /z: focus/);
assert.match(paint({ ...base, helpVisible: true }, 25, 4)[0], /j\/k/);

const queue = paint({ ...overview, overviewFilter: 'attention', overviewSelectionId: '1',
  overview: { ...overview.overview, sessions: [
    { ...sessions[1], turnActivity: { phase: 'awaiting-approval' }, attentionSince: before },
    { ...sessions[2], pendingQuestionCount: 3, attentionSince: new Date(+now - 65_000) },
  ] } }, 140, 4);
assert.match(queue[0], zh ? /1 项审批.*1 项待答/ : /1 approval.*1 waiting/);
assert.match(queue[1], zh ? /审批.*已等 2m/ : /Approval.*wait 2m/);
assert.match(queue[2], zh ? /3 项待答.*已等 1m/ : /3 to answer.*wait 1m/);
const delayed = { ...overview, overviewFilter: 'attention', overviewPeersOnly: true, overview: {
  ...overview.overview, sessions: [{ ...sessions[1], title: 'Check allocation on node '.repeat(5),
    turnActivity: { phase: 'awaiting-approval' }, pendingQuestionCount: 2, attentionSince: before }],
} };
for (const width of [48, 60, 72, 80, 100, 120]) {
  const row = paint(delayed, width, 4)[1];
  assert.match(row, zh ? /审批.*已等 2m.*%101/ : /Approval.*wait 2m.*%101/, row);
}

setHudDetails(true);
for (const layoutPreset of ['standard', 'coexist']) {
  const input = { ...base, layoutPreset, focusMode: true, pendingQuestionCount: 2,
    turnActivity: { ...base.turnActivity, phase: 'awaiting-approval' }, rateLimits,
    collectorHealth: { git: { status: 'error' } }, contextUsage: { percent: 87, used: 87, total: 100 } };
  const rows = paint(input, 110, 10).join('\n');
  assert.match(rows, zh ? /\[z\] 专注.*完全访问/ : /\[z\] Focus.*FULL ACCESS/);
  assert.match(rows, zh ? /等待审批.*2 项待答/ : /Approval needed.*2 to answer/);
  assert.match(rows, /5h.*7d/);
  assert.match(rows, zh ? /已用 87%/ : /87% used/);
  assert.match(rows, zh ? /Git 状态不可用/ : /git status unavailable/);
  assert.doesNotMatch(rows, /MCP|\/work\/demo/);
  const current = paint({ ...input, planProgress: { totalSteps: 2, completedSteps: 1,
    steps: [{ status: 'completed', step: 'old-step' }, { status: 'in_progress', step: 'live-step' }] } }, 110, 10).join('\n');
  assert.match(current, /live-step/);
  assert.doesNotMatch(current, /old-step/);
  assert.match(paint({ ...input, inspectionVisible: true }, 100, 4).join('\n'), zh ? /HUD 信息/ : /HUD info/);
}

const agent = { label: 'Worker', status: 'running', elapsedStartedAt: before, lastActivityAt: new Date(+now - 43_000) };
const workers = {
  visibleAgentCount: 1, activeAgentCount: 1, rows: [{ ...agent, activeDescendantCount: 0 }],
  tree: [
    { threadId: 'b', parentThreadId: 'a', depth: 0, label: 'Coordinator', status: 'idle' },
    { ...agent, threadId: 'c', parentThreadId: 'b', depth: 1, lastAction: 'tool-call', toolName: 'safe-tool' },
    { ...agent, threadId: 'd', parentThreadId: 'c', depth: 2, lastAction: 'thinking', label: 'Reviewer' },
  ],
};
const realNow = Date.now;
try {
  Date.now = () => +now;
  const task = { ...base, agentActivity: workers };
  const ordinary = paint(task, 100, 8).join('\n');
  assert.match(ordinary, /Worker 2m00s/);
  assert.doesNotMatch(ordinary, /Coordinator|Reviewer|safe-tool/);
  const screen = paint({ ...task, agentPage: 0 }, 100, 5);
  assert.match(screen[0], zh ? /子代理树/ : /Agent tree/);
  assert.match(screen[1], zh ? /Coordinator.*空闲/ : /Coordinator.*Idle/);
  assert.match(screen[2], zh ? /Worker 2m00s.*执行 safe-tool.*最近活动 43s 前/ : /Worker 2m00s.*Tool safe-tool.*last activity 43s ago/);
  assert.match(screen[3], zh ? /^  .*Reviewer.*思考中/ : /^  .*Reviewer.*Thinking/);
  for (const width of [25, 32, 60]) {
    const pages = [0, 1, 2].map(agentPage => paint({ ...task, agentPage }, width, 3)[1]);
    assert.match(pages[0], /Coordinator/);
    assert.match(pages[1], /Worker 2m00s/);
    assert.match(pages[2], /Reviewer 2m00s/);
  }
  setToolDetailsMode('off');
  assert.doesNotMatch(paint({ ...task, agentPage: 0 }, 100, 5).join(''), /safe-tool/);
} finally { Date.now = realNow; }

const detailed = { ...base, project: { ...base.project, configsCount: 1, globalConfigActive: true, skillsCount: 3,
  installedSkillsCount: 4, hooksCount: 2, rulesCount: 1 }, session: { ...base.session, serviceTier: 'priority',
  sandboxMode: 'workspace-write', approvalPolicy: 'on-request', modelProvider: 'custom-provider' },
  contextUsage: { percent: 77, used: 77, total: 100, compactCount: 5 },
  tokenUsage: { last_token_usage: { total_tokens: 630, input_tokens: 241, cached_input_tokens: 11,
    output_tokens: 389, reasoning_output_tokens: 200 }, total_token_usage: { total_tokens: 890 } } };
const inventory = stripAnsi(renderEnvironmentRows(detailed, 60).join(' '));
assert.match(inventory, zh ? /审批 请求审批.*沙箱 workspace-write.*快速模式已开启.*已配置 MCP 2.*已启用技能 3\/4.*钩子 2.*配置 全局.*规则 1/
  : /Approval: ask for approval.*Sandbox: workspace-write.*Fast: on.*MCP configured: 2.*Skills enabled: 3\/4.*Hooks: 2.*Config: global.*Rules: 1/);
const tokens = stripAnsi(renderTokenLine(detailed, 160));
assert.match(tokens, zh ? /上下文.*已用 77%.*合计 890.*上次调用 630.*输入 230.*缓存 11.*输出 389.*推理 200/
  : /Ctx:.*77% used.*Total: 890.*Last call: 630.*in: 230.*cache: 11.*out: 389.*reason: 200/);
assert.match(stripAnsi(renderTokenLine(detailed, 24)), zh ? /已用 77%.*↻5/ : /77% used.*↻5/);
assert.match(stripAnsi(renderSessionDetailLine(detailed, 100)), zh ? /目录 .*会话 H.*服务商 custom-provider/
  : /Dir: .*Session: H.*Provider: custom-provider/);
const running = [{ name: 'exec', timestamp: before, status: 'running' }];
assert.match(stripAnsi(renderToolsLine({ recentCalls: running, totalCalls: 1 }, 80)), zh ? /1 个工具运行中/ : /1 tool running/);
if (!zh) {
  execFileSync(process.execPath, [process.argv[1], 'zh'], { stdio: 'inherit' });
  console.log('test-render-priorities: PASS');
}
