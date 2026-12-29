import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { findRolloutBySessionId, findActiveRollouts } from '../../dist/collectors/rollout-discovery.js';
import { SessionFinder } from '../../dist/collectors/session-finder.js';

function makeTempCodexHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-scan-cache-'));
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  return home;
}

function todayDir(home) {
  const now = new Date();
  const year = now.getFullYear().toString();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const dir = path.join(home, 'sessions', year, month, day);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function rolloutTimestampLabel(offsetMinutes = 0) {
  const now = new Date(Date.now() + offsetMinutes * 60_000);
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hour = String(now.getHours()).padStart(2, '0');
  const minute = String(now.getMinutes()).padStart(2, '0');
  const second = String(now.getSeconds()).padStart(2, '0');
  return `${year}-${month}-${day}T${hour}-${minute}-${second}`;
}

function sessionMetaLine(sessionId, cwd) {
  return JSON.stringify({
    timestamp: new Date().toISOString(),
    type: 'session_meta',
    payload: {
      id: sessionId,
      timestamp: new Date().toISOString(),
      cwd,
      originator: 'codex-tui',
      cli_version: '0.118.0',
      source: 'cli',
      model_provider: 'openai',
    },
  });
}

function writeRollout(home, { sessionId, cwd, fileOffsetMinutes = 0, modifiedAt }) {
  const filePath = path.join(
    todayDir(home),
    `rollout-${rolloutTimestampLabel(fileOffsetMinutes)}-${sessionId}.jsonl`
  );
  fs.writeFileSync(filePath, `${sessionMetaLine(sessionId, cwd)}\n`, 'utf8');
  if (modifiedAt) {
    fs.utimesSync(filePath, modifiedAt, modifiedAt);
  }
  return filePath;
}

const originalCodexHome = process.env.CODEX_HOME;
const originalSessionsPath = process.env.CODEX_SESSIONS_PATH;
const originalMainPane = process.env.CODEX_HUD_MAIN_PANE;

try {
  // Looking for a single new thread should never open unrelated JSONLs.
  {
    const home = makeTempCodexHome();
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    const id = '019d7291-a135-7fe1-b46f-8f3eca4fa451';
    const missing = '019d7291-a135-7fe1-b46f-8f3eca4fa452';
    const file = fs.realpathSync(writeRollout(home, { sessionId: id, cwd: home }));
    for (let i = 0; i < 32; i++) {
      writeRollout(home, { sessionId: '019d7291-a135-7fe1-b46f-' + String(i).padStart(12, '0'), cwd: home });
    }
    const touched = new Set();
    const originals = { openSync: fs.openSync, statSync: fs.statSync };
    for (const [name, original] of Object.entries(originals)) {
      fs[name] = (path, ...args) => {
        if (typeof path === 'string' && path.endsWith('.jsonl')) touched.add(path);
        return original(path, ...args);
      };
    }
    syncBuiltinESMExports();
    try {
      assert.equal(findRolloutBySessionId(missing), null);
      assert.equal(touched.size, 0, 'a miss only reads directory entries');
      assert.equal(findRolloutBySessionId(id)?.path, file);
      assert.deepEqual([...touched], [file], 'a hit validates only the matching file');
    } finally {
      Object.assign(fs, originals);
      syncBuiltinESMExports();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  // --- Rollout cwd cache: resolved first lines refresh on replacement. ---
  {
    const home = makeTempCodexHome();
    const cwdA = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-a-'));
    const cwdB = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-b-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;

    const sessionId = '019d7291-a135-7fe1-b46f-8f3eca4fa451';
    const rolloutPath = writeRollout(home, { sessionId, cwd: cwdA });

    assert.equal(
      findActiveRollouts(60, cwdA).length,
      1,
      'a fresh rollout with a matching cwd must be found'
    );

    // Restores/replacements can rewrite session_meta without changing size.
    // Some Linux filesystems timestamp both writes in the same clock tick.
    // Give this rewrite a distinct revision without relying on a sleep.
    const previous = fs.statSync(rolloutPath);
    fs.writeFileSync(rolloutPath, `${sessionMetaLine(sessionId, cwdB)}\n`, 'utf8');
    const rewrittenAt = new Date(previous.mtimeMs + 1000);
    fs.utimesSync(rolloutPath, rewrittenAt, rewrittenAt);
    assert.equal(fs.statSync(rolloutPath).size, previous.size, 'the rewrite keeps the same size');
    assert.equal(
      findActiveRollouts(60, cwdA).length,
      0,
      'a rewritten first line must invalidate its cached cwd'
    );
    assert.equal(findActiveRollouts(60, cwdB).length, 1);
  }

  // --- Rollout cwd cache: unresolved entries re-read after the file grows. ---
  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-grow-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;

    const sessionId = '019d7295-3ef8-7292-a039-fdf7ecd4f53e';
    const filePath = path.join(
      todayDir(home),
      `rollout-${rolloutTimestampLabel()}-${sessionId}.jsonl`
    );
    const fullLine = sessionMetaLine(sessionId, cwd);

    // First line still being written: no newline yet, JSON incomplete.
    fs.writeFileSync(filePath, fullLine.slice(0, 40), 'utf8');
    assert.equal(
      findActiveRollouts(60, cwd).length,
      0,
      'an incomplete first line must not resolve a cwd'
    );

    // Same size on disk: the cached negative result short-circuits.
    assert.equal(
      findActiveRollouts(60, cwd).length,
      0,
      'an unchanged unresolved file stays unresolved'
    );

    // The writer finishes the line: growth invalidates the negative entry.
    fs.writeFileSync(filePath, `${fullLine}\n`, 'utf8');
    assert.equal(
      findActiveRollouts(60, cwd).length,
      1,
      'growth must trigger a re-read that resolves the cwd'
    );
  }

  // --- Adaptive resolve cadence (white-box: discovery.intervalMs). ---
  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-adaptive-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    delete process.env.CODEX_HUD_MAIN_PANE;

    const firstRollout = writeRollout(home, {
      sessionId: '019d7291-a135-7fe1-b46f-8f3eca4fa451',
      cwd,
      fileOffsetMinutes: -1,
      modifiedAt: new Date(Date.now() - 30_000),
    });

    const finder = new SessionFinder(cwd, undefined, new Date());
    const first = await finder.check();
    assert.ok(first, 'the fallback path must bind the fresh rollout');
    assert.equal(first.path, fs.realpathSync(firstRollout));
    assert.equal(
      finder.discovery.intervalMs,
      4000,
      'the first bind is a change and stays at the base cadence'
    );

    await finder.check(true);
    assert.equal(
      finder.discovery.intervalMs,
      6000,
      'a stable binding backs the cadence off'
    );
    await finder.check(true);
    await finder.check(true);
    assert.equal(
      finder.discovery.intervalMs,
      12000,
      'the backoff is capped at the maximum cadence'
    );

    const secondRollout = writeRollout(home, {
      sessionId: '019d729a-1b73-7cc0-b738-fd0ca9f9c6f3',
      cwd,
    });
    const switched = await finder.check(true);
    assert.ok(switched, 'the newer rollout must take over the binding');
    assert.equal(switched.path, fs.realpathSync(secondRollout));
    assert.equal(
      finder.discovery.intervalMs,
      4000,
      'a binding change restores the base cadence'
    );
  }
} finally {
  if (originalCodexHome === undefined) {
    delete process.env.CODEX_HOME;
  } else {
    process.env.CODEX_HOME = originalCodexHome;
  }
  if (originalSessionsPath === undefined) {
    delete process.env.CODEX_SESSIONS_PATH;
  } else {
    process.env.CODEX_SESSIONS_PATH = originalSessionsPath;
  }
  if (originalMainPane === undefined) {
    delete process.env.CODEX_HUD_MAIN_PANE;
  } else {
    process.env.CODEX_HUD_MAIN_PANE = originalMainPane;
  }
}

// Shared daemon clients from other panes can disappear while our own pane
// and the daemon are still live. Retire them before the next history query.
{
  const finder = new SessionFinder('/work');
  const pid = String(process.pid);
  const snapshot = { processIds: [pid], commands: ['codex'], codexPids: [pid],
    daemonPids: [String(process.ppid)], tuiPids: [pid, '2147483647'], multipleTmuxServers: false };
  const now = Date.now();
  finder.processTree = { capturedAtMs: now, snapshot };
  const current = await finder.getProcessTree(pid, now + 100);
  assert.deepEqual(current.tuiPids, [pid]);
  assert.equal(current.commands, snapshot.commands, 'removing a departed peer needs no new ps walk');
  assert.equal(snapshot.tuiPids.length, 2, 'do not mutate a previous ownership proof');
  assert.equal(await finder.getProcessTree(pid, now + 200), current, 'stable live clients reuse the snapshot');
}

// A forced check requested while a poll is in flight must complete with
// the new selection. A rejected poll cannot swallow the queued recheck.
for (const outcome of ['resolve', 'reject', 'stop']) {
  const finder = new SessionFinder('/work');
  const calls = [];
  let finish;
  finder.runCheck = force => {
    calls.push(force);
    if (force) return { sessionId: 'new' };
    return new Promise((resolve, reject) => {
      finish = () => outcome === 'reject' ? reject(new Error('poll failed')) : resolve({ sessionId: 'old' });
    });
  };
  const poll = finder.check();
  await Promise.resolve();
  assert.equal(finder.check(), poll);
  const forced = finder.check(true);
  for (let i = 0; i < 20; i++) assert.equal(finder.check(true), forced);
  if (outcome === 'stop') finder.stop();
  finish();
  assert.equal((await poll)?.sessionId, outcome === 'reject' ? undefined : 'old');
  assert.equal((await forced)?.sessionId, outcome === 'stop' ? 'old' : 'new');
  assert.equal(finder.getDiagnostics().error, null);
  assert.deepEqual(calls, outcome === 'stop' ? [false] : [false, true]);
}

// An add event can arrive during the asynchronous lookup that first
// discovers there is no rollout. The queued pass must invalidate that miss.
{
  const finder = new SessionFinder('/work');
  const id = '019d7291-a135-7fe1-b46f-8f3eca4fa451';
  let finish;
  finder.resolvePaneThreadBinding = async () => {
    if (!finish) {
      await new Promise(resolve => { finish = resolve; });
      finder.threadFactsCache.set(id, { rank: 0, rolloutPath: null, isSubagent: false, fetchedAt: Date.now() });
    }
    return { threadId: null, keepCurrent: false, daemonClient: true };
  };
  const saved = process.env.CODEX_HUD_MAIN_PANE;
  process.env.CODEX_HUD_MAIN_PANE = '%412';
  try {
    const running = finder.check(true);
    await Promise.resolve();
    finder.currentThreadId = id;
    const appeared = finder.noteRolloutAppeared('/tmp/rollout-2026-10-31T10-00-00-' + id + '.jsonl');
    finish();
    await running;
    assert.equal(await appeared, true);
    assert.equal(finder.threadFactsCache.has(id), false, 'late negative facts are cleared on replay');
    assert.equal(finder.getDiagnostics().error, null);
  } finally {
    if (saved === undefined) delete process.env.CODEX_HUD_MAIN_PANE;
    else process.env.CODEX_HUD_MAIN_PANE = saved;
  }
}

console.log('test-session-finder-scan-cache: PASS');
