import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzeToolCall, parseToolCompletion } from '../../dist/protocol/tool-call.js';
import { readApprovalPolicy } from '../../dist/protocol/approval-policy.js';
import { normalizeRolloutRecord } from '../../dist/protocol/rollout-record.js';
import { sanitizeDisplayText } from '../../dist/utils/display-text.js';
import { extractCommandHead } from '../../dist/utils/command-head.js';
import { findJsStringContaining, parseJsLiteral } from '../../dist/utils/js-literal.js';
import { fileWasReplaced } from '../../dist/utils/file-version.js';
import { reloadProof } from '../../dist/observer/reload.js';
import { guard } from '../../dist/utils/tmux-server.js';
import { observerMatches } from '../../dist/utils/diagnostics-contract.js';
import { LineEditor } from '../../dist/ui/line-editor.js';
import { createTerminalReader } from '../../dist/ui/terminal-input.js';
import { interpretMouseInput } from '../../dist/utils/mouse-input.js';
import { contextBar, quotaRemaining, stripAnsi, usagePressure } from '../../dist/render/colors.js';
import { renderHud } from '../../dist/render/header.js';
import { renderInspection } from '../../dist/render/inspection.js';
import { renderOverviewLayout } from '../../dist/render/overview.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

// 1. Protocol: ReDoS safety, multi-file patch Move to, null approval policy, rollout record shapes
{
  const start = performance.now();
  const evil = `tools.web__run({ q: "${'a'.repeat(50_000)}`;
  analyzeToolCall({ type: 'custom_tool_call', name: 'exec', input: evil });
  assert.ok(performance.now() - start < 200, 'adversarial web_search literal must not cause ReDoS');

  const multiPatch = [
    '*** Begin Patch',
    '*** Update File: src/old-a.ts',
    '*** Move to: src/new-a.ts',
    '@@',
    '-old',
    '+new',
    '*** Update File: src/b.ts',
    '@@',
    '-x',
    '+y',
    '*** End Patch',
  ].join('\n');
  const analyzed = analyzeToolCall({ type: 'custom_tool_call', name: 'apply_patch', input: multiPatch });
  assert.match(analyzed.details.summary ?? '', /new-a\.ts/, 'Move to updates the preceding Update File entry');
  assert.match(analyzed.details.summary ?? '', /b\.ts/, 'Move to does not clobber subsequent Update File entries');
  assert.doesNotMatch(analyzed.details.summary ?? '', /old-a\.ts/);

  assert.equal(readApprovalPolicy(null), undefined, 'serialized null approval_policy must not overwrite policy with unknown');
  assert.equal(readApprovalPolicy('unknown-future-policy'), 'unknown');

  assert.equal(normalizeRolloutRecord({ type: 'session_meta', timestamp: '2026-09-09T10:00:00Z', payload: { id: '   ' } }), null, 'empty session_meta.id is rejected');
  const msgRec = normalizeRolloutRecord({
    type: 'response_item',
    timestamp: '2026-09-09T10:00:00Z',
    payload: { type: 'message', role: 'user', content: 'plain string prompt' },
  });
  assert.ok(msgRec, 'message with plain string content is accepted');
  const objOut = normalizeRolloutRecord({
    type: 'response_item',
    timestamp: '2026-09-09T10:00:01Z',
    payload: { type: 'function_call_output', call_id: 'c1', output: { content: 'ok', exit_code: 0 } },
  });
  assert.ok(objOut, 'function_call_output with object output is accepted');

  const planFail = parseToolCompletion('UPDATE_PLAN', 'error: invalid plan');
  assert.equal(planFail.failed, true, 'UPDATE_PLAN error detection is case-insensitive');
  const planOk = parseToolCompletion('UPDATE_PLAN', 'Plan updated');
  assert.equal(planOk.failed, false);
}

