import assert from 'node:assert/strict';

import { renderToolsLine } from '../../dist/render/lines/activity-line.js';
import { cycleToolDetailsMode } from '../../dist/render/lines/tool-display.js';
import { renderToStdout, invalidateRenderedFrame } from '../../dist/render/index.js';
import { stripAnsi } from '../../dist/render/colors.js';

process.env.CODEX_HUD_TOOL_DETAILS = 'targets';

const toolActivity = {
  recentCalls: [
    {
      id: 'call-1',
      name: 'exec_command',
      status: 'completed',
      timestamp: new Date(0),
    },
  ],
  totalCalls: 1,
  callsByType: {},
  lastUpdateTime: new Date(0),
};

assert.ok(
  renderToolsLine(toolActivity) !== null,
  'the initial env-seeded targets mode renders the tools line'
);

assert.equal(cycleToolDetailsMode(), 'full', 'targets cycles to full');
assert.ok(renderToolsLine(toolActivity) !== null, 'full mode renders');

assert.equal(cycleToolDetailsMode(), 'off', 'full cycles to off');
assert.equal(
  renderToolsLine(toolActivity),
  null,
  'off mode hides the tools line'
);

assert.equal(cycleToolDetailsMode(), 'targets', 'off wraps back to targets');
assert.ok(
  renderToolsLine(toolActivity) !== null,
  'targets renders again after a full cycle'
);

// The runtime override outlives later environment changes.
process.env.CODEX_HUD_TOOL_DETAILS = 'off';
assert.ok(
  renderToolsLine(toolActivity) !== null,
  'a runtime override takes precedence over the environment variable'
);

// The same UI notice is used by keyboard and CLI. The renderer must not
// also start a private timer that takes a row away from the quota.
const data = {
  config: {}, git: { isGitRepo: false }, project: { cwd: '/work', projectName: 'demo' },
  session: { title: 'Verify', sandboxMode: 'danger-full-access', approvalPolicy: 'never' },
  turnActivity: { phase: 'idle', since: new Date(), lastActivityAt: new Date() },
  contextUsage: { percent: 20, used: 20, total: 100 },
  rateLimits: { primary: { window_minutes: 300, used_percent: 35, resets_at: Date.now() / 1000 + 3600 } },
};
function frame(uiNotice) {
  const write = process.stdout.write;
  process.stdout.columns = 60;
  process.stdout.rows = 4;
  let text = '';
  process.stdout.write = chunk => { text += chunk; return true; };
  invalidateRenderedFrame();
  try {
    renderToStdout({ ...data, uiNotice });
  } finally {
    process.stdout.write = write;
  }
  return stripAnsi(text);
}
const initial = frame();
assert.match(initial, /5h 65% left/);
assert.doesNotMatch(initial, /tool details|Tool text/);
for (const expected of ['full', 'off', 'targets']) {
  const mode = cycleToolDetailsMode();
  assert.equal(mode, expected);
  const painted = frame('Tool text: ' + mode + ' · t cycle');
  assert.ok(painted.includes('Tool text: ' + mode), 'feedback identifies the selected tool text mode');
  assert.match(painted, /t cycle/);
  assert.equal(painted.match(/tool details:|Tool text:/gi)?.length, 1);
  assert.match(painted, /5h 65% left/, 'the quota retains its row');
  assert.doesNotMatch(frame(), /tool details|Tool text/, 'clearing the notice clears all feedback');
}

console.log('test-tool-details-cycle: PASS');
