import assert from 'node:assert/strict';

import { hudDetailsExpanded, toggleHudDetails } from '../../dist/render/detail-level.js';
import { renderHud } from '../../dist/render/header.js';
import {
  renderTokenLine,
  renderToolsLine,
  renderTodosLine,
  renderTurnActivityLine,
} from '../../dist/render/lines/activity-line.js';
import { cycleToolDetailsMode, toolDetailsMode } from '../../dist/render/lines/tool-display.js';
import { stripAnsi, truncate, visualLength } from '../../dist/render/colors.js';

const now = Date.now();
const data = {
  config: { model: 'gpt-6-astra', sandbox_mode: 'danger-full-access', approval_policy: 'never' },
  git: { isGitRepo: false },
  project: { cwd: '/work/project', projectName: 'project', mcpCount: 6, skillsCount: 20, hooksCount: 4 },
  session: { sandboxMode: 'danger-full-access', approvalPolicy: 'never', id: 'session-1234', model: 'gpt-6-astra', reasoningEffort: 'max', startTime: new Date(now),
    title: '修复布局并检查窄窗口下的操作按钮' },
  partialHistory: true,
  runtimeStateComplete: true,
  contextUsage: { used: 71_093, total: 258_400, percent: 28, compactCount: 123 },
  turnActivity: { phase: 'awaiting-approval', since: new Date(now), lastActivityAt: new Date(now) },
};
const layout = { mode: 'expanded', showSeparators: false, showDuration: true, showContextBreakdown: true, barWidth: 12 };
assert.equal(truncate('任务', 0), '', 'a zero-width cell cannot leave a stray ellipsis');
const tools = ['npm test', 'git diff'].map((target, id) =>
  ({ id: String(id), name: 'exec', target, status: 'running', timestamp: new Date(now - 500) }));
assert.match(stripAnsi(renderToolsLine({ recentCalls: tools, totalCalls: 2 }, 112, now)),
  /2 tools running · exec: npm test .* · exec: git diff /, 'one active indicator for the group');
assert.match(stripAnsi(renderTodosLine({ totalSteps: 2, completedSteps: 1, steps: [{ step: 'Verify', status: 'in_progress' }] })),
  /1\/2 · Verify/, 'the count and task use one separator');

// Numeric capacity and compactions outrank the gauge and its token equivalent.
// Cover the entire interval: testing only common breakpoints missed elision
// between them when a gauge grew by a cell.
for (let width = 24; width <= 180; width++) {
  const text = stripAnsi(renderTokenLine(data, width));
  assert.match(text, /28% used/, `${width}: capacity stays readable`);
  assert.match(text, /↻≥123/, `${width}: compactions survive before decoration`);
  assert.ok(visualLength(text) <= width, `${width}: no wrapping`);
}

// Rendering a crowded heading must still reserve the actual view control.
for (const width of [40, 48, 60, 80, 100, 140]) {
  const lines = renderHud({ ...data, session: { ...data.session, model: 'a-long-model-name-with-effort' } }, {
    width, maxLines: 4, showDetails: true, layout, reservedRow1Width: 40,
  }).map(stripAnsi);
  assert.ok(visualLength(lines[0]) <= width - 7, `${width}: heading leaves the button reachable`);
  assert.match(lines.join('\n'), /FULL ACCESS/);
  assert.match(lines.slice(0, 4).join('\n'), /Approval needed/);
  assert.match(lines.slice(0, 4).join('\n'), /↻≥123/);
}

const frame = () => renderHud(data, { width: 180, maxLines: 12, showDetails: true, layout }).map(stripAnsi).join('\n');
assert.doesNotMatch(frame(), /MCP:|MCP configured:|Skills:|Skills enabled:|Hooks:/,
  'the default view keeps effective permissions without installed inventory');
data.tokenUsage = { last_token_usage: { total_tokens: 70000, input_tokens: 60000 },
  total_token_usage: { total_tokens: 300000 } };
data.toolActivity = { runningCalls: [], recentCalls: [{ id: 'old', name: 'exec_command',
  status: 'error', timestamp: new Date(now - 3600_000), summary: 'old-command', result: { kind: 'exited', exitCode: 1 } }],
  totalCalls: 40, callsByType: {}, lastUpdateTime: new Date(now) };