// 2. Redaction & terminal control stripping
{
  const ctrl = '\x1b]8;;https://a\x1b\\ok\x1b]8;;\x1b\\\x9b31mred\x1bP1$r\x1b\\';
  const clean = sanitizeDisplayText(ctrl, 200);
  assert.equal(clean, 'okred', 'OSC/DCS/C1 control sequences are stripped without swallowing text between OSCs');

  const urlAt = sanitizeDisplayText('curl https://user:p@ssw0rd@api.example.com/v1/items', 200);
  assert.doesNotMatch(urlAt, /p@ssw0rd/, 'URL passwords containing @ must be redacted');
  assert.match(urlAt, /api\.example\.com\/v1\/items/);

  const ansiC = sanitizeDisplayText("API_KEY=$'sk-secret-value-12345' npm test", 200);
  assert.doesNotMatch(ansiC, /sk-secret-value-12345/, 'ANSI-C quoted secrets must be redacted');

  const unquotedHeader = sanitizeDisplayText('curl -H Authorization: Bearer secret_tok_999 https://example.com/health', 200);
  assert.doesNotMatch(unquotedHeader, /secret_tok_999/);
  assert.match(unquotedHeader, /https:\/\/example\.com\/health/, 'unquoted header redaction stops before the URL');

  const standalone = sanitizeDisplayText('echo sk-proj-abcdefghijklmnopqrstuvwxyz1234 ghp_1234567890abcdef1234567890abcdef1234', 200);
  assert.doesNotMatch(standalone, /sk-proj-abc|ghp_1234/);
}

// 3. Command head privacy & shell syntax edge cases
{
  const envLeak = extractCommandHead('env -u SECRET_API_TOKEN node server.js');
  assert.doesNotMatch(envLeak ?? '', /SECRET_API_TOKEN/, 'unknown/value wrapper flags must never leak their argument');

  const timeoutCmd = extractCommandHead('timeout -k 5 30 npm test');
  assert.equal(timeoutCmd, 'npm test', 'timeout -k <dur> <dur> advances to the real command');

  const fnWithHash = extractCommandHead('f() { echo ${#arr[@]}; }; pytest tests/');
  assert.equal(fnWithHash, 'pytest', '${#arr[@]} inside a function body does not truncate at #');

  const nestedSub = extractCommandHead('x=$( (echo hi; date) | wc -l ); git status');
  assert.match(nestedSub ?? '', /git status/, 'nested subshell inside $() does not break top-level splitting');
}

// 4. JS literal parsing: invalid hex, \u{...}, comments containing apostrophes
{
  const parsedJs = parseJsLiteral("{ a: '\\uZZZZ', b: '\\xGG', c: '\\u{1F600}', d: undefined }");
  assert.equal(parsedJs?.a, 'uZZZZ', 'invalid \\u hex escape must not be parsed as NaN/NUL');
  assert.equal(parsedJs?.b, 'xGG', 'invalid \\x hex escape must not be parsed as NaN/NUL');
  assert.equal(parsedJs?.c, '😀', '\\u{...} codepoint escape is decoded');
  assert.equal(parsedJs?.d, undefined, 'undefined literal parses to undefined');
  const codeWithComment = "// don't break here\napply_patch(`*** Begin Patch\n*** Update File: foo.ts\n*** End Patch`)";
  const found = findJsStringContaining(codeWithComment, '*** Begin Patch');
  assert.match(found ?? '', /foo\.ts/, 'apostrophe inside line comment must not break JS string scan');
}

// 5. FileVersion ctimeMs resilience
{
  const v1 = { dev: 1, ino: 2, size: 100, mtimeMs: 1000, ctimeMs: 1000 };
  const v2 = { dev: 1, ino: 2, size: 100, mtimeMs: 1000, ctimeMs: 2000 };
  assert.equal(fileWasReplaced(v1, v2), false, 'pure ctimeMs change must not look like file replacement');

  const observer = { role: 'observer', mainPid: 100, parentPid: 101 };
  assert.equal(observerMatches(observer, '100', '101'), true);
  assert.equal(observerMatches(observer, '102', '101'), false);
  assert.equal(observerMatches(observer, '100', '102'), false);
  assert.equal(observerMatches({ ...observer, role: 'renderer' }, '100', '101'), false);
  assert.equal(observerMatches({ ...observer, job: {} }, '100', '101'), false);
  for (const invalid of ['', '0', '101:2:token', '101.0', '1e2', ' 101']) {
    assert.equal(observerMatches(observer, '100', invalid), false);
  }
  assert.throws(() => guard({ pane_pid: '12},#{pane_id}' }));
  const identity = { paneId: '%1', sessionId: 'a', reliability: 'verified', tuiPid: 12, tuiStartedAt: 123,
    daemonProcessUuid: 'b', daemonConnectionId: 9 };
  const proof = reloadProof(identity, 'build', 'settings');
  for (const k of Object.keys(identity)) {
    assert.notEqual(proof, reloadProof({ ...identity, [k]: 'changed' }, 'build', 'settings'));
  }
  assert.notEqual(proof, reloadProof(identity, 'another', 'settings'));
  assert.notEqual(proof, reloadProof(identity, 'build', 'another'));
}

