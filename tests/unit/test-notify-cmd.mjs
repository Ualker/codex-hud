// The deliberately-failing runner below routes through logHudError; without
// this the test appends "spawn failed" stacks to the user's real hud.log and
// --doctor then presents them as diagnostics.
process.env.CODEX_HUD_LOG_FILE = 'off';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  HudNotifier,
  MIN_COMPLETED_TURN_MS,
  isCompletedTurnNotifiable,
} from '../../dist/notify.js';

const now = Date.parse('2026-08-20T12:00:00.000Z');
const context = {
  sessionId: '01a01d4f-41a9-76e1-bff2-984911a0d958',
  tmuxSession: 'codex-hud-prj-2a51592d-20260820115523-29120',
  cwd: '/Users/admin/Desktop/prj',
};

const quiet = {
  'approval-needed': false,
  'turn-interrupted': false,
  'limit-reached': false,
  'turn-completed': false,
  'turn-failed': false,
};

function recorder() {
  const calls = [];
  return {
    calls,
    run: async (command, payload) => {
      calls.push({ command, payload: JSON.parse(payload) });
    },
  };
}

{
  const { calls, run } = recorder();
  const notifier = new HudNotifier({ command: 'notify', runCommand: run });
  const pending = { ...quiet, 'limit-reached': undefined };
  assert.deepEqual(notifier.observe(pending, context, now), []);
  assert.deepEqual(notifier.observe({ ...pending, 'approval-needed': true }, context, now + 1), ['approval-needed']);
  const exhausted = { ...quiet, 'limit-reached': true };
  assert.deepEqual(notifier.observe(exhausted, context, now + 2), [], 'late historical quota only seeds');
  notifier.observe(quiet, context, now + 3);
  notifier.observe(pending, context, now + 4);
  assert.deepEqual(notifier.observe(exhausted, context, now + 5), ['limit-reached'], 'a real change still fires');
  notifier.reset();
  notifier.observe(pending, context, now + 6);
  assert.deepEqual(notifier.observe(exhausted, context, now + 7), [], 'rebind resets each baseline');
  assert.equal(calls.length, 2);
}

{
  // The first observation seeds the baseline silently: a HUD launched in
  // front of a session already waiting for approval must not page the user
  // about the screen they are looking at.
  const { calls, run } = recorder();
  const notifier = new HudNotifier({ command: 'notify', runCommand: run });
  assert.deepEqual(
    notifier.observe({ ...quiet, 'approval-needed': true }, context, now),
    [],
    'a pre-existing state is a baseline, not a transition'
  );
  assert.equal(calls.length, 0);

  // Clearing and tripping again is a transition and fires.
  notifier.observe(quiet, context, now + 1000);
  const fired = notifier.observe(
    { ...quiet, 'approval-needed': true },
    context,
    now + 2000
  );
  assert.deepEqual(fired, ['approval-needed']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'notify');
  assert.deepEqual(calls[0].payload, {
    event: 'approval-needed',
    sessionId: context.sessionId,
    tmuxSession: context.tmuxSession,
    cwd: context.cwd,
    at: new Date(now + 2000).toISOString(),
  });

  // A sustained state is one event, not one per render tick.
  notifier.observe({ ...quiet, 'approval-needed': true }, context, now + 3000);
  assert.equal(calls.length, 1, 'no refire while the state holds');

  // Flapping inside the cooldown stays silent; past it, a new edge fires.
  notifier.observe(quiet, context, now + 4000);
  notifier.observe({ ...quiet, 'approval-needed': true }, context, now + 5000);
  assert.equal(calls.length, 1, 'a flap within the cooldown is absorbed');
  notifier.observe(quiet, context, now + 6 * 60_000);
  notifier.observe(
    { ...quiet, 'approval-needed': true },
    context,
    now + 7 * 60_000
  );
  assert.equal(calls.length, 2, 'a fresh edge past the cooldown fires again');
}