assert.doesNotMatch(frame(), /Last call:|Total:|Session:|old-command/);
cycleToolDetailsMode(); // targets -> full
assert.equal(hudDetailsExpanded(), false);
assert.doesNotMatch(frame(), /MCP configured:|Skills enabled:|Last call:|Total:|Session:/,
  'tool details never change overall HUD density');
assert.equal(toggleHudDetails(), true);
assert.equal(toolDetailsMode(), 'full');
assert.match(frame(), /MCP configured: 6.*Skills enabled: 20.*Hooks: 4/);
assert.match(frame(), /Last call:.*in:/);
assert.match(frame(), /Total:.*300/);
assert.match(frame(), /Session:.*session-1234/);
assert.match(frame(), /old-command/);
assert.equal(toggleHudDetails(), false);

const recentFailure = { ...data.toolActivity.recentCalls[0], timestamp: new Date(now), summary: 'current-failure' };
data.toolActivity.recentCalls.push(recentFailure);
assert.match(frame(), /current-failure/, 'current failures survive the compact view');
data.turnActivity = { ...data.turnActivity, phase: 'idle' };
assert.doesNotMatch(frame(), /current-failure|old-command/, 'idle does not repaint tool history as current trouble');
data.turnActivity = { ...data.turnActivity, phase: 'exited' };
data.toolActivity.runningCalls.push({ id: 'stale', name: 'exec_command', status: 'running', timestamp: new Date(now - 3600_000), summary: 'stale-running' });
assert.match(frame(), /Codex exited/);
assert.doesNotMatch(frame(), /stale-running|tool.*running/, 'confirmed exit removes stale tool spinners');

const crowded = { ...data,
  git: { isGitRepo: true, branch: 'integrate/upstream-main-20260714', ahead: 0, behind: 0 },
  session: { ...data.session, startTime: new Date(now - 3600_000),
    title: '/work/project，修复布局并检查窄窗口下的操作按钮' } };
const heading = renderHud(crowded, { width: 80, maxLines: 8, showDetails: true, layout,
  reservedRow1Width: 7 }).map(stripAnsi)[0];
assert.match(heading, /^修复布局/, 'task identity precedes project and model metadata');
assert.doesNotMatch(heading, /up 1h|\/work\/project/, 'uptime and redundant path yield to the title');
assert.ok(visualLength(heading) <= 73);
const single = stripAnsi(renderHud(crowded, { width: 80, maxLines: 1, reservedRow1Width: 11 })[0]);
assert.match(single, /^修复布局.*28% used/, 'one-line mode keeps task and context usage ahead of Git metadata');
assert.ok(visualLength(single) <= 69);

for (const layoutPreset of ['standard', 'coexist']) {
  const current = { ...crowded, layoutPreset, hudBuildUpdated: true };
  const [narrow] = renderHud(current, { width: 32, maxLines: 2, reservedRow1Width: 11 }).map(stripAnsi);
  assert.match(narrow, /^修复.*\[FULL ACCESS\]/, 'tiny panes keep task and permission badge together');
  const visible = renderHud(current, { width: 110, maxLines: 12 }).map(stripAnsi);
  assert.ok(visible.some(row => row.includes('HUD updated on disk · codex-hud --reload')));
  assert.match(visible[0], /^修复布局/, 'path prefixes do not hide the task');
}

for (const phase of ['thinking', 'responding', 'running-tool']) {
  const since = new Date(now - 11_000);
  const line = stripAnsi(renderTurnActivityLine({ phase, since, lastActivityAt: since }, 80, now));
  assert.match(line, /11s$/);
  assert.doesNotMatch(line, /event/, 'one duration is enough when the last event started this phase');
  const changed = stripAnsi(renderTurnActivityLine({ phase, since, lastActivityAt: new Date(now - 7000) }, 80, now));
  assert.match(changed, /11s · event 7s ago/, 'distinct phase and event ages remain visible');
}

console.log('test-ui-density: PASS');
