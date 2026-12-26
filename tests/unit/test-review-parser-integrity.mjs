import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RolloutParser } from '../../dist/collectors/rollout.js';
import { renderHud } from '../../dist/render/header.js';
import { stripAnsi } from '../../dist/render/colors.js';
import { sanitizeDisplayText } from '../../dist/utils/display-text.js';
import { HudNotifier } from '../../dist/notify.js';
import { canonicalSessionMeta, taskStarted, taskComplete } from '../helpers/agent-rollout-fixture.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-parser-integrity-'));
const encode = records => records.map(JSON.stringify).join('\n') + '\n';
const response = payload => ({ timestamp: '2026-10-15T00:00:01Z', type: 'response_item', payload });
const parserFor = (name, records) => {
  const file = path.join(root, name);
  fs.writeFileSync(file, encode(records));
  const parser = new RolloutParser();
  parser.setRolloutPath(file);
  return { file, parser };
};

try {
  await test('bare, prefixed and clipped secret assignments never enter display summaries', async () => {
    for (const key of ['TOKEN', 'SECRET', 'PASSWORD', 'API_KEY', 'ACCESS_TOKEN', 'OPENAI_API_KEY', 'cookie']) {
      for (const value of ['SYNTHETIC_CREDENTIAL', '"SYNTHETIC_CREDENTIAL with spaces"', "'SYNTHETIC_CREDENTIAL\nsecond line'", '"SYNTHETIC_CREDENTIAL' + 'x'.repeat(5000)]) {
        const { parser } = parserFor('secrets.jsonl', [canonicalSessionMeta(), response({
          type: 'function_call', name: 'exec_command', call_id: 'call',
          arguments: JSON.stringify({ cmd: `${key}=${value} curl https://example.invalid` }),
        })]);
        const result = await parser.parse();
        const call = result.toolActivity.recentCalls[0];
        assert.doesNotMatch(JSON.stringify(call), /SYNTHETIC_CREDENTIAL/, `${key} must be masked`);
        assert.match(call.summary, /\*\*\*/);
      }
    }
  });

  await test('nested credentials and headers are masked in titles and tool details', async () => {
    const commands = [
      '检查 URL=https://example.test/a?token=SYNTH1&next=ok',
      String.raw`curl -d "{\"password\":\"SYNTH1\"}" https://example.test`,
      String.raw`curl -d "{\"password\":\"start \\\"SYNTH1\\\" SYNTH2\", \"api-key\":\"SYNTH3\"}" https://example.test`,
      String.raw`curl -d "{\"x\":\"{\\\"api_key\\\":\\\"SYNTH1\\\"}\"}" https://x.test`,
      String.raw`curl -d "{\"password\":\"SYNTH1 ${'x'.repeat(5000)}`,
      String.raw`export PASSWORD=ab\ SYNTH1`,
      String.raw`API_TOKEN="abc"'SYNTH1' git status`,
      String.raw`API_TOKEN=\"abc SYNTH1\" git status`,
      String.raw`curl -u bob:\"abc SYNTH1\" https://example.test`,
      String.raw`export SECRET=abc'xyz'"SYNTH1 with spaces"\ SYNTH2`,
      String.raw`curl -H 'Authorization: Bearer abc'\''SYNTH1' https://example.test`,
      String.raw`echo Bearer "foo"'SYNTH1'`,
      String.raw`curl --password ab\ SYNTH1 https://example.test`,
      String.raw`curl --password=\"ab SYNTH1\" https://example.test`,
      String.raw`curl -u bob:abc\ SYNTH1 https://example.test`,
      String.raw`curl -H "Authorization: test"'SYNTH1' https://example.test`,
      String.raw`curl -H "Authorization: test"\"abc SYNTH1\" https://example.test`,
      'curl https://x.test?x=1&X-Amz-Signature=SYNTH1',
      'curl https://x.test?X-Goog-Signature=SYNTH2',
      'curl https://example.test/a?sig=SYNTH1&Signature=SYNTH2',
      'curl --token "secret"\'SYNTH1\' https://example.test',
      'URL="https://user:SYNTH1@example.test/?x=ok&access_token=SYNTH2"',
      'curl -u bob:SYNTH1 --proxy-user="alice:SYNTH2" https://example.test',
      'curl -u"bob:SYNTH1 with spaces" https://example.test',
      'curl -ubob:SYNTH1 -Uproxy:SYNTH2 https://example.test',
      'curl --oauth2-bearer SYNTH1 https://example.test',
      'curl -b "session=SYNTH1; id=SYNTH2" https://example.test',
      'curl -d "password=first SYNTH1" https://example.test',
      "curl -d'password=first SYNTH1' https://example.test",
      'curl -d \\"password=first SYNTH1\\" https://example.test',
      'curl -H "API Key: first SYNTH1" https://example.test',
      'curl --data-urlencode "password=first;SYNTH1" https://example.test',
      'curl "https://example.test?key=SYNTH1&other=ok"',
      'curl "https://example.test?region=uk&key=SYNTH1"',
      '请检查 API Key: SYNTH1 和 API_KEY：SYNTH2',
      '请检查密码：SYNTH1 和令牌：SYNTH2',
      'Bearer: SYNTH1',
      'curl --user bob:SYNTH1 https://example.test',
      'CONFIG={"secret_key":"SYNTH1","nested":{"api-key":"SYNTH2"}}',
      'curl -H "Cookie: session=SYNTH1; sid=SYNTH2; uid=SYNTH3" https://example.test',
      `curl -H 'Authorization: Digest username="SYNTH1", response="SYNTH2"' https://example.test`,
      'Authorization: Token SYNTH1\r\nSet-Cookie: id=SYNTH2; path=/SYNTH3',
      'HTTP_COOKIE: a=SYNTH1;\r\n  sid=SYNTH2\r\nAuthorization: Token SYNTH3',
      'curl -H "Authorization: Digest user=\\"SYNTH1\\", response=\\"SYNTH2\\"" https://example.test',
      '{"Proxy-Authorization": "Custom SYNTH1", "Cookie": "name=SYNTH2; id=SYNTH3"}',
      'curl -H "X-API-Key: SYNTH1 SYNTH2' + 'x'.repeat(5000),
    ];
    const previous = process.env.CODEX_HUD_TOOL_DETAILS;
    try {
      for (const cmd of commands) {
        const { parser } = parserFor('headers.jsonl', [canonicalSessionMeta(),
          response({ type: 'message', role: 'user', content: [{ type: 'input_text', text: cmd }] }),
          response({ type: 'function_call', name: 'exec_command', call_id: 'cmd', arguments: { cmd } }),
        ]);
        const { session, toolActivity } = await parser.parse();
        assert.match(session.title, /\*\*\*/);
        assert.equal(toolActivity.recentCalls[0].summary, session.title);
        assert.doesNotMatch(JSON.stringify({ session, toolActivity }), /SYNTH/);
        assert.doesNotMatch(JSON.stringify(parser.getCached()), /SYNTH/, 'a cache hit must also be safe');
        if (cmd.endsWith('https://example.test')) assert.match(session.title, /https:\/\/example\.test$/);
        for (const mode of ['targets', 'full']) {
          process.env.CODEX_HUD_TOOL_DETAILS = mode;
          const rows = renderHud({
            session, toolActivity, project: { cwd: root, projectName: 'demo' },
            config: {}, git: { isGitRepo: false },
          }, { width: 128, maxLines: 8 }).map(stripAnsi);
          assert.doesNotMatch(rows.join('\n'), /SYNTH/);
          assert.match(rows[0], /\*\*\*/);
          if (mode === 'full') assert.match(rows.find(row => row.includes('exec_command')), /\*\*\*/);
        }
      }
    } finally {
      if (previous === undefined) delete process.env.CODEX_HUD_TOOL_DETAILS;
      else process.env.CODEX_HUD_TOOL_DETAILS = previous;
    }
  });

  await test('ordinary model options and prose keep their meaning', () => {
    for (const text of [
      'python train.py --max-tokens 2048 --tokenizer xxx',
      'Basic usage 介绍',
      'git config key=value',
      'python -u train.py -b 12',
      'git switch -b feature/demo',
    ]) assert.equal(sanitizeDisplayText(text, 240), text);
    assert.equal(sanitizeDisplayText('curl "https://example.test?key=SYNTH1" && npm test', 240),
      'curl "https://example.test?key=***" && npm test');
    const empty = 'token=;'.repeat(500);
    assert.equal(sanitizeDisplayText(empty + 'password=SYNTH1', 4096), empty + 'password=***');
  });

  await test('private failure frames and notifications never receive unmasked error values', async () => {
    const failed = taskComplete();
    failed.payload.error = { codex_error_info: 'other', message: 'API_KEY：SYNTH1 无效. Invalid API Key: SYNTH2' };
    const { parser } = parserFor('failed.jsonl', [canonicalSessionMeta(), taskStarted(), failed]);
    const data = await parser.parse();
    assert.equal(data.turnActivity.phase, 'failed');
    const error = data.turnActivity.lastTurnError;
    assert.match(error.message, /API_KEY：\*\*\* 无效.*API Key: \*\*\*/);
    assert.doesNotMatch(JSON.stringify(parser.getCached()), /SYNTH/);
    const previous = { ...process.env };
    try {
      process.env.CODEX_HUD_HIDE_TITLES = '1';
      process.env.CODEX_HUD_TOOL_DETAILS = 'off';
      for (const inspectionVisible of [false, true]) {
        const frame = renderHud({
          ...data, inspectionVisible, project: { cwd: root, projectName: 'demo' },
          config: {}, git: { isGitRepo: false },
        }, { width: 160, maxLines: 16 }).map(stripAnsi).join('\n');
        assert.match(frame, /API_KEY：\*\*\*/);
        assert.doesNotMatch(frame, /SYNTH/);
      }
      const sent = [];
      const notifier = new HudNotifier({ command: 'test', runCommand: async (_, payload) => { sent.push(JSON.parse(payload)); } });
      notifier.observe({ 'turn-failed': false }, { cwd: root });
      notifier.observe({ 'turn-failed': true }, { cwd: root,
        lastTurnError: { code: 'other', message: failed.payload.error.message, extra: 'SYNTH3' } });
      assert.deepEqual(sent.map(event => event.error), [error]);
    } finally {
      for (const key of ['CODEX_HUD_HIDE_TITLES', 'CODEX_HUD_TOOL_DETAILS']) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });

  await test('malformed nested payloads do not block a later completion', async () => {
    const bad = [
      { type: 'message', role: 'user', content: {} },
      { type: 'message', role: 'user', content: [null] },
      { type: 'function_call', name: 42, call_id: 'bad', arguments: '{}' },
      { type: 'custom_tool_call', name: 'exec', input: {}, call_id: 'bad-object' },
      { type: 'custom_tool_call', name: 'exec', input: [null], call_id: 'bad-array' },
      { type: 'custom_tool_call', name: 'exec', input: 42, call_id: 'bad-number' },
      { type: 'custom_tool_call', name: 'exec', input: null, call_id: 'bad-null' },
      { type: 'function_call_output', call_id: 'good', output: [null] },
      { type: 'function_call_output', call_id: 'good', output: { content_items: [null] } },
    ];
    const { file, parser } = parserFor('malformed.jsonl', [canonicalSessionMeta(), taskStarted()]);
    await parser.parse();
    fs.appendFileSync(file, encode([
      response({ type: 'function_call', name: 'exec_command', call_id: 'good', arguments: '{}' }),
      ...bad.map(response), taskComplete(),
    ]));
    const result = await parser.parse();
    assert.equal(result.turnActivity.phase, 'idle');
    assert.equal(result.protocolHealth.malformedLines, bad.length);
    assert.equal(result.runtimeStateComplete, false);
    assert.equal(result.toolActivity.runningCalls.length, 0, 'a completed turn cannot retain a spinner from a malformed tool output');
    assert.equal(result.toolActivity.recentCalls[0].result.kind, 'unknown', 'missing output must not invent a successful exit code');
    assert.equal((await parser.parse()).protocolHealth.malformedLines, bad.length);
    assert.equal(parser.getDiagnostics().offset, fs.statSync(file).size);
  });

  await test('same-size replacement and rewrite reset accumulated state', async () => {
    const a = encode([canonicalSessionMeta({ id: 'session-a' }), taskStarted()]);
    const b = encode([canonicalSessionMeta({ id: 'session-b' }), taskStarted()]);
    assert.equal(a.length, b.length);
    const { file, parser } = parserFor('replacement.jsonl', []);
    fs.writeFileSync(file, a);
    assert.equal((await parser.parse()).session.id, 'session-a');
    fs.writeFileSync(`${file}.new`, b);
    fs.renameSync(`${file}.new`, file);
    assert.equal((await parser.parse()).session.id, 'session-b');
    fs.writeFileSync(file, a);
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(file, future, future);
    assert.equal((await parser.parse()).session.id, 'session-a');
  });

  await test('an incomplete tail waits for growth without repeatedly parsing it', async () => {
    const { file, parser } = parserFor('partial.jsonl', [canonicalSessionMeta(), taskStarted()]);
    await parser.parse();
    const completed = JSON.stringify(taskComplete());
    fs.appendFileSync(file, completed.slice(0, -1));
    const partial = await parser.parse();
    assert.ok(partial.pendingBytes > 0);
    const now = Date.now;
    try {
      Date.now = () => now() + 12_000;
      assert.ok(parser.getDiagnostics().backlogMs >= 12_000);
    } finally { Date.now = now; }
    assert.strictEqual(await parser.parse(), partial);
    fs.appendFileSync(file, '}\n');
    assert.equal((await parser.parse()).turnActivity.phase, 'idle');
    assert.equal(parser.getDiagnostics().backlogMs, 0, 'completed tail clears the backlog clock');
  });
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