// 6. LineEditor cursor navigation, Alt/SS3 safety, vertical navigation, paste Ctrl+C escape
{
  const ed = new LineEditor('hello world');
  createTerminalReader(key => ed.input(key), text => ed.paste(text)).write('\x1b[D'.repeat(5));
  ed.input('my ');
  assert.equal(ed.value, 'hello my world');
  ed.input('\x01'); // Ctrl+A
  assert.equal(ed.cursor, 0);
  ed.input('\x1b[3~'); // Delete 'h'
  assert.equal(ed.value, 'ello my world');
  ed.input('\x05'); // Ctrl+E
  assert.equal(ed.input('\x1b\x7f'), undefined, 'Option+Backspace deletes word without cancelling');
  assert.equal(ed.value, 'ello my ');
  assert.equal(ed.input('\x1bb'), undefined, 'Alt+b must not cancel draft');
  assert.equal(ed.input('\x1bOA'), undefined, 'default LineEditor ignores Up arrow');
  assert.equal(ed.input('\x1bOD'), undefined, 'SS3 Left moves cursor without cancelling');

  const moves = [];
  const searchEd = new LineEditor('abc', delta => moves.push([delta, searchEd.value]));
  assert.equal(searchEd.input('\x1b[B'), undefined);
  assert.equal(searchEd.input('\x1bOA'), undefined);
  assert.deepEqual(moves, [[1, 'abc'], [-1, 'abc']]);
  let action;
  const reader = createTerminalReader(key => { action = searchEd.input(key); }, text => searchEd.paste(text));
  reader.write('\x0ed\x1b[B\x10\r');
  assert.equal(action, 'save');
  assert.deepEqual(moves.slice(2), [[1, 'abc'], [1, 'abcd'], [-1, 'abcd']]);

  const keys = [];
  const pastes = [];
  const pr = createTerminalReader(k => keys.push(k), p => pastes.push(p));
  pr.write('\x1b[200~unterminated paste\x03');
  assert.deepEqual(keys, ['\x03'], 'Ctrl+C must escape an unterminated bracketed paste');
  assert.deepEqual(pastes, []);
}

