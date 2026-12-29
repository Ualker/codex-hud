import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RolloutParser } from '../../dist/collectors/rollout.js';
import { isCompletedTurnNotifiable } from '../../dist/notify.js';

const tempRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), 'codex-hud-bounded-read-')
);

function rolloutPath(name) {
  return path.join(tempRoot, `rollout-2026-08-12T00-00-00-${name}.jsonl`);
}

const sessionMeta = (id) => ({
  timestamp: '2026-08-12T00:00:00.000Z',
  type: 'session_meta',
  payload: {
    id,
    timestamp: '2026-08-12T00:00:00.000Z',
    cwd: '/tmp/bounded-read',
    originator: 'codex-tui',
    cli_version: '0.147.0',
    source: 'cli',
  },
});

const tokenCount = (total) => ({
  timestamp: '2026-08-12T02:00:00.000Z',
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: {
      model_context_window: 258400,
      last_token_usage: { total_tokens: total },
      total_token_usage: { total_tokens: total * 3 },
    },
  },
});

const turnContext = ({
  approval = 'never',
  sandbox = 'danger-full-access',
  model = 'gpt-5.6-sol',
  effort = 'max',
  nestedEffort = 'low',
  instructions,
} = {}) => ({
  timestamp: '2026-08-12T01:30:00.000Z',
  type: 'turn_context',
  payload: {
    approval_policy: approval,
    sandbox_policy: { type: sandbox },
    model,
    effort,
    collaboration_mode: {
      settings: {
        model,
        reasoning_effort: nestedEffort,
        ...(instructions ? { developer_instructions: instructions } : {}),
      },
    },
  },
});

const updatePlan = (statuses) => ({
  timestamp: '2026-08-12T01:31:00.000Z',
  type: 'response_item',
  payload: {
    type: 'custom_tool_call',
    call_id: 'middle-plan',
    name: 'exec',
    input: `const r = await tools.update_plan({plan:${JSON.stringify(
      statuses.map((status, index) => ({ step: `step ${index + 1}`, status }))
    )}}); text(r);`,
  },
});

/** A record big enough to push the file past the head+tail budget quickly. */
const filler = (index) => ({
  timestamp: '2026-08-12T01:00:00.000Z',
  type: 'response_item',
  payload: {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: `${index}:${'x'.repeat(64 * 1024)}` }],
  },
});

function write(file, records) {
  fs.writeFileSync(
    file,
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8'
  );
}

