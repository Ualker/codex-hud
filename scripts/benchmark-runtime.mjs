// Offline full-runtime benchmark: real collectors, watchers, git and private
// tmux; synthetic rollouts only. No Codex invocation or user tmux connection.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { settings } from '../dist/observer/settings.js';
import { getCodexDataNamespace } from '../dist/utils/codex-path.js';
import { closePanel, footerProbe, openPanel } from './benchmark-native.mjs';
import { executeSql } from '../tests/helpers/sqlite.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const option = (key, fallback) => args.includes(key) ? args[args.indexOf(key) + 1] : fallback;
const instances = option('--instances', '1,5,20').split(',').map(Number);
const seconds = Number(option('--seconds', '12'));
const historyMiB = Number(option('--history-mib', '8'));
const historyRows = Number(option('--history-rows', '0'));
if (!Number.isSafeInteger(historyRows) || historyRows < 0 || historyRows > 500_000) {
  throw new Error('history-rows: 0..500000');
}
const mode = option('--mode', 'native');
const native = mode === 'native';
const idleSeconds = Number(option('--idle-seconds', native ? '5' : '0'));
const wakeSeconds = Number(option('--wake-seconds', native ? '8' : '0'));
const active = option('--active', 'all');
const reconnect = args.includes('--reconnect');
const daemon = native || reconnect || args.includes('--daemon');
const concurrentStart = daemon || args.includes('--concurrent-start');
const backgroundLogs = args.includes('--background-logs');
if (!['native', 'overview', 'single', 'mixed'].includes(mode) || (mode === 'mixed' && instances.some(n => n < 2)) ||
  (active !== 'all' && (!/^\d+$/.test(active) || instances.some(n => Number(active) > n)))) {
  throw new Error('mode: native, overview, single or mixed (at least two instances); active: all or 0..instances');
}
if (instances.some(n => !Number.isInteger(n) || n < 1 || n > 40) ||
  !Number.isFinite(seconds) || seconds < 5 || seconds > 7200 ||
  !Number.isInteger(historyMiB) || historyMiB < 1 || historyMiB > 512 ||
  !Number.isFinite(idleSeconds) || idleSeconds < 0 || idleSeconds > 7200 ||
  !Number.isFinite(wakeSeconds) || wakeSeconds < 0 || wakeSeconds > 120) {
  throw new Error('instances: 1..40; seconds: 5..7200; history-mib: 1..512; idle-seconds: 0..7200; wake-seconds: 0..120');
}
const sleeperSeconds = Math.ceil(seconds + idleSeconds + wakeSeconds + 180);
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hud-runtime-bench-')));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// An idle phase can last two hours. Surface a lost process immediately,
// before a failed metrics request can obscure the original signal.
function waitForPhase(children, seconds) {
  return new Promise((resolve, reject) => {
    const listeners = new Map();
    const timer = setTimeout(finish, seconds * 1000);
    function finish(error) {
      clearTimeout(timer);
      for (const [child, onExit] of listeners) child.off('exit', onExit);
      if (error) reject(error);
      else resolve();
    }
    for (const { child, name } of children) {
      const onExit = () => finish(new Error(`${name} (PID ${child.pid}) exited early: ${child.signalCode ?? child.exitCode}`));
      if (child.exitCode !== null || child.signalCode !== null) return onExit();
      listeners.set(child, onExit);
      child.once('exit', onExit);
    }
  });
}

// Sample the kernel from the harness. The sampler never becomes a child of a
// measured process or contributes to its subprocess count.
const childCpu = args.includes('--child-cpu');
function childCpuTotals(children) {
  const samples = JSON.parse(execFileSync('python3', ['-I', '-B', path.join(repo, 'scripts/benchmark-child-cpu.py'),
    ...children.map(({ child }) => String(child.pid))], { encoding: 'utf8', timeout: 10000 }));
  assert.ok(samples.length === children.length && samples.every(value => Number.isFinite(value) && value >= 0));
  return samples;
}