{
  // Rebinding hands the detectors a different session; the switch itself must
  // not read as a transition.
  const { calls, run } = recorder();
  const notifier = new HudNotifier({ command: 'notify', runCommand: run });
  notifier.observe(quiet, context, now);
  notifier.reset();
  notifier.observe({ ...quiet, 'turn-interrupted': true }, context, now + 1000);
  assert.equal(calls.length, 0, 'the first post-rebind observation reseeds');
  notifier.observe(quiet, context, now + 2000);
  const fired = notifier.observe(
    { ...quiet, 'turn-interrupted': true },
    context,
    now + 3000
  );
  assert.deepEqual(fired, ['turn-interrupted']);
}

{
  // Unconfigured means inert: no command, no calls, no errors.
  const { calls, run } = recorder();
  const notifier = new HudNotifier({ command: undefined, runCommand: run });
  notifier.observe(quiet, context, now);
  notifier.observe({ ...quiet, 'limit-reached': true }, context, now + 1000);
  assert.equal(calls.length, 0);
}

{
  // Two states tripping in one observation are two events.
  const { calls, run } = recorder();
  const notifier = new HudNotifier({ command: 'notify', runCommand: run });
  notifier.observe(quiet, context, now);
  const fired = notifier.observe(
    { ...quiet, 'approval-needed': true, 'limit-reached': true },
    context,
    now + 1000
  );
  assert.deepEqual(fired, ['approval-needed', 'limit-reached']);
  assert.equal(calls.length, 2);
}

{
  // The completed-turn predicate: only a genuinely long turn, seen at idle.
  assert.equal(isCompletedTurnNotifiable('idle', MIN_COMPLETED_TURN_MS), true);
  assert.equal(
    isCompletedTurnNotifiable('idle', MIN_COMPLETED_TURN_MS - 1),
    false,
    'short turns end with the user already watching'
  );
  assert.equal(isCompletedTurnNotifiable('thinking', 300_000), false);
  assert.equal(
    isCompletedTurnNotifiable('exited', 300_000),
    false,
    'a completion with Codex gone pages nobody'
  );
  assert.equal(isCompletedTurnNotifiable('idle', undefined), false);
  assert.equal(
    isCompletedTurnNotifiable('failed', 976_568),
    false,
    'a turn the provider ended on an error is not a completion (2026-08-31: three such pages)'
  );
  assert.equal(isCompletedTurnNotifiable('idle', Number.NaN), false);
  assert.equal(isCompletedTurnNotifiable(undefined, 300_000), false);
}

{
  // turn-completed rides the same edge machinery and carries the turn's wall
  // time; other events never gain that field even when the context has it.
  const { calls, run } = recorder();
  const notifier = new HudNotifier({ command: 'notify', runCommand: run });
  const withDuration = { ...context, lastTurnDurationMs: 312_456.7 };
  notifier.observe(quiet, withDuration, now);
  const fired = notifier.observe(
    { ...quiet, 'turn-completed': true },
    withDuration,
    now + 1000
  );
  assert.deepEqual(fired, ['turn-completed']);
  assert.deepEqual(calls[0].payload, {
    event: 'turn-completed',
    sessionId: context.sessionId,
    tmuxSession: context.tmuxSession,
    cwd: context.cwd,
    at: new Date(now + 1000).toISOString(),
    turnDurationMs: 312457,
  });

  // The state holds while the session sits idle; no refire per tick.
  notifier.observe({ ...quiet, 'turn-completed': true }, withDuration, now + 2000);
  assert.equal(calls.length, 1);

  // The next long turn is a fresh edge once past the cooldown.
  notifier.observe(quiet, withDuration, now + 6 * 60_000);
  notifier.observe(
    { ...quiet, 'turn-completed': true },
    withDuration,
    now + 7 * 60_000
  );
  assert.equal(calls.length, 2);

  // An approval edge with a duration in context stays duration-free.
  notifier.observe(quiet, withDuration, now + 8 * 60_000);
  notifier.observe(
    { ...quiet, 'approval-needed': true },
    withDuration,
    now + 9 * 60_000
  );
  assert.equal(calls[2].payload.event, 'approval-needed');
  assert.equal('turnDurationMs' in calls[2].payload, false);
}

