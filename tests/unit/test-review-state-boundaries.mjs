import { rateLimitAlertKind } from '../../dist/collectors/rate-limit-windows.js';
import { renderRateLimitLine } from '../../dist/render/lines/quota-line.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RolloutParser } from '../../dist/collectors/rollout.js';
import { ApprovalDetector } from '../../dist/collectors/approval-detector.js';
import { SessionFinder } from '../../dist/collectors/session-finder.js';
import { HudNotifier, rateLimitNotificationScope } from '../../dist/notify.js';
import { selectedSession } from '../../dist/ui/state.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-state-boundaries-'));
process.env.HOME = root;
const now = Date.now();
const record = (type, payload) => JSON.stringify({ timestamp: new Date(now - 20000).toISOString(), type, payload }) + '\n';
try {
  const threadId = '019fffff-0000-7000-8000-000000000001';
  const file = path.join(root, `rollout-2026-10-31T00-00-00-${threadId}.jsonl`);
  let log = record('session_meta', { id: threadId, cwd: root })
    + record('event_msg', { type: 'task_started', turn_id: 'approval-turn' })
    + record('response_item', { type: 'function_call', name: 'exec_command', call_id: 'pending', arguments: '{"cmd":"sleep 100"}' });
  for (let i = 0; i < 11; i++) log +=
    record('response_item', { type: 'function_call', name: 'exec_command', call_id: `done-${i}`, arguments: '{"cmd":"true"}' })
    + record('response_item', { type: 'function_call_output', call_id: `done-${i}`, output: 'Process exited with code 0' });
  fs.writeFileSync(file, log);
  const parser = new RolloutParser(10);
  parser.setRolloutPath(file);
  const data = await parser.parse();
  assert.equal(data.toolActivity.recentCalls.some(call => call.id === 'pending'), false);
  assert.deepEqual(data.toolActivity.runningCalls.map(call => call.id), ['pending']);
  let captures = 0;
  const detector = new ApprovalDetector({ mainPane: '%99', capturePane: async () => {
    captures++;
    return 'Would you like to run the following command?\n> 1. Yes, proceed\n  2. No, continue without running it\nEnter to confirm   Esc to cancel';
  } });
  const input = { turnActivity: data.turnActivity, toolActivity: data.toolActivity,
    lastEventAt: data.lastEventTime, approvalPolicy: 'on-request' };
  await detector.refresh(input, now);
  assert.equal(detector.isApprovalNeeded(), true, 'a pending call outside recent history still detects approval');
  detector.reset();
  await detector.refresh({ ...input, approvalPolicy: 'never' }, now + 20000);
  assert.equal(captures, 1, 'automatic approval does not capture or notify');

  const finder = new SessionFinder(root);
  finder.currentThreadId = threadId;
  finder.currentSession = { path: file, sessionId: finder.currentThreadId };
  let checks = 0;
  finder.check = async () => { checks++; return finder.currentSession; };
  for (let i = 0; i < 20; i++) {
    fs.appendFileSync(file, record('event_msg', { type: 'agent_message', message: 'working' }));
    assert.equal(await finder.noteRolloutAppeared(file), false);
  }
  assert.equal(checks, 0, 'bound appends do not force process/SQLite resolution');
  finder.currentSession = null;
  assert.equal(await finder.noteRolloutAppeared(file), true);
  assert.equal(checks, 1, 'a known thread gaining its first rollout still resolves immediately');

  const quiet = Object.fromEntries(['approval-needed', 'turn-interrupted', 'limit-reached', 'turn-completed', 'turn-failed'].map(key => [key, false]));
  const calls = [];
  const notifier = new HudNotifier({ command: 'stub', runCommand: async (_, payload) => calls.push(JSON.parse(payload)) });
  const quota = { limit_id: 'codex', primary: { used_percent: 100, window_minutes: 300, resets_at: 2000000000 } };
  const quotaScope = rateLimitNotificationScope(root, quota);
  const context = { sessionId: 'one-session', cwd: root, quotaScope };
  notifier.observe(quiet, { ...context, turnId: 'turn-1' }, now);
  for (let i = 1; i <= 3; i++) notifier.observe({ ...quiet, 'limit-reached': true }, { ...context, turnId: `turn-${i}` }, now + i * 1000);
  assert.equal(calls.length, 1, 'turn changes do not reset account quota cooldown');
  notifier.observe({ ...quiet, 'limit-reached': true }, { ...context,
    quotaScope: rateLimitNotificationScope(root, { ...quota, primary: { ...quota.primary, resets_at: 2000018000 } }) }, now + 4000);
  assert.equal(calls.length, 2, 'a different quota window is an independent alert');
  notifier.observe({ ...quiet, 'turn-completed': true }, { ...context, turnId: 'one' }, now + 5000);
  notifier.observe({ ...quiet, 'turn-completed': true }, { ...context, turnId: 'two' }, now + 6000);
  assert.equal(calls.filter(call => call.event === 'turn-completed').length, 2);
  notifier.observe({ ...quiet, 'approval-needed': true }, { ...context, turnId: 'two', approvalId: 'a' }, now + 7000);
  notifier.observe({ ...quiet, 'approval-needed': true }, { ...context, turnId: 'two', approvalId: 'b' }, now + 8000);
  assert.equal(calls.filter(call => call.event === 'approval-needed').length, 2);

  const remaining = [{ id: 'unrelated', tmuxSession: 'other' }];
  assert.equal(selectedSession(remaining, 'removed'), undefined, 'removed explicit selection never targets another task');
  assert.equal(selectedSession(remaining, undefined), remaining[0], 'an initial unselected view can choose its first target');
  assert.equal(selectedSession(remaining, undefined, 'filtered-out'), remaining[0], 'a filter without an explicit selection can choose its first target');
  const clock = 2_000_000_000;
  const weekly = { limit_id: 'codex', rate_limit_reached_type: 'weekly',
    primary: { window_minutes: 300, used_percent: 20, resets_at: clock + 100 },
    secondary: { window_minutes: 10080, used_percent: 100, resets_at: clock + 3600 } };
  const rolled = { ...weekly, primary: { ...weekly.primary, resets_at: clock + 18100 } };
  const scope = limits => rateLimitNotificationScope(root, limits, clock * 1000);
  assert.equal(scope(weekly), scope(rolled), 'healthy window rollover cannot re-notify a weekly exhaustion');
  assert.notEqual(scope(weekly), scope({ ...weekly, secondary: { ...weekly.secondary, resets_at: clock + 604800 } }));
  assert.equal(rateLimitAlertKind(rolled, clock * 1000), 'reached');
  const reset = (clock + 3600) * 1000;
  assert.equal(rateLimitAlertKind(rolled, reset), null);
  const line = renderRateLimitLine({ rateLimits: rolled }, 110, reset, { includeBelowPressure: true });
  assert.match(line, /5h 80% left/);
  assert.doesNotMatch(line, /limit reached/);
  const credits = { ...rolled, rate_limit_reached_type: null, windowsRetained: true, credits: { has_credits: false } };
  assert.equal(rateLimitAlertKind(credits, clock * 1000), 'credits-exhausted');
  assert.equal(rateLimitAlertKind(credits, reset), null, 'the known spent window releases the retained credit warning');
  assert.equal(rateLimitAlertKind({ ...rolled, spend_control_reached: true }, reset), 'reached');
  assert.equal(scope({ ...weekly, spend_control_reached: true }), scope({ ...rolled, spend_control_reached: true }));
  const spend = { ...weekly, spend_control_reached: true };
  const expired = (clock + 3601) * 1000;
  assert.equal(rateLimitAlertKind(spend, expired), 'reached', 'an account spending limit has no window reset');
  const spendLine = observedAt => renderRateLimitLine({ rateLimits: spend, rateLimitsObservedAt: new Date(observedAt) }, 90, expired);
  assert.match(spendLine(clock * 1000), /spend limit reached.*awaiting refresh/);
  assert.doesNotMatch(spendLine(expired), /awaiting refresh|% left/);
  assert.equal(rateLimitAlertKind({ ...spend, spend_control_reached: false }, expired), null);
  console.log('test-review-state-boundaries: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