async function checkpoint(children) {
  const result = await Promise.all(children.map(({ child, name }) => new Promise((resolve, reject) => {
    const timeout = setTimeout(failed, 15_000);
    function finish() {
      clearTimeout(timeout);
      child.off('exit', failed);
      child.off('message', received);
    }
    function failed() { finish(); reject(new Error(`Missing metrics from ${name}`)); }
    function received(metrics) { finish(); resolve(metrics); }
    child.once('exit', failed);
    child.once('message', received);
    child.send('checkpoint', error => { if (error) failed(); });
  })));
  result.forEach((entry, i) => { entry.panelBytes = children[i].panelBytes; });
  if (childCpu) {
    const samples = childCpuTotals(children);
    result.forEach((entry, i) => { entry.reapedChildCpuMs = samples[i]; });
  }
  return result;
}

function phaseSummary(current, previous = []) {
  const delta = read => Number(current.reduce((sum, item, i) =>
    sum + read(item) - (previous[i] ? read(previous[i]) : 0), 0).toFixed(2));
  const names = field => [...new Set(current.flatMap(item => Object.keys(item[field])))];
  const durationMs = delta(item => item.elapsedMs) / current.length;
  const cpuMs = delta(item => item.cpuMs);
  const workerSamples = current.flatMap((item, i) => item.samples.filter(sample =>
    sample.elapsedMs > Math.max(previous[i]?.elapsedMs ?? 0, item.elapsedMs - 60_000)));
  const counters = (field, keys) => Object.fromEntries(keys.map(key => [key, delta(item => item[field][key] ?? 0)]));
  return {
    durationMs: Number(durationMs.toFixed(1)), cpuMs,
    ...(childCpu && { reapedChildCpuMs: delta(item => item.reapedChildCpuMs) }),
    cpuPercentPerHud: Number((100 * cpuMs / (durationMs * current.length)).toFixed(3)),
    rssEndMiB: Number(current.reduce((sum, item) => sum + item.rssMiB, 0).toFixed(2)),
    mainHeapUsedEndMiB: Number(current.reduce((sum, item) => sum + item.mainHeapUsedMiB, 0).toFixed(2)),
    ...(previous.length > 0 && {
      rssChangeMiB: delta(item => item.rssMiB),
      mainHeapUsedChangeMiB: delta(item => item.mainHeapUsedMiB),
    }),
    stdoutWrites: delta(item => item.stdoutWrites),
    popupWrites: delta(item => item.popupWrites),
    ...(current[0].paintedRows !== undefined && {
      panelBytes: delta(item => item.panelBytes), paintedRows: delta(item => item.paintedRows),
      skippedFrames: delta(item => item.skippedFrames),
    }),
    sqlStatements: delta(item => item.sqlite.statements),
    sqlFailures: delta(item => item.sqlite.failures),
    sqlAccess: delta(item => item.sqlite.access.attempts),
    processHistory: counters('processHistory', ['scans', 'deltas', 'sharedHits', 'pruneRecoveries', 'rechecks']),
    ledgerTail: counters('ledgerTail', ['scans', 'sharedHits', 'skipped']),
    sqliteWorker: {
      ...counters('sqliteWorker', ['starts', 'retirements']),
      activeEnd: current.filter(item => item.sqliteWorker.active).length,
      lastMinuteSamples: workerSamples.length,
      lastMinuteActive: workerSamples.filter(sample => sample.sqliteWorker.active).length,
    },
    subprocesses: Object.fromEntries(names('subprocesses').map(name => [name, delta(item => item.subprocesses[name] ?? 0)])),
    probes: Object.fromEntries(names('probes').map(name => [name, {
      count: delta(item => item.probes[name]?.count ?? 0), totalMs: delta(item => item.probes[name]?.totalMs ?? 0),
    }])),
    worstEventLoopP95Ms: Math.max(...current.map(item => item.phaseP95Ms)),
    worstEventLoopMaxMs: Math.max(...current.map(item => item.phaseMaxMs)),
  };
}

