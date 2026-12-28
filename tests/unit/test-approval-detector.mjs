import assert from 'node:assert/strict';
import { HudNotifier } from '../../dist/notify.js';

import {
  ApprovalDetector,
  containsApprovalPrompt,
  isApprovalProbeCandidate,
} from '../../dist/collectors/approval-detector.js';

const now = Date.parse('2026-08-14T04:00:00.000Z');
const ago = (ms) => new Date(now - ms);

const stalled = {
  turnActivity: {
    phase: 'running-tool',
    since: ago(60_000),
    lastActivityAt: ago(12_000),
  },
  toolActivity: {
    totalCalls: 1,
    callsByType: { exec_command: 1 },
    lastUpdateTime: ago(12_000),
    recentCalls: [
      {
        id: 'call-1',
        name: 'exec_command',
        status: 'running',
        timestamp: ago(12_000),
      },
    ],
  },
  lastEventAt: ago(12_000),
  approvalPolicy: 'on-request',
};

assert.equal(
  isApprovalProbeCandidate(stalled, now, 5_000),
  true,
  'a silent, suspended running call is eligible for a pane probe'
);
assert.equal(
  isApprovalProbeCandidate(
    { ...stalled, lastEventAt: ago(1000) },
    now,
    5_000
  ),
  false,
  'fresh rollout output is not stalled'
);
assert.equal(
  isApprovalProbeCandidate(
    { ...stalled, approvalPolicy: 'never' },
    now,
    5_000
  ),
  false,
  'an explicitly non-interactive session does not pay for pane capture'
);

const commandApproval = [
  'Would you like to run the following command?',
  '',
  '$ npm test',
  '',
  '> 1. Yes, proceed',
  '  2. No, continue without running it',
  '',
  'Enter to confirm   Esc to cancel',
].join('\n');
assert.equal(containsApprovalPrompt(commandApproval), true);
const transcript = [
  'I saw "Would you like to run the following command?" in the documentation.',
  'Yes, tests start at 3.',
  'No changes since noon.',
  '• Working (25s · esc to interrupt)',
].join('\n');
assert.equal(containsApprovalPrompt(transcript), false, 'prose is not an interactive approval');
assert.equal(containsApprovalPrompt(commandApproval + '\n' + transcript), false,
  'an old complete example above a working turn is no longer actionable');
assert.equal(containsApprovalPrompt('Would you like to run the following command?\nYes, tests start at 3.\nNo changes since noon.'), false);
assert.equal(containsApprovalPrompt('Would you like to grant these permissions?\nEnter to confirm   Esc to cancel'), true);
assert.equal(containsApprovalPrompt('Would you like to make the following edits?\n  1. Yes\n› 2. No'), true);
assert.equal(containsApprovalPrompt('Calendar needs your approval.\n› Yes, allow\n  No, decline'), true);
assert.equal(containsApprovalPrompt('Approval needed in Birch [reviewer]\nAnother message\n/agent to switch threads'), false);
assert.equal(containsApprovalPrompt('Approval needed in Birch [reviewer]\n/agent to switch threads\n• Working'), false);
assert.equal(containsApprovalPrompt('Would you like to run the following command?\n• Working\nEnter to confirm   Esc to cancel'), false);
assert.equal(containsApprovalPrompt(commandApproval + '\n• Working\nEnter to confirm   Esc to cancel'), false,
  'the footer of another menu does not reactivate old approvals');
const bordered = '\x1b[32m╭──────╮\n' + commandApproval.split('\n').map(line => '│ ' + line + ' │').join('\n')
  + '\n╰──────╯\x1b[0m';