// 7. Mouse SGR modified wheel & context gauge limits & plan/inspection/overview rendering
{
  assert.equal(interpretMouseInput('\x1b[<68;10;2M', () => null).wheel, -1, 'Shift+WheelUp maps to wheel up');
  assert.equal(interpretMouseInput('\x1b[<69;10;2M', () => null).wheel, 1, 'Shift+WheelDown maps to wheel down');

  assert.equal(stripAnsi(contextBar(0, 10)), '▁'.repeat(10));
  assert.equal(stripAnsi(contextBar(1, 10)), '▄' + '▁'.repeat(9));
  assert.equal(stripAnsi(contextBar(99, 10)), '█'.repeat(9) + '▄');
  assert.equal(stripAnsi(contextBar(100, 10)), '█'.repeat(10));
  assert.deepEqual([74, 75, 89, 90].map(usagePressure), ['normal', 'warning', 'warning', 'danger']);
  assert.deepEqual([74.5, 74.51, 89.5, 89.51].map(quotaRemaining), [26, 25, 11, 10]);

  const planRows = renderHud({
    config: {}, git: { isGitRepo: false }, project: { cwd: '/tmp/prj', projectName: 'prj' },
    sessionStart: new Date(), planPage: 0,
    planProgress: {
      totalSteps: 3, completedSteps: 1,
      steps: [
        { step: 'Step one', status: 'completed' },
        { step: 'Step two', status: 'in_progress' },
        { step: 'Step three', status: 'pending' },
      ],
    },
  }, { width: 80, maxLines: 5, showDetails: false }).map(stripAnsi).join('\n');
  assert.match(planRows, /Plan steps 1\/1/);
  assert.match(planRows, /✓ 1\. Step one/);
  assert.match(planRows, /● 2\. Step two/);
  assert.match(planRows, /○ 3\. Step three/);

  const inspectInput = {
    config: {}, git: { isGitRepo: false }, project: { cwd: '/tmp/prj', projectName: 'prj' },
    sessionStart: new Date(), hudSession: 'hud-1',
    session: { id: 'sess-1', cwd: '/tmp/prj', forkedFromId: 'parent-1234' },
    contextUsage: { used: 50000, total: 100000, percent: 50, compactCount: 2, lastCompactTime: new Date(Date.now() - 60_000) },
    tokenUsage: { last_token_usage: { total_tokens: 1000, input_tokens: 1000, cached_input_tokens: 800, output_tokens: 200 } },
    turnActivity: { phase: 'idle', lastTurnDurationMs: 4200, lastTimeToFirstTokenMs: 320 },
    toolActivity: { recentCalls: [], totalCalls: 5, callsByType: { exec: 4, apply_patch: 1 } },
    planProgress: { totalSteps: 3, completedSteps: 1, steps: [] },
    rateLimits: { plan_type: 'pro', credits: { has_credits: true, unlimited: false, balance: '$12.50' } },
  };
  const inspectText = [0, 1].flatMap(inspectionPage => renderInspection({ ...inspectInput, inspectionPage }, 100, 12)).map(stripAnsi).join('\n');
  assert.match(inspectText, /Forked from: parent-1234/);
  assert.match(inspectText, /Compacts: 2/);
  assert.match(inspectText, /TTFT: 320ms/);
  assert.match(inspectText, /Cache hit: 80%/);
  assert.match(inspectText, /Top tools: exec ×4 · apply_patch ×1/);
  assert.match(inspectText, /Plan: 1\/3 steps \(P to browse\)/);
  assert.match(inspectText, /plan pro · credits \$12\.50/);

  const overviewWithAgents = renderOverviewLayout({
    config: {}, git: { isGitRepo: false }, project: { cwd: '/tmp/prj', projectName: 'prj' },
    sessionStart: new Date(), displayMode: 'overview',
    overview: {
      updatedAt: new Date(),
      sessions: [{
        id: 's1', projectName: 'prj', cwd: '/tmp/prj', title: 'Main task',
        tmuxSession: 'hud-1', tmuxPane: '%1',
        turnActivity: { phase: 'thinking' }, activeAgentCount: 2,
        contextUsage: { used: 20, total: 100, percent: 20 }, lastActivityAt: new Date(),
      }],
    },
  }, { barWidth: 8 }, 120, 5).map(stripAnsi).join('\n');
  assert.match(overviewWithAgents, /Thinking · 2 agents/);
}

// 8. Shell wrapper security: resize_hook_command #/dash safety, hud_checkout_from_command with " bash ",
//    CLI option conflict and equals syntax
{
  const shTest = spawnSync('bash', ['-c', `
    set -euo pipefail
    source "${repoRoot}/bin/lib/tmux-session.sh"
    hook=$(resize_hook_command "/tmp/中文 #P 'dir'/bin/codex-hud-resize" "sess-#1" "pane-resized")
    printf 'HOOK=%s\n' "$hook"
    cmd="cd /tmp && exec env CODEX_HUD_MAIN_PANE=%1 CODEX_HUD_TMUX_SESSION=s1 bash '/tmp/my bash 中文/bin/codex-hud-renderer'"
    printf 'CHECKOUT=%s\n' "$(hud_checkout_from_command "$cmd" "%1" "s1")"
  `], { encoding: 'utf8' });
  assert.equal(shTest.status, 0, shTest.stderr);
  assert.match(shTest.stdout, /HOOK=run-shell ".*##P.*sess-##1/, 'resize_hook_command escapes # as ##');
  assert.doesNotMatch(shTest.stdout, /\$'/, 'resize_hook_command avoids Bash-only ANSI-C quoting for /bin/sh (dash) safety');
  assert.match(shTest.stdout, /CHECKOUT=\/tmp\/my bash 中文/, 'hud_checkout_from_command handles paths containing " bash " and UTF-8');

  const conflict = spawnSync(path.join(repoRoot, 'bin/codex-hud'), ['--attach', '--new-session'], { encoding: 'utf8' });
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /cannot be combined/);

  const badLayoutEq = spawnSync(path.join(repoRoot, 'bin/codex-hud'), ['--layout=bogus'], { encoding: 'utf8' });
  assert.notEqual(badLayoutEq.status, 0);
  assert.match(badLayoutEq.stderr, /standard or coexist/);
}

console.log('test-review-hardening: PASS');