async function verifyBindings(tmux, children, timeoutMs = 0) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = tmux(['list-panes', '-a', '-F', '#{session_name}|#{@codex_hud_bound}|#{@codex_hud_diagnostics}|#{@codex_hud_channel}']).split('\n');
    const decode = value => value ? JSON.parse(Buffer.from(value, 'base64').toString()) : undefined;
    const bindings = new Map(rows.map(line => {
      const [name, bound, runtime, channel] = line.split('|');
      return [name, { binding: decode(bound), runtime: decode(runtime), channel }];
    }));
    const pending = [];
    for (const item of children) {
      assert.equal(item.child.exitCode, null, item.errors());
      assert.equal(item.child.signalCode, null, item.errors());
      const { binding, runtime, channel } = bindings.get(item.name) ?? {};
      if (!binding || !channel) { pending.push(item.name); continue; }
      assert.equal(binding.sessionId, item.id, `${item.name} must bind its own thread`);
      assert.equal(binding.rolloutPath, item.rollout);
      item.channel = channel;
      const observed = runtime?.binding;
      if (runtime?.pid !== item.child.pid || runtime.role !== 'observer' || observed?.sessionId !== item.id ||
        observed.reliability !== 'verified' ||
        Object.entries(item.expected).some(([key, value]) => observed[key] !== value)) {
        pending.push(`${item.name} (${observed?.source ?? 'pending'}, connection ${observed?.daemonConnectionId})`);
      }
    }
    if (!pending.length) return children.map(item => bindings.get(item.name).runtime);
    if (Date.now() >= deadline) throw new Error(`Unbound HUDs: ${pending.join(', ')}`);
    await delay(100);
  }
}

function connectionRows({ id, mainPid, ownerPid, connection }, at, resumed = false) {
  const span = (method, request) => `app_server.request{rpc.method="${method}" rpc.request_id=${request} app_server.connection_id=${connection} app_server.client_name="codex-tui"}: fixture`;
  const row = (pid, thread, body) =>
    `(${Math.floor(at / 1000)},${at % 1000 * 1e6},${thread},'pid:${pid}:fixture','codex_core','${body}')`;
  const rows = [];
  // Neither a switch on an established connection nor a simulated
  // reconnect supplies a new connect line.
  if (!resumed) rows.push(row(mainPid, 'NULL', mainPid === ownerPid ? span('account/read', 1) : 'connected app-server platform'));
  rows.push(row(ownerPid, `'${id}'`, span('thread/resume', resumed ? 3 : 2)));
  return `INSERT INTO logs(ts,ts_nanos,thread_id,process_uuid,target,feedback_log_body) VALUES ${rows.join(',')};`;
}

function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.once('exit', () => { clearTimeout(timeout); resolve(); });
    child.kill('SIGTERM');
  });
}
const encode = (type, payload) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n';
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(CODEX_|CMUX_|TMUX|GIT_|XDG_|ZDOTDIR|NODE_OPTIONS|NODE_COMPILE_CACHE|FORCE_COLOR)/.test(key)));
const report = { fixtureVersion: 7, node: process.version, platform: `${process.platform}/${process.arch}`, seconds, idleSeconds, wakeSeconds,
  mode, active, concurrentStart, backgroundLogs, daemon, reconnect, historyMiB, historyRows, journalMode: 'wal',
  note: 'Observer totals include startup and shutdown. Provider metrics are separate. RSS includes shared pages. CPU excludes subprocesses. Phases cover mean observer duration. Footer timings measure synthetic requests to the real MCP server, excluding the Codex client and terminal compositor.', runs: [] };
