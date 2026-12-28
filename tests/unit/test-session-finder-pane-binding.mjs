import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { SessionFinder } from '../../dist/collectors/session-finder.js';
import { executeSql } from '../helpers/sqlite.mjs';

function makeTempCodexHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-session-finder-'));
}

function todayParts() {
  const now = new Date();
  const year = now.getFullYear().toString();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return { year, month, day };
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

function writeRollout(home, { sessionId, cwd, fileOffsetMinutes = 0, modifiedAt, extraLines = [] }) {
  const { year, month, day } = todayParts();
  const dir = path.join(home, 'sessions', year, month, day);
  fs.mkdirSync(dir, { recursive: true });

  const filePath = path.join(dir, `rollout-${rolloutTimestampLabel(fileOffsetMinutes)}-${sessionId}.jsonl`);
  const lines = [
    JSON.stringify({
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
    }),
    ...extraLines.map((line) => JSON.stringify(line)),
  ];

  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');

  if (modifiedAt) {
    fs.utimesSync(filePath, modifiedAt, modifiedAt);
  }

  return filePath;
}

function writeSnapshot(
  home,
  threadId,
  paneId,
  nonce,
  assignment = `export TMUX_PANE='${paneId}'`
) {
  const dir = path.join(home, 'shell_snapshots');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${threadId}.${nonce}.sh`);
  fs.writeFileSync(
    filePath,
    [
      '# Snapshot file',
      assignment,
      "export PATH='/usr/bin'",
      '',
    ].join('\n'),
    'utf8'
  );
  return filePath;
}

function sql(value) {
  return String(value).replaceAll("'", "''");
}

function writeLogsDb(home, rows) {
  const dbPath = path.join(home, 'logs_2.sqlite');
  const statements = [
    `CREATE TABLE logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      ts_nanos INTEGER NOT NULL,
      level TEXT NOT NULL,
      target TEXT NOT NULL,
      feedback_log_body TEXT,
      thread_id TEXT,
      process_uuid TEXT
    );`,
    ...rows.map(
      (row, index) =>
        `INSERT INTO logs (ts, ts_nanos, level, target, feedback_log_body, thread_id, process_uuid)
         VALUES (${row.ts}, ${index}, 'INFO', 'codex_otel.log_only', '${sql(row.body)}', '${sql(row.threadId)}', ${row.processUuid ? `'${sql(row.processUuid)}'` : 'NULL'});`
    ),
  ];

  executeSql(dbPath, statements.join('\n'));
  return dbPath;
}

function appendLogRow(home, row, tsNanos = 0) {
  const dbPath = path.join(home, 'logs_2.sqlite');
  executeSql(
    dbPath,
    `INSERT INTO logs (ts, ts_nanos, level, target, feedback_log_body, thread_id, process_uuid)
     VALUES (${row.ts}, ${tsNanos}, 'INFO', 'codex_otel.log_only', '${sql(row.body ?? '')}', '${sql(row.threadId)}', ${row.processUuid ? `'${sql(row.processUuid)}'` : 'NULL'});`,
  );
}

function clearLogRows(home) {
  const dbPath = path.join(home, 'logs_2.sqlite');
  executeSql(dbPath, 'DELETE FROM logs;');
}

function writeStateDb(home, { threads = [], edges = [] } = {}) {
  const dbPath = path.join(home, 'state_5.sqlite');
  const statements = [
    `CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      thread_source TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0
    );`,
    `CREATE TABLE thread_spawn_edges (
      parent_thread_id TEXT NOT NULL,
      child_thread_id TEXT NOT NULL PRIMARY KEY,
      status TEXT NOT NULL
    );`,
    ...threads.map(
      (thread) =>
        `INSERT INTO threads (id, rollout_path, thread_source, archived)
         VALUES ('${sql(thread.id)}', '${sql(thread.rolloutPath ?? '')}', '${sql(thread.threadSource ?? 'user')}', ${thread.archived ? 1 : 0});`
    ),
    ...edges.map(
      (edge) =>
        `INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id, status)
         VALUES ('${sql(edge.parent)}', '${sql(edge.child)}', '${sql(edge.status ?? 'open')}');`
    ),
  ];

  executeSql(dbPath, statements.join('\n'));
  return dbPath;
}

function installFakeTmux(panePids, psOutput = '') {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-fake-tmux-'));
  const scriptPath = path.join(binDir, 'tmux');
  const cases = Object.entries(panePids)
    .map(
      ([pane, pid]) => `
if [[ "$target" == "${pane}" && "$format" == "#{pane_pid}" ]]; then
  echo "${pid}"
  exit 0