assert.equal(containsApprovalPrompt(bordered), true, 'ANSI color and box drawing do not hide the interactive block');
assert.equal(containsApprovalPrompt(commandApproval + '\n  ? for shortcuts'), true);
assert.equal(containsApprovalPrompt(commandApproval + '\n✦ GPT   ! Waiting\nCTX 42% used\nTurn 10s'), true);
assert.equal(containsApprovalPrompt('Would you like to grant these permissions?\nYes, proceed (y)\nNo, decline (esc)'), true);
assert.equal(containsApprovalPrompt('Would you like to grant these permissions?\n[Enter] to confirm\n[Esc] to cancel'), true);
assert.equal(containsApprovalPrompt(commandApproval + '\n• Working\nCTX 42% used'), false);
assert.equal(
  containsApprovalPrompt('Would you like to run the following command?'),
  false,
  'a phrase in transcript text is not enough without interactive controls'
);
assert.equal(
  containsApprovalPrompt(
    'Approval needed in Birch [reviewer]\n    /agent to switch threads'
  ),
  true,
  'pending subagent approvals use their own paired UI marker'
);
assert.equal(
  containsApprovalPrompt(
    'Do you want to approve network access to "example.com"?\n' +
      '> Yes, just this once\n  No, and block this host in the future'
  ),
  true
);

let captures = 0;
let paneText = commandApproval;
const detector = new ApprovalDetector({
  mainPane: '%7',
  stallMs: 5_000,
  probeIntervalMs: 10_000,
  capturePane: async (pane) => {
    captures++;
    assert.equal(pane, '%7');
    return paneText;
  },
});

assert.equal(await detector.refresh(stalled, now), true, 'first match changes state');
assert.equal(detector.isApprovalNeeded(), true);
assert.equal(captures, 1);

assert.equal(
  await detector.refresh(stalled, now + 1000),
  false,
  'the low-frequency gate does not report another change'
);
assert.equal(captures, 1, 'and does not capture again inside the interval');

paneText = 'ordinary Codex transcript';
assert.equal(await detector.refresh(stalled, now + 10_000), true);
assert.equal(detector.isApprovalNeeded(), false, 'a current non-prompt pane clears the state');
assert.equal(captures, 2);

await detector.refresh(stalled, now + 20_000);
assert.equal(detector.isApprovalNeeded(), false);
assert.equal(captures, 3);
assert.equal(
  await detector.refresh(
    {
      ...stalled,
      turnActivity: { ...stalled.turnActivity, phase: 'thinking' },
    },
    now + 20_001
  ),
  false,
  'leaving the structural candidate remains cleared without a pane probe'
);
assert.equal(captures, 3);

let resolveCapture;
const delayedDetector = new ApprovalDetector({
  mainPane: '%8',
  stallMs: 5_000,
  probeIntervalMs: 10_000,
  capturePane: () =>
    new Promise((resolve) => {
      resolveCapture = resolve;
    }),
});
const delayedRefresh = delayedDetector.refresh(stalled, now);
delayedDetector.reset();
resolveCapture(commandApproval);
assert.equal(
  await delayedRefresh,
  false,
  'an in-flight capture from a reset session cannot change the new session'
);
assert.equal(delayedDetector.isApprovalNeeded(), false);

let resolveResolvedCallCapture;
const resolvedCallDetector = new ApprovalDetector({
  mainPane: '%9',
  stallMs: 5_000,
  probeIntervalMs: 10_000,
  capturePane: () =>
    new Promise((resolve) => {
      resolveResolvedCallCapture = resolve;
    }),
});
const resolvedCallRefresh = resolvedCallDetector.refresh(stalled, now);
await resolvedCallDetector.refresh(
  {
    ...stalled,
    turnActivity: { ...stalled.turnActivity, phase: 'idle' },
  },
  now + 1
);
resolveResolvedCallCapture(commandApproval);
assert.equal(
  await resolvedCallRefresh,
  false,
  'a tool completion invalidates a pane capture that was already running'
);
assert.equal(resolvedCallDetector.isApprovalNeeded(), false);

// Exercise detector identities through the real notification cooldown.
let identityScreen = commandApproval;
const identityDetector = new ApprovalDetector({ mainPane: '%10', probeIntervalMs: 0,
  capturePane: async () => identityScreen });