let succeeded = false;
try {
  for (const [index, count] of instances.entries()) {
    const run = path.join(root, index + '-' + count);
    const home = path.join(run, 'home');
    const codexHome = path.join(home, '.codex');
    const sessions = path.join(codexHome, 'sessions', ...new Date().toISOString().slice(0, 10).split('-'));
    fs.mkdirSync(sessions, { recursive: true });
    fs.mkdirSync(path.join(codexHome, 'shell_snapshots'));
    fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model="fixture-model"\n');
    const socket = path.join(run, 'tmux.sock');
    const fixtureName = `hud-sim-${process.pid}-${count}`;
    const scopedEnv = { ...env, HOME: home, CODEX_HOME: codexHome, CODEX_SESSIONS_PATH: path.join(codexHome, 'sessions'),
      HUD_BENCH_PROCESS_LABEL: fixtureName, CODEX_HUD_LANG: 'en', CODEX_HUD_ANIMATION: '0',
      XDG_STATE_HOME: path.join(run, 'state'), XDG_CACHE_HOME: path.join(run, 'cache'),
      SHELL: '/bin/sh', TERM: 'xterm-256color', NO_COLOR: '1' };
    const tmux = parameters => execFileSync('tmux', ['-u', '-S', socket, ...parameters],
      { env: scopedEnv, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const children = [];
    const launchers = [];
    const activeInstances = active === 'all' ? count : Number(active);
    const observers = [];
    let provider, noise;
    const snapshot = () => checkpoint(children);
    function summarize(current, previous = []) {
      const result = phaseSummary(current.slice(0, count), previous);
      if (provider) result.provider = phaseSummary(current.slice(count), previous.slice(count));
      return result;
    }
    function launch(name, file, args, cwd, overrides = {}) {
      const metrics = path.join(run, name + '.json');
      const child = spawn(process.execPath, ['--import', path.join(repo, 'scripts/runtime-metrics.mjs'),
        path.join(repo, 'dist', file), ...args], {
        cwd, env: { ...scopedEnv, ...overrides, HUD_BENCH_METRICS: metrics },
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      });
      let output = '', errors = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-65536); });
      child.stderr.setEncoding('utf8').on('data', chunk => { errors = (errors + chunk).slice(-4096); });
      const item = { child, metrics, name, output: () => output, errors: () => errors, panelBytes: 0, panelOutput: '' };
      children.push(item);
      return item;
    }
    let backgroundRows = 0;
    let appendBatches = 0;
    try {
      tmux(['-f', '/dev/null', 'new-session', '-d', '-s', 'bootstrap', `exec sleep ${sleeperSeconds}`]);
      const serverPid = tmux(['display-message', '-p', '#{pid}']);
      const sqlQuote = value => `'${String(value).replaceAll("'", "''")}'`;
      const sql = (file, statement) => executeSql(path.join(codexHome, file), statement);
      // Match the journal mode observed in Codex's logs/state databases. A
      // rollback-journal fixture adds startup reader/writer contention that
      // is absent from the WAL setup being measured.
      sql('logs_1.sqlite', 'PRAGMA journal_mode=WAL; CREATE TABLE logs(id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, thread_id TEXT, process_uuid TEXT, target TEXT, feedback_log_body TEXT); CREATE INDEX idx_logs_ts ON logs(ts); CREATE INDEX idx_logs_process_uuid_threadless_ts ON logs(process_uuid, ts, ts_nanos) WHERE thread_id IS NULL;');
      sql('state_5.sqlite', 'PRAGMA journal_mode=WAL; CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, thread_source TEXT, archived INTEGER); CREATE TABLE thread_spawn_edges(child_thread_id TEXT);');
      const filler = encode('response_item', { type: 'reasoning', content: 'x'.repeat(1000) });
      const block = filler.repeat(Math.ceil(1048576 / Buffer.byteLength(filler)));
      function history(cwd, i) {
        const id = '019fffff-0000-7000-8000-' + String(i).padStart(12, '0');
        const timestamp = new Date().toISOString();
        const stamp = timestamp.slice(0, 19).replaceAll(':', '-');
        const rollout = path.join(sessions, 'rollout-' + stamp + '-' + id + '.jsonl');
        const ttftMs = 1000 + i * 100;
        fs.writeFileSync(rollout, encode('session_meta', { id, cwd, timestamp, source: 'cli', originator: 'codex-tui' }));
        for (let j = 0; j < historyMiB; j++) fs.appendFileSync(rollout, block);
        fs.appendFileSync(rollout, encode('event_msg', { type: 'task_started', turn_id: 'initial' }) +
          encode('event_msg', { type: 'token_count', info: { last_token_usage: { total_tokens: 24000 }, model_context_window: 128000 } }) +
          encode('event_msg', { type: 'task_complete', turn_id: 'initial', time_to_first_token_ms: ttftMs }));
        sql('state_5.sqlite', 'INSERT INTO threads VALUES (' + sqlQuote(id) + ',' + sqlQuote(rollout) + ",'cli',0);");
        return { id, rollout, ttftMs, model: 'M' + String(i).padStart(2, '0') };
      }
      // tmux execs an argument vector directly. Neutral titles keep the
      // simulation invisible to Codex process matchers outside this run.
      const sleeper = role => [process.execPath, `--title=${fixtureName}-${role}`, '-e', `setTimeout(() => {}, ${sleeperSeconds * 1000})`];
      const startDaemon = () => tmux(['new-session', '-d', '-s', 'mock-daemon', '-P', '-F', '#{pane_pid}', ...sleeper('daemon')]);
      const firstDaemon = daemon ? startDaemon() : undefined;
      let lastConnect = 0, resume;
      for (let i = 0; i < count; i++) {
        const cwd = path.join(run, 'project-' + String(i).padStart(2, '0')); fs.mkdirSync(cwd);
        execFileSync('git', ['init', '-q', cwd], { env: scopedEnv, stdio: 'pipe' });
        // A real /resume can select an older thread in the same directory
        // without writing anything to the chosen JSONL. Seed it in advance.
        if (native && i === 0) resume = history(cwd, count);
        const thread = history(cwd, i);
        const name = `codex-hud-benchmark-${i}`;
        const main = tmux(['new-session', '-d', '-s', name, '-x', '140', '-y', '38', '-P', '-F', '#{pane_id}', ...sleeper('tui')]);
        const mainPid = tmux(['display-message', '-p', '-t', main, '#{pane_pid}']);
        const options = {
          layout: 'native', main_pane: main, root: repo, session_start: Math.floor(Date.now() / 1000),
          provider: daemon ? 'shared' : 'embedded', keys: 'HS', namespace: getCodexDataNamespace(scopedEnv),
          settings: settings({ ...scopedEnv, CODEX_HUD_LOG_FILE: path.join(run, 'hud-' + i + '.log') }),
        };
        tmux([...Object.entries(options).flatMap(([key, value]) =>
          ['set-option', '-t', name, '@codex_hud_' + key, String(value), ';']),
          'set-option', '-p', '-t', main, '@codex_hud_supervisor', String(process.pid)]);
        const ownerPid = firstDaemon ?? mainPid;
        const connection = daemon ? i + 1 : 0;
        // Real connect lines must be unambiguous within the +/-1s matching
        // window. Only fixture setup is staggered. All HUDs can start together.
        if (daemon && lastConnect) await delay(Math.max(0, lastConnect + 1100 - Date.now()));
        lastConnect = Date.now();
        // Rollout size alone never exercises the historical logs query. Keep
        // these unrelated rows inside the first client's lifetime.
        if (i === 0 && historyRows) {
          sql('logs_1.sqlite', `WITH RECURSIVE seq(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ${historyRows}
          ) INSERT INTO logs(ts,ts_nanos,thread_id,process_uuid,target,feedback_log_body)
          SELECT ${Math.floor(lastConnect / 1000)}, n, 'other', 'fixture', 'unrelated', printf('%0500d', n) FROM seq;`);
        }
        sql('logs_1.sqlite', connectionRows({ id: thread.id, mainPid, ownerPid, connection }, lastConnect));
        const expected = { source: daemon ? 'daemon-connection' : 'in-process-connection',
          daemonProcessUuid: `pid:${ownerPid}:fixture`, daemonConnectionId: connection, tuiPid: Number(mainPid) };
        const view = mode === 'mixed' ? (i === count - 1 ? 'overview' : 'single') : mode;
        const start = () => {
          const item = launch(name, 'index.js', ['--observe'], cwd, {
            TMUX: socket + ',' + serverPid + ',0', TMUX_PANE: main, CODEX_HUD_MAIN_PID: mainPid,
          });
          observers.push(Object.assign(item, thread, { cwd, project: path.basename(cwd), main, mainPid, view, expected }));
        };
        if (concurrentStart) launchers.push(start);
        else start();
      }
      const started = performance.now();
      for (const start of launchers) start();
      const footer = {};
      let mcp;
      if (native) {
        provider = launch('provider', 'statusline/server.js', ['--tmux', socket, '--popup=' + path.join(run, 'details')], run);
        mcp = footerProbe(provider);
        footer.startup = await mcp.untilComplete(observers, started);
        assert.equal(fs.readdirSync(path.join(run, 'details')).length, observers.length, 'missing private popup files');
      }
      await verifyBindings(tmux, observers, 45_000);
      if (!native) await Promise.all(observers.map(openPanel));
      const startupMetrics = await snapshot();
      const working = observers.slice(0, activeInstances);
      let noiseError;
      if (backgroundLogs) noise = setInterval(() => {
        try {
          sql('logs_1.sqlite', `PRAGMA busy_timeout=2500; INSERT INTO logs(ts,ts_nanos,process_uuid,target,feedback_log_body)
            VALUES (${Math.floor(Date.now() / 1000)},0,'pid:${process.pid}:noise','fixture','background ${backgroundRows}');`);
          backgroundRows++;
        } catch (error) { noiseError = error; clearInterval(noise); }
      }, 1000);
      const deadline = performance.now() + seconds * 1000;
      while (performance.now() < deadline) {
        await waitForPhase(children, Math.min(working.length ? 200 : Infinity, deadline - performance.now()) / 1000);
        if (!working.length || performance.now() >= deadline) break;
        appendBatches++;
        const turn_id = 'turn-' + appendBatches;
        for (const item of working) fs.appendFileSync(item.rollout,
          encode('event_msg', { type: 'task_started', turn_id }) +
          encode('event_msg', { type: 'token_count', info: { last_token_usage: { total_tokens: 24000 + appendBatches }, model_context_window: 128000 } }) +
          encode('event_msg', { type: 'task_complete', turn_id, time_to_first_token_ms: item.ttftMs }));
        if (mcp) await mcp.tick(working);
      }
      const activeMetrics = await snapshot();
      let beforeIdle = activeMetrics;
      const phases = { startup: summarize(startupMetrics), active: summarize(activeMetrics, startupMetrics) };
      if (mcp) {
        const item = observers[0];
        // A new thread on the same connection must replace both the original
        // MCP snapshot and the observer's binding before this phase passes.
        const selected = performance.now();
        sql('logs_1.sqlite', connectionRows({ ...resume, mainPid: item.mainPid,
          ownerPid: firstDaemon, connection: item.expected.daemonConnectionId }, Date.now(), true));
        Object.assign(item, resume);
        footer.switch = await mcp.untilComplete([item], selected);
        await verifyBindings(tmux, observers);
        const switched = await snapshot();
        phases.switch = summarize(switched, activeMetrics);
        await Promise.all(observers.map(openPanel));
        await Promise.all(observers.map(closePanel));
        await mcp.idle(observers);
        beforeIdle = await snapshot();
        phases.panels = summarize(beforeIdle, switched);
      }
      if (reconnect) {
        await verifyBindings(tmux, observers);
        tmux(['kill-session', '-t', '=mock-daemon']);
        const ownerPid = startDaemon();
        assert.notEqual(ownerPid, firstDaemon, 'daemon restart must create a new process');
        // Renumber in reverse order. Retaining the old binding alone cannot
        // pass: the new diagnostics must report this PID and connection ID.
        const rows = [...observers].reverse().map((item, i) => {
          const connection = count + i + 1;
          item.expected.daemonProcessUuid = `pid:${ownerPid}:fixture`;
          item.expected.daemonConnectionId = connection;
          return connectionRows({ id: item.id, mainPid: item.mainPid, ownerPid, connection }, Date.now(), true);
        });
        sql('logs_1.sqlite', `PRAGMA busy_timeout=2500; BEGIN; ${rows.join('\n')} COMMIT;`);
        await verifyBindings(tmux, observers, 45_000);
        const previous = beforeIdle;
        beforeIdle = await snapshot();
        phases.reconnect = summarize(beforeIdle, previous);
      }
      // A whole-idle average includes the ten-minute ramp. Isolate the
      // final minute when the full sample falls inside deep idle.
      let deepStart;
      if (idleSeconds >= 675) {
        await waitForPhase(children, idleSeconds - 60);
        deepStart = await snapshot();
        await waitForPhase(children, 60);
      } else if (idleSeconds > 0) await waitForPhase(children, idleSeconds);
      clearInterval(noise);
      if (noiseError) throw noiseError;
      if (backgroundLogs) assert.ok(backgroundRows > 0, 'the noise writer must exercise the shared logs database');
      const idleMetrics = idleSeconds > 0 ? await snapshot() : beforeIdle;
      if (idleSeconds > 0) phases.idle = summarize(idleMetrics, beforeIdle);
      if (deepStart) phases.deepMinute = summarize(idleMetrics, deepStart);
      const diagnostics = await verifyBindings(tmux, observers);
      const idleCadences = diagnostics.map(item => item.cadence);
      if (idleSeconds >= 630) assert.ok(idleCadences.every(plan => plan?.deepIdle), 'long idle must reach the real ten-minute cadence');
      fs.writeFileSync(path.join(run, 'idle-phase.json'), JSON.stringify({ metrics: idleMetrics, cadences: idleCadences }));
      let wakeLatencyMs;
      if (wakeSeconds > 0) {
        const started = performance.now();
        for (const item of observers) {
          item.panelOutput = '';
          fs.appendFileSync(item.rollout, encode('event_msg', { type: 'task_started', turn_id: 'wake-probe' }) +
            encode('event_msg', { type: 'plan_update', turn_id: 'wake-probe', plan: [
              { step: 'one', status: 'completed' }, { step: 'two', status: 'in_progress' }] }));
        }
        if (mcp) {
          footer.wake = await mcp.untilComplete(observers, started, true, wakeSeconds * 1000);
          wakeLatencyMs = footer.wake.completeMs;
        } else {
          const awake = item => (item.view === 'overview' ? /\[me\][^\n]*Thinking/ : /\bThinking\b/).test(item.panelOutput);
          while (performance.now() - started < wakeSeconds * 1000 && !observers.every(awake)) await delay(50);
          wakeLatencyMs = Math.round(performance.now() - started);
          assert.ok(observers.every(awake), 'every idle panel must render its own fresh activity after append');
        }
        for (const item of observers) fs.appendFileSync(item.rollout, encode('event_msg', { type: 'task_complete', turn_id: 'wake-probe' }));
        await delay(1000);
      }
      await verifyBindings(tmux, observers);
      if (!native) await Promise.all(observers.map(closePanel));
      if (provider) assert.doesNotMatch(provider.errors(), /unavailable|failed/i);
      const childTimes = childCpu && childCpuTotals(children);
      if (provider) {
        const exit = once(provider.child, 'exit', { signal: AbortSignal.timeout(5000) });
        provider.child.stdin.end();
        await exit;
      }
      await Promise.all(observers.map(({ child }) => stopChild(child)));
      for (const { child, name } of children) assert.equal(child.exitCode, 0, `${name} did not shut down cleanly`);
      const metrics = observers.map((item, index) => ({ ...JSON.parse(fs.readFileSync(item.metrics, 'utf8')), view: item.view, active: index < activeInstances,
        bindingSource: diagnostics[index].binding.source, panelBytes: item.panelBytes, panelOpenMs: item.panelOpenMs,
        ...(childTimes && { reapedChildCpuMs: childTimes[index] }),
        ...(idleSeconds > 0 ? { activePhase: activeMetrics[index], idlePhase: idleMetrics[index], idleCadence: idleCadences[index] } : {}) }));
      assert.ok(metrics.every(item => item.stdoutWrites === 0), 'closed observers must never render to stdout');
      const providerMetrics = provider && JSON.parse(fs.readFileSync(provider.metrics, 'utf8'));
      if (providerMetrics) {
        assert.equal(providerMetrics.sqlite.failures, 0);
        if (childTimes) providerMetrics.reapedChildCpuMs = childTimes[count];
        footer.active = mcp.summary();
        for (const key of ['paintedRows', 'skippedFrames']) {
          const total = metrics.reduce((sum, item) => sum + item[key], 0);
          assert.equal(total, phases.panels[key], 'a closed panel must not render: ' + key);
        }
      }
      assert.ok(metrics.every(item => item.probes.ps?.count > 0 && item.probes.sqlite?.count > 0),
        'benchmark must exercise process binding and SQLite, not just render frames');
      assert.ok(metrics.every(item => item.sqlite.failures === 0),
        `SQL failures invalidate the benchmark: ${JSON.stringify(metrics.map(item => ({ pid: item.pid, sqlite: item.sqlite })))}`);
      const sum = key => Number(metrics.reduce((total, item) => total + (item[key] ?? 0), 0).toFixed(2));
      const subprocesses = {};
      for (const item of metrics) for (const [command, n] of Object.entries(item.subprocesses)) subprocesses[command] = (subprocesses[command] ?? 0) + n;
      report.runs.push({ instances: count, activeInstances, overviewInstances: observers.filter(item => item.view === 'overview').length,
        ...(providerMetrics && { provider: providerMetrics, footer }), appendBatches, backgroundRows, phases, cpuMs: sum('cpuMs'), rssSumMiB: sum('rssMiB'),
        peakRssSumMiB: sum('peakRssMiB'), stdoutWrites: sum('stdoutWrites'),
        ...(childTimes && { reapedChildCpuMs: sum('reapedChildCpuMs') }),
        worstEventLoopP95Ms: Math.max(...metrics.map(item => item.eventLoopP95Ms)),
        worstEventLoopMaxMs: Math.max(...metrics.map(item => item.eventLoopMaxMs)), wakeLatencyMs, subprocesses, metrics });
    } finally {
      clearInterval(noise);
      for (const item of observers) item.panel?.destroy();
      await Promise.all(children.map(({ child }) => stopChild(child)));
      for (const item of children) {
        try {
          const encoded = tmux(['show-option', '-qv', '-t', item.name, '@codex_hud_diagnostics']);
          fs.writeFileSync(path.join(run, `${item.child.pid}.runtime.json`), Buffer.from(encoded, 'base64'));
        } catch { /* Preserve the other evidence when a pane has already gone. */ }
        fs.writeFileSync(path.join(run, `${item.child.pid}.stdout.log`), item.output());
        if (item.panelOutput) fs.writeFileSync(path.join(run, item.child.pid + '.panel.log'), item.panelOutput);
        fs.writeFileSync(path.join(run, `${item.child.pid}.stderr.log`), item.errors());
        fs.writeFileSync(path.join(run, `${item.child.pid}.exit.json`), JSON.stringify({
          exitCode: item.child.exitCode, signal: item.child.signalCode, session: item.name,
        }, null, 2));
      }
      try { tmux(['kill-server']); } catch { /* Only this private socket. */ }
    }
  }
  console.log(JSON.stringify(report, null, 2));
  succeeded = true;
} catch (error) {
  fs.writeFileSync(path.join(root, 'failure.txt'), error.stack ?? String(error));
  fs.writeFileSync(path.join(root, 'partial-report.json'), JSON.stringify(report, null, 2));
  throw error;
} finally {
  if (succeeded) fs.rmSync(root, { recursive: true, force: true });
  else console.error(`Benchmark failed; diagnostics retained at ${root}`);
}