try {
  // Reload after a single large tool result has pushed the start of this
  // turn outside the tail. Compare with a HUD that stayed attached.
  const longTurn = rolloutPath('large-turn');
  const start = Date.parse('2026-08-12T00:00:00Z');
  const at = (seconds, type, payload) => ({
    timestamp: new Date(start + seconds * 1000).toISOString(), type, payload,
  });
  const warm = new RolloutParser(10);
  const cold = new RolloutParser(10);
  for (const parser of [warm, cold]) parser.setRolloutPath(longTurn);
  write(longTurn, [
    sessionMeta('large-turn'), filler(0), filler(1),
    at(0, 'event_msg', { type: 'task_started', turn_id: 'long', model_context_window: 128000 }),
  ]);
  await warm.parse();
  const append = record => fs.appendFileSync(longTurn, JSON.stringify(record) + '\n');
  append(at(150, 'response_item', { type: 'function_call_output', call_id: 'large', output: 'x'.repeat(2_400_000) }));
  append(at(155, 'event_msg', { type: 'token_count', info: { last_token_usage: { total_tokens: 12000 } } }));
  const running = await cold.parse();
  assert.equal(running.partialHistory, true);
  assert.equal(running.tokenUsage.model_context_window, 128000);
  assert.equal(running.turnActivity.phase, 'thinking');
  assert.deepEqual(running.turnActivity, (await warm.parse()).turnActivity);
  append(at(190, 'event_msg', { type: 'task_complete', turn_id: 'other' }));
  append(at(210, 'event_msg', { type: 'task_complete', turn_id: 'long' }));
  const completed = (await cold.parse()).turnActivity;
  assert.deepEqual(completed, (await warm.parse()).turnActivity);
  assert.equal(completed.lastTurnDurationMs, 210000);
  assert.equal(isCompletedTurnNotifiable(completed.phase, completed.lastTurnDurationMs), true);
  // Terminal events themselves may also be outside the tail on a later reload.
  for (const [payload, expected] of [
    [{ type: 'task_complete', turn_id: 'long', error: { message: 'over quota', codex_error_info: 'limit' } }, 'failed'],
    [{ type: 'turn_aborted', turn_id: 'long' }, 'aborted'],
  ]) {
    append(at(220, 'event_msg', payload));
    append(at(225, 'response_item', { type: 'function_call_output', call_id: 'late', output: 'x'.repeat(2_400_000) }));
    append(at(230, 'event_msg', { type: 'token_count', info: { last_token_usage: { total_tokens: 12345 } } }));
    const reload = new RolloutParser(10);
    reload.setRolloutPath(longTurn);
    const recovered = await reload.parse();
    assert.equal(recovered.turnActivity.phase, expected);
    if (expected === 'failed') assert.deepEqual(recovered.turnActivity.lastTurnError, { code: 'limit', message: 'over quota' });
    assert.equal(recovered.toolActivity.runningCalls.length, 0);
  }

  // A quota-only token_count can be the last entry after megabytes of tool output.
  // Compare the same log before and after reopening, including a later window change.
  const quotaOnly = rolloutPath('quota-only-tail');
  const attached = new RolloutParser();
  attached.setRolloutPath(quotaOnly);
  const latestUsage = tokenCount(25000);
  const quotaWindow = { used_percent: 100, window_minutes: 300, resets_at: start / 1000 + 18000 };
  latestUsage.payload.rate_limits = { limit_id: 'codex', primary: quotaWindow, secondary: null };
  const sparseMeta = sessionMeta('quota-only-tail');
  sparseMeta.payload.thread_source = 'tui_side_chat';
  delete sparseMeta.payload.timestamp;
  write(quotaOnly, [sparseMeta, tokenCount(10), filler(0), filler(1), latestUsage,
    at(2, 'event_msg', { type: 'task_started', model_context_window: 100000, turn_id: 'new' })]);
  await attached.parse();
  const quota = { limit_id: 'premium', primary: null, secondary: null, credits: { has_credits: false } };
  fs.appendFileSync(quotaOnly, [filler(5), at(3, 'response_item', { type: 'function_call_output',
    output: 'x'.repeat(5 * 1024 * 1024), call_id: 'large' }),
    at(4, 'event_msg', { type: 'token_count', info: null, rate_limits: quota })]
    .map(row => JSON.stringify(row) + '\n').join(''));
  let liveUsage;
  do { liveUsage = await attached.parse(); } while (liveUsage.hasMore);
  const reopened = new RolloutParser();
  reopened.setRolloutPath(quotaOnly);
  const reopenedUsage = await reopened.parse();
  assert.equal(reopenedUsage.partialHistory, true);
  assert.equal(liveUsage.session.auxiliary, 'tui_side_chat');
  assert.equal(reopenedUsage.session.auxiliary, 'tui_side_chat', 'a bounded replay preserves the first thread role');
  assert.deepEqual(reopenedUsage.session.startTime, new Date(sparseMeta.timestamp));
  assert.deepEqual(reopenedUsage.session.startTime, liveUsage.session.startTime);
  assert.equal(reopenedUsage.tokenUsage?.last_token_usage?.total_tokens, 25000);
  assert.equal(reopenedUsage.tokenUsage?.model_context_window, 100000);
  assert.deepEqual(reopenedUsage.tokenUsage, liveUsage.tokenUsage);
  assert.deepEqual(reopenedUsage.rateLimits?.primary, { ...quotaWindow, windowObservedAtMs: Date.parse(latestUsage.timestamp) });
  assert.deepEqual(reopenedUsage.rateLimits, liveUsage.rateLimits);
  assert.deepEqual(reopenedUsage.rateLimitsAt, liveUsage.rateLimitsAt);

  // The tail can supply a complete usage tuple but just one of two windows.
  const weekly = { used_percent: 62, window_minutes: 10080, resets_at: start / 1000 + 604800 };
  const partial = tokenCount(28000);
  partial.timestamp = new Date(start + 3 * 3600_000).toISOString();
  partial.payload.rate_limits = { limit_id: 'codex', primary: null, secondary: weekly };
  fs.appendFileSync(quotaOnly, JSON.stringify(partial) + '\n');
  const livePartial = await attached.parse();
  const reopenedPartial = await reopened.fullParse();
  assert.deepEqual(reopenedPartial.rateLimits, livePartial.rateLimits);
  assert.deepEqual(reopenedPartial.rateLimits.primary, reopenedUsage.rateLimits.primary);
  assert.deepEqual(reopenedPartial.rateLimits.secondary, weekly);
  assert.equal(reopenedPartial.rateLimits.windowsRetained, undefined);
  assert.deepEqual(reopenedPartial.rateLimitsAt, new Date(partial.timestamp));

  // Re-serialized JSONL can contain spaces or tabs around colons. Its
  // runtime state, plan and failure verdict must survive a bounded reopen.
  const spacedFile = rolloutPath('spaced-history');
  const spaced = [
    sessionMeta('spaced-history'), filler(0), filler(1),
    at(1, 'event_msg', { type: 'task_started', turn_id: 'new' }),
    turnContext({ model: 'spaced-model', effort: 'high' }),
    at(2, 'event_msg', { type: 'thread_settings_applied', thread_settings: { sandbox_mode: 'read-only', service_tier: 'fast' } }),
    at(3, 'response_item', { type: 'configuration_update', reasoning: { effort: 'medium' } }),
    at(4, 'event_msg', { type: 'plan_update', turn_id: 'new', plan: [{ step: 'current', status: 'pending' }] }),
    at(5, 'event_msg', { type: 'plan_update', turn_id: 'other', plan: [{ step: 'old', status: 'completed' }] }),
    at(6, 'event_msg', { type: 'task_complete', turn_id: 'new', error: { detail: 'unrecognized error shape' } }),
    at(7, 'compacted', {}),
  ];
  fs.writeFileSync(spacedFile, spaced.map(row => JSON.stringify(row).replaceAll('":', '" \t: ') + '\n').join(''));
  const liveSpaced = new RolloutParser();
  liveSpaced.setRolloutPath(spacedFile);
  await liveSpaced.parse();
  const trailingOutput = at(8, 'response_item', { type: 'function_call_output', call_id: 'pad', output: 'x'.repeat(2400000) });
  fs.appendFileSync(spacedFile, [trailingOutput, tokenCount(48000)].map(row => JSON.stringify(row) + '\n').join(''));
  const warmSpaced = await liveSpaced.parse();
  const coldSpaced = await liveSpaced.fullParse();
  assert.equal(coldSpaced.partialHistory, true);
  assert.equal(coldSpaced.runtimeStateComplete, true);
  assert.equal(coldSpaced.session.model, 'spaced-model');
  assert.equal(coldSpaced.session.reasoningEffort, 'medium');
  assert.equal(coldSpaced.session.sandboxMode, 'read-only');
  assert.equal(coldSpaced.session.serviceTier, 'fast');
  assert.equal(coldSpaced.compactCount, 1);
  assert.equal(coldSpaced.planProgress.steps[0].step, 'current');
  assert.equal(coldSpaced.turnActivity.phase, 'failed');
  for (const key of ['session', 'planProgress', 'turnActivity', 'protocolHealth']) {
    assert.deepEqual(coldSpaced[key], warmSpaced[key], key);
  }

  // Complete usage at EOF does not replace an earlier quota. Exercise both
  // locations the bounded reader recovers: the head and the skipped middle.
  for (const inMiddle of [false, true]) {
    const file = rolloutPath(`usage-only-tail-${inMiddle}`);
    const observed = at(5, 'event_msg', { type: 'rate_limit', rate_limits: {
      limit_id: 'codex', primary: quotaWindow, rate_limit_reached_type: 'five_hour',
    } });
    write(file, [sessionMeta('usage-only-tail'), ...(inMiddle ? [filler(0), filler(1)] : []), observed]);
    const live = new RolloutParser();
    live.setRolloutPath(file);
    await live.parse();
    const output = at(6, 'response_item', { type: 'function_call_output', call_id: 'large', output: 'x'.repeat(3_325_000) });
    fs.appendFileSync(file, [output, tokenCount(54321)].map(row => JSON.stringify(row) + '\n').join(''));
    const expected = await live.parse();
    const reload = new RolloutParser();
    reload.setRolloutPath(file);
    const actual = await reload.parse();
    assert.equal(actual.partialHistory, true);
    assert.equal(expected.rateLimits.rate_limit_reached_type, 'five_hour');
    assert.deepEqual(actual.rateLimits, expected.rateLimits);
    assert.deepEqual(actual.rateLimitsAt, new Date(observed.timestamp));
    assert.deepEqual(actual.tokenUsage, expected.tokenUsage);
    assert.equal(actual.tokenUsage.last_token_usage.total_tokens, 54321);
  }

  // ---- a large rollout reads a bounded head and tail -----------------------
  const big = rolloutPath('019f1111-a111-7111-8111-111111111111');
  const midCalls = [];
  for (let i = 0; i < 4; i++) {
    midCalls.push({
      timestamp: '2026-08-12T01:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: `mid-${i}`,
        name: 'read_file',
        arguments: '{}',
      },
    });
    midCalls.push(filler(i));
  }
  write(big, [
    sessionMeta('019f1111-a111-7111-8111-111111111111'),
    ...midCalls,
    turnContext(),
    {
      timestamp: '2026-08-12T01:30:30.000Z',
      type: 'compacted',
      payload: {},
    },
    updatePlan(['completed', 'in_progress', 'pending']),
    {
      timestamp: '2026-08-12T01:31:01.000Z',
      type: 'response_item',
      payload: { type: 'custom_tool_call_output', call_id: 'middle-plan', output: 'Script completed' },
    },
    // 40 fillers ≈ 2.6MB, comfortably past the 64KB head + 2MB tail budget.
    ...Array.from({ length: 40 }, (_, i) => filler(100 + i)),
    {
      timestamp: '2026-08-12T02:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'tail-1',
        name: 'exec_command',
        arguments: JSON.stringify({ command: ['rg', 'pattern'] }),
      },
    },
    tokenCount(154940),
    {
      timestamp: '2026-08-12T02:00:01.000Z',
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        turn_id: 'turn-1',
        completed_at: '2026-08-12T02:00:01.000Z',
      },
    },
  ]);
  assert.ok(
    fs.statSync(big).size > 2 * 1024 * 1024,
    'the fixture must exceed the bounded-read budget'
  );

  const parser = new RolloutParser(10);
  parser.setRolloutPath(big);
  const result = await parser.parse();

  assert.equal(result.partialHistory, true, 'a bounded read is reported as such');
  assert.equal(
    result.session?.id,
    '019f1111-a111-7111-8111-111111111111',
    'session_meta is recovered from the head even though the middle is skipped'
  );
  assert.deepEqual(
    {
      model: result.session?.model,
      reasoningEffort: result.session?.reasoningEffort,
      approvalPolicy: result.session?.approvalPolicy,
      sandboxMode: result.session?.sandboxMode,
    },
    {
      model: 'gpt-5.6-sol',
      reasoningEffort: 'max',
      approvalPolicy: 'never',
      sandboxMode: 'danger-full-access',
    },
    'skipped-middle turn_context state is recovered without replaying tools'
  );
  assert.equal(
    result.compactCount,
    1,
    'skipped-middle compactions remain an accurate lower-bound component'
  );
  assert.equal(result.planProgress?.completedSteps, 1);
  assert.equal(result.planProgress?.totalSteps, 3);
  assert.equal(
    result.tokenUsage?.last_token_usage?.total_tokens,
    154940,
    'context capacity comes from the tail'
  );
  assert.equal(result.turnActivity?.phase, 'idle');
  assert.equal(
    result.protocolHealth.malformedLines,
    0,
    'the tail read aligns to a line start instead of parsing a leading fragment'
  );

  // Head records other than session_meta must NOT be replayed: a function_call
  // whose completion fell in the skipped middle would stay "running" forever
  // and pin the turn phase.
  assert.equal(
    result.toolActivity.recentCalls.some((call) => call.id.startsWith('mid-')),
    false,
    'skipped-middle calls never enter the tool list'
  );
  assert.ok(
    result.toolActivity.recentCalls.some((call) => call.id === 'tail-1'),
    'tail calls are parsed normally'
  );

  // ---- incremental parses stay incremental and stay honest ----------------
  const beforeAppend = result.toolActivity.totalCalls;
  fs.appendFileSync(
    big,
    `${JSON.stringify({
      timestamp: '2026-08-12T02:05:00.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'after-1',
        name: 'read_file',
        arguments: '{}',
      },
    })}\n`,
    'utf8'
  );
  const incremental = await parser.parse();
  assert.equal(
    incremental.toolActivity.totalCalls,
    beforeAppend + 1,
    'the committed offset from a tail read continues incrementally'
  );
  assert.ok(
    incremental.toolActivity.recentCalls.some((call) => call.id === 'after-1')
  );
  assert.equal(
    incremental.partialHistory,
    true,
    'partialHistory is sticky across later incremental parses'
  );

  // ---- a turn_context cut by the tail boundary is still recovered --------
  // This is the live failure shape: the 2 MB tail begins inside the latest
  // turn_context, so the tail reader discards its leading fragment.
  const boundary = rolloutPath('019f4444-d444-7444-8444-444444444444');
  const tailBytes = 2 * 1024 * 1024;
  const boundaryContext = turnContext({
    model: 'gpt-5.6-boundary',
    effort: 'xhigh',
    nestedEffort: 'low',
    instructions: 'i'.repeat(32 * 1024),
  });
  const prefixRecords = [
    sessionMeta('019f4444-d444-7444-8444-444444444444'),
    turnContext({
      approval: 'on-request',
      sandbox: 'workspace-write',
      model: 'gpt-5.5-old',
      effort: 'low',
    }),
    filler(900),
  ];
  const suffixRecords = [
    tokenCount(9001),
    {
      timestamp: '2026-08-12T02:00:01.000Z',
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'boundary-turn' },
    },
  ];
  const serialize = (record) => `${JSON.stringify(record)}\n`;
  const prefixText = prefixRecords.map(serialize).join('');
  const contextText = serialize(boundaryContext);
  const suffixText = suffixRecords.map(serialize).join('');
  const paddingRecord = filler(901);
  paddingRecord.payload.content[0].text = '';
  const emptyPaddingText = serialize(paddingRecord);
  const desiredBytesAfterContextStart = tailBytes + 1024;
  const paddingLength =
    desiredBytesAfterContextStart -
    Buffer.byteLength(contextText) -
    Buffer.byteLength(emptyPaddingText) -
    Buffer.byteLength(suffixText);
  assert.ok(paddingLength > 0, 'boundary fixture needs positive tail padding');
  paddingRecord.payload.content[0].text = 'p'.repeat(paddingLength);
  const boundaryText =
    prefixText + contextText + serialize(paddingRecord) + suffixText;
  fs.writeFileSync(boundary, boundaryText, 'utf8');

  const boundaryStart = Buffer.byteLength(prefixText);
  const tailStart = fs.statSync(boundary).size - tailBytes;
  assert.ok(tailStart > boundaryStart);
  assert.ok(
    tailStart < boundaryStart + Buffer.byteLength(contextText),
    'the bounded tail must start inside the latest turn_context line'
  );

  const boundaryParser = new RolloutParser(10);
  boundaryParser.setRolloutPath(boundary);
  const boundaryResult = await boundaryParser.parse();
  assert.equal(boundaryResult.partialHistory, true);
  assert.deepEqual(
    {
      model: boundaryResult.session?.model,
      reasoningEffort: boundaryResult.session?.reasoningEffort,
      approvalPolicy: boundaryResult.session?.approvalPolicy,
      sandboxMode: boundaryResult.session?.sandboxMode,
    },
    {
      model: 'gpt-5.6-boundary',
      reasoningEffort: 'xhigh',
      approvalPolicy: 'never',
      sandboxMode: 'danger-full-access',
    },
    'the crossing turn_context must override stale head settings'
  );

  // ---- a small rollout is still read whole --------------------------------
  const small = rolloutPath('019f2222-b222-7222-8222-222222222222');
  write(small, [
    sessionMeta('019f2222-b222-7222-8222-222222222222'),
    {
      timestamp: '2026-08-12T01:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'small-1',
        name: 'read_file',
        arguments: '{}',
      },
    },
    tokenCount(1000),
  ]);
  const smallParser = new RolloutParser(10);
  smallParser.setRolloutPath(small);
  const smallResult = await smallParser.parse();
  assert.equal(
    smallResult.partialHistory,
    false,
    'a file inside the budget is read in full'
  );
  assert.ok(
    smallResult.toolActivity.recentCalls.some((call) => call.id === 'small-1')
  );

  // ---- a tail with no token_count falls back to the whole file ------------
  // One turn with an enormous tool output can fill the tail alone. Context
  // capacity is the HUD's most-read cell, so it is worth the full read.
  const noTokens = rolloutPath('019f3333-c333-7333-8333-333333333333');
  write(noTokens, [
    sessionMeta('019f3333-c333-7333-8333-333333333333'),
    tokenCount(4242),
    ...Array.from({ length: 40 }, (_, i) => filler(i)),
  ]);
  const fallbackParser = new RolloutParser(10);
  fallbackParser.setRolloutPath(noTokens);
  const fallback = await fallbackParser.parse();
  assert.equal(
    fallback.tokenUsage?.last_token_usage?.total_tokens,
    4242,
    'a tail without token_count re-reads the file so capacity is not lost'
  );
  assert.equal(
    fallback.partialHistory,
    false,
    'the full re-read is not reported as partial'
  );

  // ---- runtime state completeness ----------------------------------------
  // A bounded read still scans the skipped span for state markers, so a
  // runtime record it did not find is genuinely absent. Renderers use this to
  // stop hedging facts (Fast/sandbox) that a session which never runs another
  // turn would otherwise leave as "?" forever.
  assert.equal(
    smallResult.runtimeStateComplete,
    true,
    'a whole-file read misses nothing'
  );

  const completeParser = new RolloutParser(10);
  completeParser.setRolloutPath(big);
  const completeResult = await completeParser.parse();
  assert.equal(completeResult.partialHistory, true);
  assert.equal(
    completeResult.runtimeStateComplete,
    true,
    'a bounded read whose state scan was clean is complete for runtime facts'
  );

  // A line that failed to parse could have been the state record, so the
  // scan can no longer claim to have seen everything.
  const malformed = rolloutPath('019f4444-d444-7444-8444-444444444444');
  fs.writeFileSync(
    malformed,
    [
      JSON.stringify(sessionMeta('019f4444-d444-7444-8444-444444444444')),
      '{"timestamp":"2026-08-12T01:00:00.000Z","type":"event_msg","payl',
      JSON.stringify(tokenCount(2048)),
    ].join('\n') + '\n',
    'utf8'
  );
  const malformedParser = new RolloutParser(10);
  malformedParser.setRolloutPath(malformed);
  const malformedResult = await malformedParser.parse();
  assert.ok(
    malformedResult.protocolHealth.malformedLines > 0,
    'the fixture really does contain an unreadable line'
  );
  assert.equal(
    malformedResult.runtimeStateComplete,
    false,
    'an unreadable line could have been the state record'
  );

  console.log('test-rollout-bounded-first-read: PASS');
} finally {
  const resolvedRoot = fs.realpathSync(tempRoot);
  assert.equal(path.dirname(resolvedRoot), fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(resolvedRoot).startsWith('codex-hud-bounded-read-'));
  fs.rmSync(resolvedRoot, { recursive: true, force: true });
}