const notifier = new HudNotifier({ command: 'fixture', runCommand: async () => {} });
const observe = time => notifier.observe({
  'approval-needed': identityDetector.isApprovalNeeded(), 'turn-interrupted': false,
  'limit-reached': false, 'turn-completed': false, 'turn-failed': false,
}, { sessionId: 'fixture', turnId: 'same-turn', cwd: '/fixture', approvalId: identityDetector.getApprovalId() }, time);
observe(now);
await identityDetector.refresh(stalled, now);
const firstIdentity = identityDetector.getApprovalId();
assert.deepEqual(observe(now + 1), ['approval-needed']);
identityScreen = 'ordinary transcript before the prompt\n' + commandApproval.replace('> 1.', '  1.');
assert.equal(await identityDetector.refresh(stalled, now + 2), false);
assert.equal(identityDetector.getApprovalId(), firstIdentity, 'cursor and preceding transcript are not approval identity');
identityScreen = commandApproval.replace('> 1. Yes, proceed', '› 1. Yes, proceed\n     and remember this choice');
assert.equal(await identityDetector.refresh(stalled, now + 2), false, 'wrapped option labels are not command text');
assert.deepEqual(observe(now + 2), []);
identityScreen = 'ordinary transcript';
await identityDetector.refresh(stalled, now + 3);
observe(now + 3);
identityScreen = commandApproval;
await identityDetector.refresh(stalled, now + 4);
assert.deepEqual(observe(now + 4), [], 'a reappearing identical prompt retains its cooldown');
await identityDetector.refresh({ ...stalled, turnActivity: { ...stalled.turnActivity, phase: 'thinking' } }, now + 5);
observe(now + 5);
await identityDetector.refresh(stalled, now + 6);
assert.deepEqual(observe(now + 6), [], 'a structural candidate flap also retains cooldown');
identityScreen = commandApproval.replace('$ npm test', '$ npm run build');
await identityDetector.refresh(stalled, now + 7);
assert.notEqual(identityDetector.getApprovalId(), firstIdentity);
assert.deepEqual(observe(now + 7), ['approval-needed'], 'a changed prompt can notify in the same turn');
identityScreen = commandApproval + '\n' + identityScreen;
assert.equal(await identityDetector.refresh(stalled, now + 7), false,
  'the earlier example must not mask the current command or change its identity');
await identityDetector.refresh({ ...stalled, toolActivity: { ...stalled.toolActivity,
  recentCalls: stalled.toolActivity.recentCalls.map(call => ({ ...call, id: 'call-2' })) } }, now + 8);
assert.deepEqual(observe(now + 8), ['approval-needed'], 'a different call can notify with the same prompt');
identityDetector.reset();
assert.equal(identityDetector.getApprovalId(), undefined, 'rebind discards the previous session identity');

identityScreen = transcript + '\n' + commandApproval;
await identityDetector.refresh(stalled, now + 10);
const activeCommand = identityDetector.getApprovalId();
identityScreen = transcript + '\n' + commandApproval.replace('$ npm test', '$ npm run build');
assert.equal(await identityDetector.refresh(stalled, now + 11), true);
assert.notEqual(identityDetector.getApprovalId(), activeCommand, 'only the latest interactive prompt identifies an approval');

// Count only observed waits. A reused turn ID has a new start timestamp.
const timed = new ApprovalDetector({ mainPane: '%10', stallMs: 0, probeIntervalMs: 0,
  capturePane: async () => commandApproval });
const turn = { ...stalled.turnActivity, turnId: 'again', turnStartedAtMs: now - 20_000 };
assert.equal(timed.observedWaitMs(turn, now), undefined);
await timed.refresh({ ...stalled, turnActivity: turn }, now);
assert.equal(timed.observedWaitMs(turn, now + 500), 500);
const done = { ...turn, phase: 'idle', lastActivityAt: new Date(now + 800) };
await timed.refresh({ ...stalled, turnActivity: done }, now + 1500);
assert.equal(timed.observedWaitMs(done, now + 2000), 800, 'never count past the end of the turn');
const again = { ...turn, turnStartedAtMs: now + 3000 };
assert.equal(timed.observedWaitMs(again, now + 4000), undefined);
await timed.refresh({ ...stalled, turnActivity: again }, now + 5000);
assert.equal(timed.observedWaitMs(again, now + 5100), 100);
timed.reset();
assert.equal(timed.observedWaitMs(again, now + 5200), undefined);

console.log('test-approval-detector: PASS');