{
  // Two distinct >=3m turns without turnId within the 5-minute cooldown must
  // NOT collapse to the same scope; a flap on the SAME turn within cooldown
  // stays absorbed.
  const { calls, run } = recorder();
  const notifier = new HudNotifier({ command: 'notify', runCommand: run });
  notifier.observe(quiet, context, now);
  const turn1 = {
    ...context,
    lastTurnDurationMs: 190_000,
    turnStartedAtMs: now - 190_000,
    turnCompletedAtMs: now + 1000,
  };
  assert.deepEqual(
    notifier.observe({ ...quiet, 'turn-completed': true }, turn1, now + 1000),
    ['turn-completed']
  );
  // Flap on the same turn (no new timestamps) within cooldown must stay absorbed.
  notifier.observe(quiet, { ...context, turnStartedAtMs: turn1.turnStartedAtMs }, now + 10_000);
  assert.deepEqual(
    notifier.observe({ ...quiet, 'turn-completed': true }, turn1, now + 15_000),
    [],
    'a flap of the same turn within cooldown is absorbed'
  );
  // Second distinct >=3m turn finishes 3m30s later (inside the 5m cooldown window).
  const turn2Start = now + 20_000;
  const turn2End = turn2Start + 190_000;
  notifier.observe(quiet, { ...context, turnStartedAtMs: turn2Start }, turn2Start);
  assert.deepEqual(
    notifier.observe(
      { ...quiet, 'turn-completed': true },
      { ...context, lastTurnDurationMs: 190_000, turnStartedAtMs: turn2Start, turnCompletedAtMs: turn2End },
      turn2End
    ),
    ['turn-completed'],
    'second distinct >=3m turn without turnId within 5 minutes still fires'
  );
  assert.equal(calls.length, 2);
}

{
  // A failing command is logged, never thrown into the render loop.
  const notifier = new HudNotifier({
    command: 'notify',
    runCommand: async () => {
      throw new Error('spawn failed');
    },
  });
  notifier.observe(quiet, context, now);
  assert.doesNotThrow(() =>
    notifier.observe({ ...quiet, 'approval-needed': true }, context, now + 1000)
  );
}

{
  // turn-failed: Codex's own verdict on the turn rides along with the wall
  // time the failure cost, so a bridge can say "usage limit after 16m17s".
  const { calls, run } = recorder();
  const notifier = new HudNotifier({ command: 'notify', runCommand: run });
  const failedContext = {
    ...context,
    lastTurnDurationMs: 976_568,
    lastTurnError: { code: 'usage_limit_exceeded', message: "You've hit your usage limit." },
  };
  notifier.observe(quiet, failedContext, now);
  const fired = notifier.observe(
    { ...quiet, 'turn-failed': true },
    failedContext,
    now + 1000
  );
  assert.deepEqual(fired, ['turn-failed']);
  assert.deepEqual(calls[0].payload, {
    event: 'turn-failed',
    sessionId: context.sessionId,
    tmuxSession: context.tmuxSession,
    cwd: context.cwd,
    at: new Date(now + 1000).toISOString(),
    turnDurationMs: 976568,
    error: { code: 'usage_limit_exceeded', message: "You've hit your usage limit." },
  });
  // Other events never gain the error field even when the context has it.
  notifier.observe(quiet, failedContext, now + 6 * 60_000);
  notifier.observe({ ...quiet, 'limit-reached': true }, failedContext, now + 7 * 60_000);
  assert.equal(calls[1].payload.event, 'limit-reached');
  assert.equal('error' in calls[1].payload, false);
  assert.equal('turnDurationMs' in calls[1].payload, false);
}

// ---- the real shell path ---------------------------------------------------
// The default runner feeds the JSON on stdin and in the environment; prove
// both with an actual /bin/sh command.
{
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-notify-'));
  const outFile = path.join(tempDir, 'event.json');
  try {
    const notifier = new HudNotifier({
      command: `cat > ${outFile}; printf '%s' "$CODEX_HUD_EVENT" > ${outFile}.name`,
    });
    notifier.observe(quiet, context, now);
    notifier.observe({ ...quiet, 'limit-reached': true }, context, now + 1000);
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(`${outFile}.name`) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const stdinPayload = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(stdinPayload.event, 'limit-reached');
    assert.equal(stdinPayload.cwd, context.cwd);
    assert.equal(
      fs.readFileSync(`${outFile}.name`, 'utf8'),
      'limit-reached',
      'the bare event name rides in CODEX_HUD_EVENT'
    );
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

console.log('test-notify-cmd: PASS');