fi`
    )
    .join('\n');

  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash
if [[ "\${1:-}" == "display" ]]; then
  target=""
  format=""
  while [[ "\${1:-}" != "" ]]; do
    case "$1" in
      -t)
        shift
        target="\${1:-}"
        ;;
      '#{pane_pid}')
        format="$1"
        ;;
    esac
    shift || true
  done
${cases}
fi
exit 1
`,
    'utf8'
  );
  fs.chmodSync(scriptPath, 0o755);

  const psPath = path.join(binDir, 'ps');
  const resolvedPsOutput =
    psOutput ||
    Object.values(panePids)
      .map((pid) => `${pid} 1 fake-process-${pid}`)
      .join('\n');
  fs.writeFileSync(
    psPath,
    `#!/usr/bin/env bash
cat <<'PS_OUTPUT'
${resolvedPsOutput}
PS_OUTPUT
`,
    'utf8'
  );
  fs.chmodSync(psPath, 0o755);

  process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ''}`;
  return () => {
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
    fs.rmSync(binDir, { recursive: true, force: true });
  };
}

function snapshotNonce(date = new Date()) {
  return BigInt(date.getTime()) * 1_000_000n;
}

const originalCodexHome = process.env.CODEX_HOME;
const originalMainPane = process.env.CODEX_HUD_MAIN_PANE;
const originalSessionsPath = process.env.CODEX_SESSIONS_PATH;
const originalPath = process.env.PATH;

try {
  {
    const home = makeTempCodexHome();
    const cwd = path.join(home, 'project');
    fs.mkdirSync(cwd);
    const savedTmux = process.env.TMUX;
    const single = installFakeTmux({ '%0': 101 }, '101 1 -zsh');
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%0';
    const a = 'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa';
    const b = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb';
    const t = snapshotNonce();
    for (const sessionId of [a, b]) writeRollout(home, { sessionId, cwd });
    const dir = path.join(fs.realpathSync(home), 'shell_snapshots');
    const originalOpen = fs.openSync;
    let reads = 0;
    const flagsSeen = new Set();
    fs.openSync = function(file, flags, ...args) {
      if (typeof file === 'string' && file.startsWith(dir + path.sep) &&
        (flags === 'r' || (typeof flags === 'number' && !(flags & fs.constants.O_WRONLY)))) {
        reads++;
        flagsSeen.add(flags);
      }
      return originalOpen.call(this, file, flags, ...args);
    };
    syncBuiltinESMExports();
    try {
      const first = writeSnapshot(home, a, '%0', t);
      const second = writeSnapshot(home, b, '%0', t + 1n);
      process.env.TMUX = '/tmp/server,a,1000,0';
      assert.equal(await new SessionFinder(cwd).check(true), null, 'serverless legacy snapshots conflict');
      fs.writeFileSync(first, "declare -x TMUX='/tmp/server,a,1000,2'\nexport TMUX_PANE='%0'\n");
      fs.writeFileSync(second, "export TMUX='/tmp/server-b,2000,0'\nexport TMUX_PANE='%0'\n");
      const finder = new SessionFinder(cwd);
      assert.equal((await finder.check(true))?.sessionId, a, 'the original server owns its pane even after a session move');
      const initial = reads;
      assert.ok(initial >= 2 && [...flagsSeen].every(flags => flags & fs.constants.O_NONBLOCK),
        'a FIFO replacing a snapshot after stat cannot block the HUD at open');
      finder.setIdleFor(600_000);
      await finder.check(true);
      assert.equal(reads, initial, 'unchanged files are not reread on a full deep-idle check');
      fs.writeFileSync(second, "declare -x TMUX='/tmp/server,a,1000,2'\nexport TMUX_PANE='%0'\n");
      assert.equal((await finder.check(true))?.sessionId, b, 'in-place rewrites invalidate the owner cache');
      assert.equal(reads, initial + 1);
      const replacement = fs.readFileSync(first, 'utf8').replace('1000', '3000');
      fs.writeFileSync(first + '.new', replacement);
      fs.renameSync(first + '.new', first);
      process.env.TMUX = '/tmp/server,a,3000,0';
      assert.equal((await finder.check())?.sessionId, a, 'a reused socket/pane under a new server PID immediately resets the high-water mark');
      fs.unlinkSync(first);
      fs.writeFileSync(second, "export TMUX_PANE='%0'\n");
      process.env.TMUX = '/tmp/server,a,1000,0';
      const many = installFakeTmux({ '%0': 101 }, '1000 1 tmux: server\n101 1000 -zsh\n2000 1 /usr/bin/tmux -L other new\n102 2000 -zsh');
      try { assert.equal(await new SessionFinder(cwd).check(true), null, 'two live servers cannot attribute one legacy %0 snapshot'); }
      finally { many(); }
    } finally {
      fs.openSync = originalOpen;
      syncBuiltinESMExports();
      if (savedTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = savedTmux;
      single();
      fs.rmSync(home, { recursive: true, force: true });
    }
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%70';

    const modifiedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const rolloutPath = writeRollout(home, {
      sessionId: '019d7291-a135-7fe1-b46f-8f3eca4fa451',
      cwd,
      modifiedAt,
    });

    const finder = new SessionFinder(cwd, undefined, new Date());
    const resolved = await finder.check();
    assert.equal(resolved, null, 'a known pane waits for ownership evidence');
    process.env.CODEX_HUD_MAIN_PANE = '%71';
    const other = new SessionFinder(cwd, undefined, new Date());
    assert.equal(await other.check(), null, 'another pane in the same cwd must not claim this rollout either');
    process.env.CODEX_HUD_MAIN_PANE = '%70';
    writeSnapshot(home, '019d7291-a135-7fe1-b46f-8f3eca4fa451', '%70', snapshotNonce());
    assert.equal((await finder.check(true))?.path, fs.realpathSync(rolloutPath), 'exact pane evidence recovers binding');
    delete process.env.CODEX_HUD_MAIN_PANE;
    assert.equal((await new SessionFinder(cwd).check())?.path, fs.realpathSync(rolloutPath), 'standalone discovery remains supported');
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%70';

    const launchThread = '019d7291-a135-7fe1-b46f-8f3eca4fa451';
    const latestThread = '019d7295-3ef8-7292-a039-fdf7ecd4f53e';
    const targetStartTime = new Date(Date.now() - 4 * 60 * 60 * 1000);

    const launchRollout = writeRollout(home, {
      sessionId: launchThread,
      cwd,
      fileOffsetMinutes: -240,
      modifiedAt: new Date(Date.now() - 4 * 60 * 60 * 1000),
    });
    writeRollout(home, {
      sessionId: latestThread,
      cwd,
      modifiedAt: new Date(),
    });

    const finder = new SessionFinder(cwd, undefined, targetStartTime);
    const resolved = await finder.check();
    assert.equal(resolved, null, 'cwd and launch time cannot replace missing or stale pane ownership');
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%70';

    const staleBoundThread = '019d7291-a135-7fe1-b46f-8f3eca4fa451';
    const freshThread = '019d7295-3ef8-7292-a039-fdf7ecd4f53e';
    const targetStartTime = new Date();

    writeRollout(home, {
      sessionId: staleBoundThread,
      cwd,
      fileOffsetMinutes: -120,
      modifiedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });
    const freshRollout = writeRollout(home, {
      sessionId: freshThread,
      cwd,
      modifiedAt: new Date(),
    });
    writeSnapshot(home, staleBoundThread, '%70', 1775743639864947215n);

    const finder = new SessionFinder(cwd, undefined, targetStartTime);
    const resolved = await finder.check();
    assert.equal(resolved, null, 'cwd and launch time cannot replace missing or stale pane ownership');
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%70';

    const staleBoundThread = '019d7291-a135-7fe1-b46f-8f3eca4fa451';
    const earlierThread = '019d7295-3ef8-7292-a039-fdf7ecd4f53e';
    const latestThread = '019d729a-1b73-7cc0-b738-fd0ca9f9c6f3';
    const targetStartTime = new Date(Date.now() - 4 * 60 * 60 * 1000);

    writeRollout(home, {
      sessionId: staleBoundThread,
      cwd,
      fileOffsetMinutes: -360,
      modifiedAt: new Date(Date.now() - 6 * 60 * 60 * 1000),
    });
    const earlierRollout = writeRollout(home, {
      sessionId: earlierThread,
      cwd,
      fileOffsetMinutes: -235,
      modifiedAt: new Date(Date.now() - 235 * 60 * 1000),
    });
    writeRollout(home, {
      sessionId: latestThread,
      cwd,
      modifiedAt: new Date(),
    });
    writeSnapshot(home, staleBoundThread, '%70', 1775743639864947216n);

    const finder = new SessionFinder(cwd, undefined, targetStartTime);
    const resolved = await finder.check();
    assert.equal(resolved, null, 'cwd and launch time cannot replace missing or stale pane ownership');
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%70';

    const previousThread = '019d7291-a135-7fe1-b46f-8f3eca4fa451';
    const targetStartTime = new Date();

    writeRollout(home, {
      sessionId: previousThread,
      cwd,
      fileOffsetMinutes: -120,
      modifiedAt: new Date(),
    });

    const finder = new SessionFinder(cwd, undefined, targetStartTime);
    const resolved = await finder.check();
    assert.equal(
      resolved,
      null,
      'fresh HUD launch should not show a previous active rollout before pane binding is available'
    );
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%70';

    const firstThread = '019d7291-a135-7fe1-b46f-8f3eca4fa451';
    const secondThread = '019d7295-3ef8-7292-a039-fdf7ecd4f53e';
    const targetStartTime = new Date();

    writeRollout(home, {
      sessionId: firstThread,
      cwd,
      modifiedAt: new Date(),
    });
    writeRollout(home, {
      sessionId: secondThread,
      cwd,
      modifiedAt: new Date(),
    });

    const finder = new SessionFinder(cwd, undefined, targetStartTime);
    const resolved = await finder.check();
    assert.equal(
      resolved,
      null,
      'ambiguous same-directory launch candidates should not bind to an arbitrary active session'
    );
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%70';

    const boundThread = '019d7291-a135-7fe1-b46f-8f3eca4fa451';
    const newerThread = '019d7295-3ef8-7292-a039-fdf7ecd4f53e';
    const targetStartTime = new Date();

    const boundRollout = writeRollout(home, {
      sessionId: boundThread,
      cwd,
      modifiedAt: new Date(Date.now() - 60 * 1000),
    });
    writeRollout(home, {
      sessionId: newerThread,
      cwd,
      fileOffsetMinutes: 1,
      modifiedAt: new Date(),
    });
    writeSnapshot(home, boundThread, '%70', snapshotNonce(targetStartTime));

    const finder = new SessionFinder(cwd, undefined, targetStartTime);
    const resolved = await finder.check();
    assert.ok(resolved, 'expected fresh pane snapshot to resolve its bound rollout');
    assert.equal(
      resolved.path,
      fs.realpathSync(boundRollout),
      'fresh pane snapshot should keep each HUD on its own session even when another rollout is newer'
    );
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%70';

    const activeThread = '019d7291-a135-7fe1-b46f-8f3eca4fa451';
    const boundThread = '019d7295-3ef8-7292-a039-fdf7ecd4f53e';

    writeRollout(home, {
      sessionId: activeThread,
      cwd,
      modifiedAt: new Date(),
    });
    const boundRollout = writeRollout(home, {
      sessionId: boundThread,
      cwd,
      fileOffsetMinutes: -1,
      modifiedAt: new Date(Date.now() - 5 * 60 * 1000),
    });
    writeSnapshot(home, boundThread, '%70', 1775743876858615370n);

    const finder = new SessionFinder(cwd);
    const resolved = await finder.check();
    assert.ok(resolved, 'expected a pane-bound session to resolve');
    assert.equal(
      resolved.path,
      fs.realpathSync(boundRollout),
      'pane-bound shell snapshot should override the newest unrelated rollout'
    );
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%70';

    const oldThread = '019d7296-3ef8-7292-a039-fdf7ecd4f53e';
    const newThread = '019d7297-3ef8-7292-a039-fdf7ecd4f53e';
    const targetStartTime = new Date();
    const oldRollout = writeRollout(home, {
      sessionId: oldThread,
      cwd,
      modifiedAt: new Date(Date.now() - 60_000),
    });
    const newRollout = writeRollout(home, {
      sessionId: newThread,
      cwd,
      fileOffsetMinutes: 1,
      modifiedAt: new Date(),
    });
    const oldSnapshot = writeSnapshot(
      home,
      oldThread,
      '%70',
      snapshotNonce(targetStartTime)
    );

    const finder = new SessionFinder(cwd, undefined, targetStartTime);
    const initial = await finder.check();
    assert.ok(initial, 'expected the initial pane snapshot to resolve');
    assert.equal(
      initial.path,
      fs.realpathSync(oldRollout),
      'the initial snapshot should establish the old thread binding'
    );

    const newSnapshot = writeSnapshot(
      home,
      newThread,
      '%70',
      snapshotNonce(new Date(targetStartTime.getTime() + 1_000))
    );
    const advanced = await finder.check(true);
    assert.ok(advanced, 'expected a strictly newer pane snapshot to resolve');
    assert.equal(
      advanced.path,
      fs.realpathSync(newRollout),
      'a higher snapshot nonce should advance the exact thread binding'
    );

    fs.unlinkSync(newSnapshot);
    const retained = await finder.check(true);
    assert.ok(retained, 'expected the advanced binding to survive snapshot cleanup');
    assert.equal(
      retained.path,
      fs.realpathSync(newRollout),
      'an older snapshot left on disk must not roll the pane back'
    );
    assert.ok(
      fs.existsSync(oldSnapshot),
      'the older snapshot fixture must remain on disk'
    );
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%70';

    const exactThread = '019d7298-3ef8-7292-a039-fdf7ecd4f53e';
    const unrelatedThread = '019d7299-3ef8-7292-a039-fdf7ecd4f53e';
    const targetStartTime = new Date();
    const snapshotPath = writeSnapshot(
      home,
      exactThread,
      '%70',
      snapshotNonce(targetStartTime)
    );
    const finder = new SessionFinder(cwd, undefined, targetStartTime);

    assert.equal(
      await finder.check(),
      null,
      'an exact pane snapshot may arrive before its rollout is visible'
    );
    fs.unlinkSync(snapshotPath);

    writeRollout(home, {
      sessionId: unrelatedThread,
      cwd,
      modifiedAt: new Date(),
    });
    const exactRollout = writeRollout(home, {
      sessionId: exactThread,
      cwd,
      fileOffsetMinutes: 1,
      modifiedAt: new Date(),
    });
    await finder.noteRolloutAppeared(exactRollout);

    const resolved = finder.getCurrentSession();
    assert.ok(resolved, 'expected the delayed exact rollout to resolve immediately');
    assert.equal(
      resolved.path,
      fs.realpathSync(exactRollout),
      'snapshot loss must not replace the accepted exact thread with a closer unrelated rollout'
    );
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;

    const paneOneThread = '019d729a-3ef8-7292-a039-fdf7ecd4f53e';
    const paneTwoThread = '019d729b-3ef8-7292-a039-fdf7ecd4f53e';
    const targetStartTime = new Date();
    const paneOneRollout = writeRollout(home, {
      sessionId: paneOneThread,
      cwd,
      modifiedAt: new Date(Date.now() - 60_000),
    });
    const paneTwoRollout = writeRollout(home, {
      sessionId: paneTwoThread,
      cwd,
      fileOffsetMinutes: 1,
      modifiedAt: new Date(),
    });
    writeSnapshot(
      home,
      paneOneThread,
      '%70',
      snapshotNonce(new Date(targetStartTime.getTime() + 2_000))
    );
    writeSnapshot(
      home,
      paneTwoThread,
      '%72',
      snapshotNonce(new Date(targetStartTime.getTime() + 1_000))
    );

    const finder = new SessionFinder(cwd, undefined, targetStartTime);
    process.env.CODEX_HUD_MAIN_PANE = '%70';
    const paneOne = await finder.check();
    assert.ok(paneOne, 'expected pane one to establish a binding');
    assert.equal(paneOne.path, fs.realpathSync(paneOneRollout));

    process.env.CODEX_HUD_MAIN_PANE = '%72';
    const paneTwo = await finder.check(true);
    assert.ok(paneTwo, 'expected the same finder to resolve after a pane switch');
    assert.equal(
      paneTwo.path,
      fs.realpathSync(paneTwoRollout),
      'pane changes must reset snapshot high-water state even when the new nonce is lower'
    );
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;

    const paneOneThread = '019d7291-a135-7fe1-b46f-8f3eca4fa451';
    const paneTwoThread = '019d7295-3ef8-7292-a039-fdf7ecd4f53e';

    const paneOneRollout = writeRollout(home, {
      sessionId: paneOneThread,
      cwd,
      modifiedAt: new Date(Date.now() - 60 * 1000),
    });
    const paneTwoRollout = writeRollout(home, {
      sessionId: paneTwoThread,
      cwd,
      fileOffsetMinutes: -1,
      modifiedAt: new Date(),
    });

    writeSnapshot(home, paneOneThread, '%70', 1775743639864947215n);
    writeSnapshot(home, paneTwoThread, '%72', 1775743876858615370n);

    process.env.CODEX_HUD_MAIN_PANE = '%70';
    const finderOne = new SessionFinder(cwd);
    const resultOne = await finderOne.check();
    assert.ok(resultOne, 'expected pane one to resolve');
    assert.equal(
      resultOne.path,
      fs.realpathSync(paneOneRollout),
      'pane one should stay on its own thread'
    );

    process.env.CODEX_HUD_MAIN_PANE = '%72';
    const finderTwo = new SessionFinder(cwd);
    const resultTwo = await finderTwo.check();
    assert.ok(resultTwo, 'expected pane two to resolve');
    assert.equal(
      resultTwo.path,
      fs.realpathSync(paneTwoRollout),
      'pane two should stay on its own thread'
    );
  }

  // Exported TMUX_PANE syntax varies across shells. All supported forms must
  // bind to the exact pane rollout without accepting non-exported/decoy names.
  for (const assignment of [
    'declare -x TMUX_PANE="%70"',
    'declare -rx TMUX_PANE="%70"',
    "declare -ax TMUX_PANE='%70'",
    'typeset -x TMUX_PANE=%70',
    'typeset -gx TMUX_PANE="%70"',
    'TMUX_PANE=%70',
  ]) {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%70';

    const threadId = '019d7291-a135-7fe1-b46f-8f3eca4fa451';
    const rolloutPath = writeRollout(home, {
      sessionId: threadId,
      cwd,
      modifiedAt: new Date(),
    });
    writeSnapshot(home, threadId, '%70', 1775743876858615370n, assignment);

    const resolved = await new SessionFinder(cwd).check();
    assert.ok(resolved, `expected snapshot form to resolve: ${assignment}`);
    assert.equal(
      resolved.path,
      fs.realpathSync(rolloutPath),
      `snapshot form should bind to its rollout: ${assignment}`
    );
  }

  for (const assignment of [
    "export OLD_TMUX_PANE='%70'",
    'declare -r TMUX_PANE="%70"',
  ]) {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%70';

    const threadId = '019d7291-a135-7fe1-b46f-8f3eca4fa451';
    const targetStartTime = new Date();
    writeRollout(home, {
      sessionId: threadId,
      cwd,
      fileOffsetMinutes: -120,
      modifiedAt: new Date(),
    });
    writeSnapshot(home, threadId, '%70', snapshotNonce(targetStartTime), assignment);

    assert.equal(
      await new SessionFinder(cwd, undefined, targetStartTime).check(),
      null,
      `non-exported or decoy snapshot must not bind: ${assignment}`
    );
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;
    process.env.CODEX_HUD_MAIN_PANE = '%70';

    const threadId = '019eb165-2031-79a1-bb82-9f59b0dc4c0a';
    const targetStartTime = new Date();
    writeSnapshot(home, threadId, '%70', snapshotNonce(targetStartTime));
    writeLogsDb(home, [
      {
        threadId,
        ts: Math.floor(targetStartTime.getTime() / 1000),
        body:
          `session_loop{thread_id=${threadId}}:` +
          `turn{model=gpt-5.5 codex.turn.reasoning_effort=medium}:` +
          `run_sampling_request{cwd=${cwd}}`,
      },
    ]);

    const finder = new SessionFinder(cwd, undefined, targetStartTime);
    const resolved = await finder.check();
    assert.ok(
      resolved,
      'fresh pane snapshot should resolve sqlite-backed Codex threads even when no rollout exists'
    );
    assert.equal(resolved.sessionId, threadId);
    assert.equal(
      resolved.metadata?.model,
      'gpt-5.5',
      'sqlite-backed thread should expose model metadata for HUD rendering'
    );
    assert.equal(
      resolved.metadata?.reasoningEffort,
      'medium',
      'sqlite-backed thread should expose reasoning effort metadata for HUD rendering'
    );
  }

  {
    const home = makeTempCodexHome();
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
    process.env.CODEX_HOME = home;
    delete process.env.CODEX_SESSIONS_PATH;

    const paneOneThread = '019eb165-2031-79a1-bb82-9f59b0dc4c0a';
    const paneTwoThread = '019eb166-2d2c-7c42-83ec-7ef750c43e18';
    const now = new Date();
    writeSnapshot(home, paneOneThread, '%70', snapshotNonce(now));
    writeSnapshot(home, paneTwoThread, '%72', snapshotNonce(now));
    writeLogsDb(home, [
      {
        threadId: paneOneThread,
        ts: Math.floor(now.getTime() / 1000),
        body: `turn{model=gpt-5.5 codex.turn.reasoning_effort=low}:run_sampling_request{cwd=${cwd}}`,
      },
      {
        threadId: paneTwoThread,
        ts: Math.floor(now.getTime() / 1000),
        body: `turn{model=gpt-5.5 codex.turn.reasoning_effort=high}:run_sampling_request{cwd=${cwd}}`,
      },
    ]);

    process.env.CODEX_HUD_MAIN_PANE = '%70';
    const finderOne = new SessionFinder(cwd, undefined, now);
    const resultOne = await finderOne.check();
    assert.ok(resultOne, 'expected sqlite-backed pane one to resolve');
    assert.equal(
      resultOne.sessionId,
      paneOneThread,
      'sqlite-backed pane one should stay on its own thread'
    );
    assert.equal(resultOne.metadata?.reasoningEffort, 'low');

    process.env.CODEX_HUD_MAIN_PANE = '%72';
    const finderTwo = new SessionFinder(cwd, undefined, now);
    const resultTwo = await finderTwo.check();
    assert.ok(resultTwo, 'expected sqlite-backed pane two to resolve');
    assert.equal(
      resultTwo.sessionId,
      paneTwoThread,
      'sqlite-backed pane two should stay on its own thread'
    );
    assert.equal(resultTwo.metadata?.reasoningEffort, 'high');
  }

  {
    const cleanupTmux = installFakeTmux({ '%70': '11111' });
    try {
      const home = makeTempCodexHome();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
      fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
      process.env.CODEX_HOME = home;
      delete process.env.CODEX_SESSIONS_PATH;
      process.env.CODEX_HUD_MAIN_PANE = '%70';

      const olderThread = '019eb165-2031-79a1-bb82-9f59b0dc4c0a';
      const latestThread = '019eb166-2d2c-7c42-83ec-7ef750c43e18';
      const now = new Date();
      writeLogsDb(home, [
        {
          threadId: olderThread,
          processUuid: 'pid:11111:older',
          ts: Math.floor(now.getTime() / 1000) - 60,
          body: `turn{model=gpt-5.5 codex.turn.reasoning_effort=low}:run_sampling_request{cwd=${cwd}}`,
        },
        {
          threadId: latestThread,
          processUuid: 'pid:11111:latest',
          ts: Math.floor(now.getTime() / 1000),
          body: `turn{model=gpt-5.5 codex.turn.reasoning_effort=high}:run_sampling_request{cwd=${cwd}}`,
        },
      ]);

      const finder = new SessionFinder(cwd, undefined, now);
      const resolved = await finder.check();
      assert.ok(
        resolved,
        'missing shell snapshot should resolve the latest sqlite thread for the bound pane process'
      );
      assert.equal(resolved.sessionId, latestThread);
      assert.equal(resolved.metadata?.reasoningEffort, 'high');
    } finally {
      cleanupTmux();
    }
  }

  {
    const cleanupTmux = installFakeTmux({ '%70': '11111' });
    try {
      const home = makeTempCodexHome();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
      fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
      process.env.CODEX_HOME = home;
      delete process.env.CODEX_SESSIONS_PATH;
      process.env.CODEX_HUD_MAIN_PANE = '%70';

      const previousThread = '019eb165-2031-79a1-bb82-9f59b0dc4c0a';
      const currentThread = '019eb166-2d2c-7c42-83ec-7ef750c43e18';
      const now = new Date();
      writeSnapshot(home, previousThread, '%70', snapshotNonce(now));
      const currentRollout = writeRollout(home, {
        sessionId: currentThread,
        cwd,
        modifiedAt: now,
      });
      writeLogsDb(home, [
        {
          threadId: previousThread,
          processUuid: 'pid:99999:previous',
          ts: Math.floor(now.getTime() / 1000) - 60,
          body: `turn{model=gpt-5.5 codex.turn.reasoning_effort=low}:run_sampling_request{cwd=${cwd}}`,
        },
        {
          threadId: currentThread,
          processUuid: 'pid:11111:current',
          ts: Math.floor(now.getTime() / 1000),
          body: `turn{model=gpt-5.5 codex.turn.reasoning_effort=high}:run_sampling_request{cwd=${cwd}}`,
        },
      ]);

      const finder = new SessionFinder(cwd, undefined, now);
      const resolved = await finder.check();
      assert.ok(resolved, 'expected current pane process to resolve a session');
      assert.equal(
        resolved.sessionId,
        currentThread,
        'current pane process should override a stale shell snapshot for another thread'
      );
      assert.equal(
        resolved.path,
        fs.realpathSync(currentRollout),
        'current pane process should bind to the normal rollout when it exists'
      );
    } finally {
      cleanupTmux();
    }
  }

  {
    const cleanupTmux = installFakeTmux({ '%70': '11111', '%72': '22222' });
    try {
      const home = makeTempCodexHome();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
      fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
      process.env.CODEX_HOME = home;
      delete process.env.CODEX_SESSIONS_PATH;

      const paneOneThread = '019eb165-2031-79a1-bb82-9f59b0dc4c0a';
      const paneTwoThread = '019eb166-2d2c-7c42-83ec-7ef750c43e18';
      const now = new Date();
      writeLogsDb(home, [
        {
          threadId: paneOneThread,
          processUuid: 'pid:11111:pane-one',
          ts: Math.floor(now.getTime() / 1000),
          body: `turn{model=gpt-5.5 codex.turn.reasoning_effort=low}:run_sampling_request{cwd=${cwd}}`,
        },
        {
          threadId: paneTwoThread,
          processUuid: 'pid:22222:pane-two',
          ts: Math.floor(now.getTime() / 1000),
          body: `turn{model=gpt-5.5 codex.turn.reasoning_effort=high}:run_sampling_request{cwd=${cwd}}`,
        },
      ]);

      process.env.CODEX_HUD_MAIN_PANE = '%70';
      const finderOne = new SessionFinder(cwd, undefined, now);
      const resultOne = await finderOne.check();
      assert.ok(resultOne, 'expected pane one process to resolve');
      assert.equal(
        resultOne.sessionId,
        paneOneThread,
        'pane one process should stay on its own sqlite thread'
      );

      process.env.CODEX_HUD_MAIN_PANE = '%72';
      const finderTwo = new SessionFinder(cwd, undefined, now);
      const resultTwo = await finderTwo.check();
      assert.ok(resultTwo, 'expected pane two process to resolve');
      assert.equal(
        resultTwo.sessionId,
        paneTwoThread,
        'pane two process should stay on its own sqlite thread'
      );
    } finally {
      cleanupTmux();
    }
  }

  {
    const cleanupTmux = installFakeTmux(
      { '%70': '11110' },
      [
        '11110 1 /bin/zsh',
        '11111 11110 node /path/to/codex',
        '11112 11111 /path/to/codex-rust',
      ].join('\n')
    );
    try {
      const home = makeTempCodexHome();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
      fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
      process.env.CODEX_HOME = home;
      delete process.env.CODEX_SESSIONS_PATH;
      process.env.CODEX_HUD_MAIN_PANE = '%70';

      const threadId = '019eb166-2d2c-7c42-83ec-7ef750c43e18';
      const now = new Date();
      writeLogsDb(home, [
        {
          threadId,
          processUuid: 'pid:11112:child-process',
          ts: Math.floor(now.getTime() / 1000),
          body: `turn{model=gpt-5.5 codex.turn.reasoning_effort=medium}:run_sampling_request{cwd=${cwd}}`,
        },
      ]);

      const finder = new SessionFinder(cwd, undefined, now);
      const resolved = await finder.check();
      assert.ok(
        resolved,
        'pane process fallback should inspect child processes because Codex logs use the Rust child pid'
      );
      assert.equal(resolved.sessionId, threadId);
    } finally {
      cleanupTmux();
    }
  }

  {
    const sessionStartHook =
      `hooks.SessionStart=[{hooks=[{type="command",command='''/hooks/session-start'''}]}]`;
    const stopHook =
      `hooks.Stop=[{hooks=[{type="command",command='''/hooks/stop'''}]}]`;
    const hookFlags = `--enable hooks -c ${sessionStartHook} -c ${stopHook}`;
    const cleanupTmux = installFakeTmux(
      { '%70': '11110' },
      [
        '11110 1 /bin/zsh',
        `11111 11110 node /path/to/codex ${hookFlags}`,
        `11112 11111 /path/to/codex ${hookFlags}`,
      ].join('\n')
    );
    try {
      const home = makeTempCodexHome();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
      fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
      process.env.CODEX_HOME = home;
      delete process.env.CODEX_SESSIONS_PATH;
      process.env.CODEX_HUD_MAIN_PANE = '%70';

      const finder = new SessionFinder(cwd, undefined, new Date());
      await finder.check();
      assert.deepEqual(
        finder.getRuntimeHookOverrides(),
        [sessionStartHook, stopHook].sort(),
        'pane process discovery should expose one deduplicated runtime hook set'
      );
      assert.equal(
        finder.getRuntimeHooksEnabled(),
        true,
        'pane process discovery should preserve the explicit runtime enable state'
      );
    } finally {
      cleanupTmux();
    }
  }

  {
    // Internal helper threads (memories/compaction: no rollout file, no state
    // row) must never steal the binding from an established session.
    const cleanupTmux = installFakeTmux({ '%70': '11111' });
    try {
      const home = makeTempCodexHome();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
      fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
      process.env.CODEX_HOME = home;
      delete process.env.CODEX_SESSIONS_PATH;
      process.env.CODEX_HUD_MAIN_PANE = '%70';

      const userThread = '019eb200-0000-7000-8000-000000000001';
      const internalThread = '019eb200-0000-7000-8000-000000000002';
      const now = new Date();
      const nowTs = Math.floor(now.getTime() / 1000);

      const userRollout = writeRollout(home, {
        sessionId: userThread,
        cwd,
        modifiedAt: new Date(now.getTime() - 120 * 1000),
      });
      writeStateDb(home, {
        threads: [{ id: userThread, rolloutPath: userRollout }],
      });
      writeLogsDb(home, [
        {
          threadId: userThread,
          processUuid: 'pid:11111:proc',
          ts: nowTs - 120,
          body: `turn{model=gpt-5.5}:run_sampling_request{cwd=${cwd}}`,
        },
      ]);

      const finder = new SessionFinder(cwd, undefined, new Date(now.getTime() - 600_000));
      const bound = await finder.check();
      assert.ok(bound, 'expected the user session to bind first');
      assert.equal(bound.sessionId, userThread);

      appendLogRow(home, {
        threadId: internalThread,
        processUuid: 'pid:11111:proc',
        ts: nowTs,
        body: `turn{model=gpt-6-astra}:run_sampling_request{cwd=${cwd}} Shutdown; Agent loop exited`,
      }, 1);

      const resolved = await finder.check(true);
      assert.ok(resolved, 'expected the binding to survive internal thread activity');
      assert.equal(
        resolved.sessionId,
        userThread,
        'an internal log-only thread must not steal the pane binding'
      );
      const coldFinder = new SessionFinder(cwd, undefined, new Date(now.getTime() - 600_000));
      const cold = await coldFinder.check();
      assert.equal(cold?.sessionId, userThread,
        'cold binding must prefer a real session even when helper logs lead it by over a minute');
      assert.equal(cold?.path, fs.realpathSync(userRollout), 'cold binding retains rollout-backed data');
    } finally {
      cleanupTmux();
    }
  }

  {
    // Subagent threads (thread_spawn_edges children) must never steal the
    // binding even when they are newer and have their own state rows.
    const cleanupTmux = installFakeTmux({ '%70': '11111' });
    try {
      const home = makeTempCodexHome();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
      fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
      process.env.CODEX_HOME = home;
      delete process.env.CODEX_SESSIONS_PATH;
      process.env.CODEX_HUD_MAIN_PANE = '%70';

      const mainThread = '019eb201-0000-7000-8000-000000000001';
      const subagentThread = '019eb201-0000-7000-8000-000000000002';
      const now = new Date();
      const nowTs = Math.floor(now.getTime() / 1000);

      const mainRollout = writeRollout(home, {
        sessionId: mainThread,
        cwd,
        modifiedAt: new Date(now.getTime() - 30 * 1000),
      });
      const subagentRollout = writeRollout(home, {
        sessionId: subagentThread,
        cwd,
        fileOffsetMinutes: 0,
        modifiedAt: now,
      });
      writeStateDb(home, {
        threads: [
          { id: mainThread, rolloutPath: mainRollout },
          { id: subagentThread, rolloutPath: subagentRollout },
        ],
        edges: [{ parent: mainThread, child: subagentThread }],
      });
      writeLogsDb(home, [
        {
          threadId: mainThread,
          processUuid: 'pid:11111:proc',
          ts: nowTs - 30,
          body: `turn{model=gpt-5.5}:run_sampling_request{cwd=${cwd}}`,
        },
      ]);

      const finder = new SessionFinder(cwd, undefined, now);
      const bound = await finder.check();
      assert.ok(bound, 'expected the main session to bind first');
      assert.equal(bound.sessionId, mainThread);

      appendLogRow(home, {
        threadId: subagentThread,
        processUuid: 'pid:11111:proc',
        ts: nowTs,
        body: `turn{model=gpt-5.5}:run_sampling_request{cwd=${cwd}}`,
      }, 1);

      const resolved = await finder.check(true);
      assert.ok(resolved, 'expected the binding to survive subagent activity');
      assert.equal(
        resolved.sessionId,
        mainThread,
        'a spawned subagent thread must not steal the pane binding'
      );
    } finally {
      cleanupTmux();
    }
  }

  {
    // An in-process session switch (/new or /resume): the newly active
    // established session takes over once it clearly leads the old one.
    const cleanupTmux = installFakeTmux({ '%70': '11111' });
    try {
      const home = makeTempCodexHome();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
      fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
      process.env.CODEX_HOME = home;
      delete process.env.CODEX_SESSIONS_PATH;
      process.env.CODEX_HUD_MAIN_PANE = '%70';

      const firstThread = '019eb202-0000-7000-8000-000000000001';
      const resumedThread = '019eb202-0000-7000-8000-000000000002';
      const now = new Date();
      const nowTs = Math.floor(now.getTime() / 1000);

      const firstRollout = writeRollout(home, {
        sessionId: firstThread,
        cwd,
        modifiedAt: new Date(now.getTime() - 60 * 1000),
      });
      const resumedRollout = writeRollout(home, {
        sessionId: resumedThread,
        cwd,
        fileOffsetMinutes: -120,
        modifiedAt: now,
      });
      writeStateDb(home, {
        threads: [
          { id: firstThread, rolloutPath: firstRollout },
          { id: resumedThread, rolloutPath: resumedRollout },
        ],
      });
      writeLogsDb(home, [
        {
          threadId: firstThread,
          processUuid: 'pid:11111:proc',
          ts: nowTs - 30,
          body: `turn{model=gpt-5.5}:run_sampling_request{cwd=${cwd}}`,
        },
      ]);

      const finder = new SessionFinder(cwd, undefined, now);
      const bound = await finder.check();
      assert.ok(bound, 'expected the first session to bind');
      assert.equal(bound.sessionId, firstThread);

      appendLogRow(home, {
        threadId: resumedThread,
        processUuid: 'pid:11111:proc',
        ts: nowTs,
        body: `turn{model=gpt-5.5}:run_sampling_request{cwd=${cwd}}`,
      }, 1);

      const resolved = await finder.check(true);
      assert.ok(resolved, 'expected the resumed session to resolve');
      assert.equal(
        resolved.sessionId,
        resumedThread,
        'a clearly leading established session (/resume) should take over the binding'
      );
      assert.equal(
        resolved.path,
        fs.realpathSync(resumedRollout),
        'the resumed binding should use the rollout file recorded in the state DB'
      );
    } finally {
      cleanupTmux();
    }
  }

  {
    // When the candidate probe comes back empty (Codex exited or went quiet),
    // the HUD must keep the current binding instead of guessing by mtime.
    const cleanupTmux = installFakeTmux({ '%70': '11111' });
    try {
      const home = makeTempCodexHome();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
      fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
      process.env.CODEX_HOME = home;
      delete process.env.CODEX_SESSIONS_PATH;
      process.env.CODEX_HUD_MAIN_PANE = '%70';

      const boundThread = '019eb203-0000-7000-8000-000000000001';
      const otherThread = '019eb203-0000-7000-8000-000000000002';
      const now = new Date();
      const nowTs = Math.floor(now.getTime() / 1000);

      const boundRollout = writeRollout(home, {
        sessionId: boundThread,
        cwd,
        modifiedAt: new Date(now.getTime() - 10 * 1000),
      });
      writeStateDb(home, {
        threads: [{ id: boundThread, rolloutPath: boundRollout }],
      });
      writeLogsDb(home, [
        {
          threadId: boundThread,
          processUuid: 'pid:11111:proc',
          ts: nowTs - 10,
          body: `turn{model=gpt-5.5}:run_sampling_request{cwd=${cwd}}`,
        },
      ]);

      const finder = new SessionFinder(cwd, undefined, now);
      const bound = await finder.check();
      assert.ok(bound, 'expected the session to bind');
      assert.equal(bound.sessionId, boundThread);

      // Codex goes quiet and an unrelated session in the same cwd keeps writing.
      clearLogRows(home);
      writeRollout(home, {
        sessionId: otherThread,
        cwd,
        fileOffsetMinutes: 1,
        modifiedAt: new Date(),
      });

      const resolved = await finder.check(true);
      assert.ok(resolved, 'expected the binding to survive an empty candidate probe');
      assert.equal(
        resolved.sessionId,
        boundThread,
        'an empty probe must keep the current binding instead of drifting by mtime'
      );
    } finally {
      cleanupTmux();
    }
  }

  {
    // Reloading a HUD after more than a day of inactivity must recover the
    // pane's established thread instead of borrowing another pane's rollout.
    const cleanupTmux = installFakeTmux({ '%70': '11111' });
    try {
      const home = makeTempCodexHome();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
      process.env.CODEX_HOME = home;
      delete process.env.CODEX_SESSIONS_PATH;
      process.env.CODEX_HUD_MAIN_PANE = '%70';
      const now = new Date();
      const hour = 60 * 60 * 1000;
      const started = new Date(now.getTime() - 48 * hour);
      const quietThread = '019eb205-0000-7000-8000-000000000001';
      const otherThread = '019eb205-0000-7000-8000-000000000002';
      const quietRollout = writeRollout(home, {
        sessionId: quietThread, cwd, fileOffsetMinutes: -72 * 60,
        modifiedAt: new Date(now.getTime() - 25 * hour),
      });
      const otherRollout = writeRollout(home, {
        sessionId: otherThread, cwd, modifiedAt: now,
      });
      writeStateDb(home, { threads: [
        { id: quietThread, rolloutPath: quietRollout },
        { id: otherThread, rolloutPath: otherRollout },
      ] });
      writeLogsDb(home, [
        { threadId: quietThread, processUuid: 'pid:11111:quiet',
          ts: Math.floor((now.getTime() - 25 * hour) / 1000), body: '' },
        { threadId: otherThread, processUuid: 'pid:22222:other',
          ts: Math.floor(now.getTime() / 1000), body: '' },
      ]);

      const finder = new SessionFinder(cwd, undefined, started);
      const cold = await finder.check();
      assert.equal(cold?.sessionId, quietThread,
        'a cold HUD must recover its quiet pane beyond the regular 24h window');
      assert.equal(cold?.path, fs.realpathSync(quietRollout));
      clearLogRows(home);
      assert.equal((await finder.check(true))?.sessionId, quietThread,
        'normal polling retains the recovered binding when logs disappear');

      // A new launch reusing the same PID must not recover its old incarnation.
      appendLogRow(home, { threadId: quietThread, processUuid: 'pid:11111:old',
        ts: Math.floor((now.getTime() - 25 * hour) / 1000), body: '' });
      const reused = new SessionFinder(cwd, undefined, new Date(now.getTime() - hour));
      assert.notEqual((await reused.check())?.sessionId, quietThread,
        'historical recovery must stay after the target pane launch');
    } finally {
      cleanupTmux();
    }
  }

  {
    // Fast path: when the rollout file of a freshly created (/new) session
    // appears on disk, noteRolloutAppeared() promotes it immediately instead
    // of waiting out the facts TTL and the next poll.
    const cleanupTmux = installFakeTmux({ '%70': '11111' });
    try {
      const home = makeTempCodexHome();
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-hud-cwd-'));
      fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
      process.env.CODEX_HOME = home;
      delete process.env.CODEX_SESSIONS_PATH;
      process.env.CODEX_HUD_MAIN_PANE = '%70';

      const oldThread = '019eb204-0000-7000-8000-000000000001';
      const newThread = '019eb204-0000-7000-8000-000000000002';
      const now = new Date();
      const nowTs = Math.floor(now.getTime() / 1000);

      const oldRollout = writeRollout(home, {
        sessionId: oldThread,
        cwd,
        modifiedAt: new Date(now.getTime() - 30 * 1000),
      });
      writeStateDb(home, {
        threads: [{ id: oldThread, rolloutPath: oldRollout }],
      });
      writeLogsDb(home, [
        {
          threadId: oldThread,
          processUuid: 'pid:11111:proc',
          ts: nowTs - 30,
          body: `turn{model=gpt-5.5}:run_sampling_request{cwd=${cwd}}`,
        },
      ]);

      const finder = new SessionFinder(cwd, undefined, now);
      const bound = await finder.check();
      assert.ok(bound, 'expected the old session to bind first');
      assert.equal(bound.sessionId, oldThread);

      // /new: the fresh thread is log-only and must not take over yet.
      appendLogRow(home, {
        threadId: newThread,
        processUuid: 'pid:11111:proc',
        ts: nowTs,
        body: `turn{model=gpt-5.5}:run_sampling_request{cwd=${cwd}}`,
      }, 1);
      const beforeRollout = await finder.check(true);
      assert.equal(
        beforeRollout.sessionId,
        oldThread,
        'a /new session without a rollout file must not take over yet'
      );

      // First user message lands: rollout file appears, event fires.
      const newRollout = writeRollout(home, {
        sessionId: newThread,
        cwd,
        modifiedAt: now,
      });
      await finder.noteRolloutAppeared(newRollout);

      const resolved = finder.getCurrentSession();
      assert.ok(resolved, 'expected the new session to resolve after its rollout appeared');
      assert.equal(
        resolved.sessionId,
        newThread,
        'noteRolloutAppeared should promote the /new session immediately'
      );
      assert.equal(
        resolved.path,
        fs.realpathSync(newRollout),
        'the promoted binding should use the newly created rollout file'
      );
    } finally {
      cleanupTmux();
    }
  }
} finally {
  if (originalCodexHome === undefined) {
    delete process.env.CODEX_HOME;
  } else {
    process.env.CODEX_HOME = originalCodexHome;
  }

  if (originalMainPane === undefined) {
    delete process.env.CODEX_HUD_MAIN_PANE;
  } else {
    process.env.CODEX_HUD_MAIN_PANE = originalMainPane;
  }

  if (originalSessionsPath === undefined) {
    delete process.env.CODEX_SESSIONS_PATH;
  } else {
    process.env.CODEX_SESSIONS_PATH = originalSessionsPath;
  }

  if (originalPath === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = originalPath;
  }
}

console.log('test-session-finder-pane-binding: PASS');
