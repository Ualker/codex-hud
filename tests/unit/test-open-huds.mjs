import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const modulePath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'dist',
  'collectors',
  'open-huds.js'
);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-open-huds-'));
const fixtureEnv = { ...process.env, CODEX_HOME: tempRoot, CODEX_SESSIONS_PATH: path.join(tempRoot, 'sessions') };

/**
 * Run the collector with a stub `tmux` first on PATH, so the test exercises
 * the parsing and failure handling rather than a live tmux server.
 */
function withStubTmux(script, body, ps) {
  const binDir = fs.mkdtempSync(path.join(tempRoot, 'bin-'));
  const stub = path.join(binDir, 'tmux');
  fs.writeFileSync(stub, `#!/bin/sh\n${script}\n`, 'utf8');
  fs.chmodSync(stub, 0o755);
  if (ps) fs.writeFileSync(path.join(binDir, 'ps'), `#!/bin/sh\n${ps}\n`, { mode: 0o755 });

  const result = spawnSync(process.execPath, ['--input-type=module', '-e', body], {
    env: { ...fixtureEnv, HOME: binDir, XDG_STATE_HOME: binDir, PATH: `${binDir}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** A stub that emits the given lines verbatim. */
function emitStub(lines) {
  const file = path.join(fs.mkdtempSync(path.join(tempRoot, 'out-')), 'stdout');
  const rows = lines.map((line) => {
    if (line.includes(' ')) return line;
    let name = 'codex-hud-invalid';
    try { name = JSON.parse(Buffer.from(line, 'base64').toString()).tmuxSession ?? name; } catch {}
    return `${name} %2 0 %2 ${line}`;
  });
  fs.writeFileSync(file, `${rows.join('\n')}\n`, 'utf8');
  return `cat ${file}`;
}

const encode = (payload) =>
  Buffer.from(JSON.stringify({ namespace: getCodexDataNamespace(fixtureEnv), ...payload }), 'utf8').toString('base64');

const listBody = `
  const { listOpenHudBindings } = await import(${JSON.stringify(modulePath)});
  process.stdout.write(JSON.stringify(await listOpenHudBindings()));
`;

try {
  {
    const parsed = JSON.parse(withStubTmux(emitStub([
      encode({ tmuxSession: 'pending-a', sessionId: null, freshPrompt: true, previousSessionId: 'old-a' }),
      encode({ tmuxSession: 'pending-b', sessionId: null, freshPrompt: true }),
      encode({ tmuxSession: 'invalid', sessionId: null }),
    ]), listBody));
    assert.equal(parsed.length, 2, 'pending panes stay distinct, while null without a confirmed start is invalid');
    assert.equal(parsed[0].sessionId, null, 'a ready pane never invents a Codex thread ID');
    assert.equal(parsed[0].previousSessionId, 'old-a');
  }
  {
    // A HUD bound before its first turn has no rollout path. That is exactly
    // the case no file-timestamp scan can represent, so it must survive.
    const parsed = JSON.parse(
      withStubTmux(
        emitStub([
          encode({
            tmuxSession: 'codex-hud-a',
            sessionId: 'session-a',
            rolloutPath: '/tmp/a.jsonl',
            cwd: '/work/a',
            approvalNeeded: true,
          }),
          encode({
            tmuxSession: 'codex-hud-b',
            sessionId: 'session-b',
            cwd: '/work/b',
          }),
          encode({
            tmuxSession: 'codex-hud-c',
            sessionId: 'session-c',
            cwd: '/work/c',
            likelyInterrupted: true,
            codexExited: true,
          }),
          encode({
            tmuxSession: 'codex-hud-d',
            sessionId: 'session-d',
            rolloutPath: '/tmp/d.jsonl',
            cwd: '/work/d',
            freshPrompt: true,
          }),
          '', // a tmux session with no HUD
        ]),
        listBody
      )
    );

    assert.equal(parsed.length, 4, 'sessions with no HUD binding are skipped');
    assert.deepEqual(parsed[0], {
      tmuxPane: '%2',
      tmuxSession: 'codex-hud-a',
      sessionId: 'session-a',
      rolloutPath: '/tmp/a.jsonl',
      cwd: '/work/a',
      approvalNeeded: true,
    });
    assert.deepEqual(
      parsed[1],
      { tmuxSession: 'codex-hud-b', tmuxPane: '%2', sessionId: 'session-b', cwd: '/work/b' },
      'a bound session with no rollout keeps its identity'
    );
    assert.deepEqual(
      parsed[2],
      {
        tmuxPane: '%2',
        tmuxSession: 'codex-hud-c',
        sessionId: 'session-c',
        cwd: '/work/c',
        likelyInterrupted: true,
        codexExited: true,
      },
      'confirmed pane findings travel with the binding'
    );
    assert.deepEqual(
      parsed[3],
      {
        tmuxPane: '%2',
        tmuxSession: 'codex-hud-d',
        sessionId: 'session-d',
        rolloutPath: '/tmp/d.jsonl',
        cwd: '/work/d',
        freshPrompt: true,
      },
      'a confirmed fresh prompt travels with the binding'
    );
  }

  {
    // The overview groups these handles after collecting every pane's signals.
    const parsed = JSON.parse(
      withStubTmux(
        emitStub([
          encode({ tmuxSession: 'codex-hud-a', sessionId: 'shared' }),
          encode({ tmuxSession: 'codex-hud-b', sessionId: 'shared' }),
        ]),
        listBody
      )
    );
    assert.deepEqual(parsed.map(binding => binding.tmuxSession), ['codex-hud-a', 'codex-hud-b']);
  }

  {
    // Garbage from a different build or a hand-edited option is skipped, not
    // fatal, and never blocks the valid rows around it.
    const parsed = JSON.parse(
      withStubTmux(
        emitStub([
          'not-base64!!',
          Buffer.from('{"incomplete":', 'utf8').toString('base64'),
          encode({ tmuxSession: 'codex-hud-a', sessionId: '' }),
          encode({ tmuxSession: 'codex-hud-b', sessionId: 'session-b' }),
        ]),
        listBody
      )
    );
    assert.deepEqual(parsed, [
      { tmuxSession: 'codex-hud-b', tmuxPane: '%2', sessionId: 'session-b' },
    ]);
  }

  {
    // No tmux server, or a tmux too old for this format, is "no data" — the
    // overview falls back to the rollout scan instead of failing.
    assert.deepEqual(JSON.parse(withStubTmux('exit 1', listBody)), []);
  }

  {
    const payload = encode({ tmuxSession: 'codex-hud-a', sessionId: 'a' });
    const rows = [
      `codex-hud-a %1 0 %2 ${payload}`, // main pane, missing HUD
      `codex-hud-a %2 1 %2 ${payload}`, // dead HUD retained by tmux
      `codex-hud-other %2 0 %2 ${payload}`, // stale/copy from another session
    ];
    assert.deepEqual(JSON.parse(withStubTmux(emitStub(rows), listBody)), []);
    const strictBody = `
      const { listOpenHudBindings } = await import(${JSON.stringify(modulePath)});
      try { await listOpenHudBindings({ strict: true }); process.exit(2); }
      catch { process.stdout.write('unavailable'); }
    `;
    assert.equal(withStubTmux('exit 1', strictBody), 'unavailable');
  }

  {
    // A slow tmux must still be waited for. Measured on a loaded machine, a
    // bare /bin/sh spawn here takes 0.7-2.1s, and the original two-second
    // budget expired on 10 of 25 consecutive calls — silently dropping every
    // open HUD from the overview and leaving the mtime scan, the very source
    // this collector exists to replace, as the only answer. Nothing waits on
    // this call, so a late result costs nothing.
    const slow = emitStub([
      encode({ tmuxSession: 'codex-hud-slow', sessionId: 'session-slow' }),
    ]);
    const parsed = JSON.parse(
      withStubTmux(`sleep 3\n${slow}`, listBody)
    );
    assert.deepEqual(
      parsed,
      [{ tmuxSession: 'codex-hud-slow', tmuxPane: '%2', sessionId: 'session-slow' }],
      'a three-second tmux still reports its bindings'
    );
  }

  {
    // Publishing without a tmux session name must not spawn anything.
    const publishBody = `
      const { publishHudBinding } = await import(${JSON.stringify(modulePath)});
      await publishHudBinding(undefined, 'session-a', '/tmp/a.jsonl', '/work/a');
      process.stdout.write('ok');
    `;
    assert.equal(
      withStubTmux('echo "stub must not run" >&2; exit 3', publishBody),
      'ok'
    );
  }

  {
    const calls = path.join(tempRoot, 'order.log');
    const probe = new URL('../../dist/utils/probe-latency.js', import.meta.url).href;
    const output = withStubTmux(`printf '%s\\n' "$*" >> ${calls}`, `
      const { publishHudBinding } = await import(${JSON.stringify(modulePath)});
      const { getProbeDiagnostics } = await import(${JSON.stringify(probe)});
      const publish = id => publishHudBinding('codex-hud-a', id, null, '/work');
      await publish(null);
      process.stdout.write(String(getProbeDiagnostics().ps?.count ?? 0));
      await Promise.all([publish('first'), publish(null), publish('second')]);
    `);
    assert.equal(output, '0', 'nothing to clear at startup must not force a process birth probe');
    const lines = fs.readFileSync(calls, 'utf8').trim().split('\n');
    assert.deepEqual(lines.map(line => line.split(' ')[0]), ['show-option', 'set-option', 'if-shell', 'set-option']);
    const encoded = lines[1].split(' ').at(-1);
    assert.equal(JSON.parse(Buffer.from(encoded, 'base64')).sessionId, 'first');
    assert.ok(lines[2].includes(encoded), 'the intervening unbind must only target the first advertisement');
    assert.equal(JSON.parse(Buffer.from(lines[3].split(' ').at(-1), 'base64')).sessionId, 'second');
  }
  if (process.platform === 'darwin') {
    const old = encode({ tmuxSession: 'codex-hud-a', sessionId: 'previous', ownerPid: process.pid, ownerStartedAt: 1 });
    const calls = path.join(tempRoot, 'unknown.log');
    withStubTmux(`printf '%s\\n' "$1" >> ${calls}; echo ${old}`, `
      const { publishHudBinding } = await import(${JSON.stringify(modulePath)});
      await publishHudBinding('codex-hud-a', null, null, '/work');
    `, 'exit 1');
    assert.equal(fs.readFileSync(calls, 'utf8').trim(), 'show-option',
      'a failed birth probe does not prove a live predecessor can be cleared');
  }

  {
    const calls = path.join(tempRoot, 'retry.log');
    const output = withStubTmux(`printf '%s\\n' "$*" >> "${calls}"`, `
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      const { publishHudBinding } = await import(${JSON.stringify(modulePath)});
      const publish = id => publishHudBinding('codex-hud-a', id, null, '/work');
      process.stdout.write(JSON.stringify(await Promise.all([publish('first'), publish('second')])));
    `, `
      if [ ! -e "$HOME/attempted" ]; then touch "$HOME/attempted"; exit 1; fi
      printf '%s Wed Sep 23 20:10:02 2026\\n' "$4"
    `);
    assert.deepEqual(JSON.parse(output), [false, true], 'a missing process birth must trigger a retry');
    const lines = fs.readFileSync(calls, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1, 'an unverifiable owner never publishes a clickable binding');
    const published = JSON.parse(Buffer.from(lines[0].split(' ').at(-1), 'base64'));
    assert.equal(published.sessionId, 'second');
    assert.ok(published.ownerStartedAt > 0);
  }

  {
    // A binding change lands as one option write, and an unbind clears the
    // whole advertisement rather than leaving half of it behind.
    const log = path.join(tempRoot, 'publish.log');
    const publishBody = `
      const { publishHudBinding } = await import(${JSON.stringify(modulePath)});
      await publishHudBinding('codex-hud-a', 'session-a', '/tmp/a.jsonl', '/work/a', true, true, true, true);
      await publishHudBinding('codex-hud-a', null, null, '/work/a');
      process.stdout.write('ok');
    `;
    withStubTmux(`printf '%s\\n' "$*" >> ${log}`, publishBody);

    const lines = fs
      .readFileSync(log, 'utf8')
      .split('\n')
      .filter((line) => line.trim());
    assert.equal(lines.length, 2, 'one option write per binding change');

    const encoded = lines[0].slice(lines[0].lastIndexOf(' ') + 1);
    const published = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    assert.ok(Number.isInteger(published.ownerPid) && published.ownerPid > 0);
    delete published.ownerPid;
    assert.ok(Number.isFinite(published.ownerStartedAt) && published.ownerStartedAt > 0);
    delete published.ownerStartedAt;
    assert.equal(published.namespace, getCodexDataNamespace(fixtureEnv));
    delete published.namespace;
    assert.deepEqual(
      published,
      {
        tmuxSession: 'codex-hud-a',
        sessionId: 'session-a',
        rolloutPath: '/tmp/a.jsonl',
        cwd: '/work/a',
        approvalNeeded: true,
        likelyInterrupted: true,
        codexExited: true,
        freshPrompt: true,
      },
      'every field travels together in one write'
    );
    assert.ok(
      lines[1].startsWith('if-shell -F') && lines[1].includes(encoded) && lines[1].includes("@codex_hud_bound ''"),
      'an unbind clears the whole advertisement'
    );
  }

  {
    // The payload must survive tmux verbatim. tmux escapes non-printable
    // bytes as it stores an option value — a \\x1f-joined value came back as
    // the four literal characters \\, 0, 3, 7 — so the encoding may only use
    // characters tmux passes through.
    const publishBody = `
      const { publishHudBinding } = await import(${JSON.stringify(modulePath)});
      await publishHudBinding('codex-hud-a', 'session-a', '/tmp/a.jsonl', '/work/a');
      process.stdout.write('ok');
    `;
    const log = path.join(tempRoot, 'charset.log');
    withStubTmux(`printf '%s\\n' "$*" >> ${log}`, publishBody);

    const written = fs.readFileSync(log, 'utf8').trim();
    const encoded = written.slice(written.lastIndexOf(' ') + 1);
    assert.match(
      encoded,
      /^[A-Za-z0-9+/]+={0,2}$/,
      'the published value stays inside an alphabet tmux stores verbatim'
    );
  }

  console.log('test-open-huds: PASS');
} finally {
  const resolvedRoot = fs.realpathSync(tempRoot);
  assert.equal(path.dirname(resolvedRoot), fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(resolvedRoot).startsWith('codex-hud-open-huds-'));
  fs.rmSync(resolvedRoot, { recursive: true, force: true });
}
