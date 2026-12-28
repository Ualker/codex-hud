// Deterministic offline workloads. Use --build /path/to/dist to compare a
// second checkout under exactly the same fixtures and sample sizes.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { statuslineFixture } from '../tests/fixtures/statusline.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const build = path.resolve(option('--build', fileURLToPath(new URL('../dist', import.meta.url))));
const iterations = Number(option('--iterations', '1000'));
const fileMiB = Number(option('--file-mib', '32'));
if (!Number.isInteger(iterations) || iterations < 1 || iterations > 100_000 ||
    !Number.isInteger(fileMiB) || fileMiB < 1 || fileMiB > 512) {
  throw new Error('iterations: 1..100000; file-mib: 1..512');
}

const report = { schemaVersion: 2, node: process.version, build, iterations, fileMiB, native: [], render: [], subprocesses: 0 };
for (const name of ['execFile', 'execFileSync', 'spawn', 'spawnSync']) {
  const original = childProcess[name];
  childProcess[name] = function(...args) { report.subprocesses++; return original.apply(this, args); };
}
syncBuiltinESMExports();

const at = new Date('2026-09-26T00:00:00Z');
const MiB = 1048576;
const ms = (value, places = 2) => Number(value.toFixed(places));
function cpuMs(start) {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}

function measure(render, reset = () => {}) {
  for (let i = 0; i < 25; i++) render();
  reset();
  const cpu = process.cpuUsage(), start = performance.now();
  for (let i = 0; i < iterations; i++) render();
  return { msPerFrame: ms((performance.now() - start) / iterations, 4),
    cpuMs: cpuMs(cpu), rssMiB: Math.round(process.memoryUsage.rss() / MiB) };
}

const load = name => import(pathToFileURL(path.join(build, name + '.js')));
async function renderSamples() {
  const { renderStatusline, toUiTree } = await load('statusline/render');
  const { renderToStdout, invalidateRenderedFrame } = await load('render/index');
  const style = { color: true, ascii: false, chinese: false };
  for (const width of [48, 80, 114, 139]) for (const mode of ['working', 'ready']) {
    const { state, data } = statuslineFixture(at.getTime());
    state.thread.agent.state = mode;
    data.keys = 'HS';
    if (mode === 'ready') {
      delete data.agents;
      delete data.tps;
    }
    const render = () => JSON.stringify(toUiTree(renderStatusline(state, data, width - 4, style)));
    const output = render();
    assert.ok(output.includes(state.thread.model.display_name) && output.includes('CTX'));
    report.native.push({ mode, width, bytes: Buffer.byteLength(output), ...measure(render) });
  }

  const calls = Array.from({ length: 6 }, (_, i) => ({ id: 'call-' + i, name: 'exec_command', status: 'running',
    timestamp: at, summary: 'npm test -- workspace', workdir: '/work/hud' }));
  const input = {
    config: { model: 'gpt-6-astra', sandbox_mode: 'danger-full-access' },
    git: { isGitRepo: true, branch: 'review', isDirty: true },
    project: { cwd: '/work/hud', projectName: 'hud', skillsCount: 10, mcpCount: 2, hooksCount: 1 },
    sessionStart: at,
    session: { id: 'root', title: '验证日志解析与多会话导航', cwd: '/work/hud', startTime: at, model: 'gpt-6-astra' },
    turnActivity: { phase: 'running-tool', since: at, lastActivityAt: at },
    contextUsage: { used: 42000, total: 100000, percent: 42 },
    toolActivity: { recentCalls: calls, runningCalls: calls, totalCalls: 6, callsByType: { exec_command: 6 }, lastUpdateTime: at },
    agentActivity: { activeAgentCount: 0, visibleAgentCount: 0, rows: [] },
    overview: { sessions: Array.from({ length: 20 }, (_, i) => ({
      id: 'session-' + i, projectName: 'hud', title: 'Task ' + i, tmuxSession: 'codex-hud-bench-' + i,
      turnActivity: { phase: i % 3 ? 'thinking' : 'awaiting-approval', since: at, lastActivityAt: at },
      contextUsage: { used: 100, total: 1000, percent: 10 }, lastActivityAt: at,
    })), updatedAt: at },
  };
  // Real panels use a terminal lease and incremental updates, not a pipe.
  const originalNow = Date.now;
  Date.now = () => at.getTime() + 42000;
  try {
    for (const rows of [12, 24, 38]) for (const mode of ['single', 'overview']) {
      let panelWrites = 0;
      const panel = { terminal: { columns: 140, rows, write: () => panelWrites++ },
        tab: mode === 'single' ? 'current' : 'overview', page: 0 };
      const data = { ...input, displayMode: mode };
      const sample = measure(() => renderToStdout(data, panel), () => { invalidateRenderedFrame(); panelWrites = 0; });
      assert.equal(panelWrites, 1, 'identical panel frames must be coalesced');
      report.render.push({ mode, rows, width: 140, ...sample, panelWrites });
    }
  } finally { Date.now = originalNow; }
}

async function readerSamples(dir) {
  const { RolloutParser } = await load('collectors/rollout');
  const { AgentActivityCollector } = await load('collectors/agent-activity');
  const file = path.join(dir, 'rollout.jsonl');
  const line = (type, payload) => JSON.stringify({ timestamp: at.toISOString(), type, payload }) + '\n';
  fs.writeFileSync(file, line('session_meta', { id: 'root', cwd: '/work/hud', timestamp: at.toISOString() }));
  const filler = line('response_item', { type: 'reasoning', summary: [], content: 'x'.repeat(1000) });
  const block = filler.repeat(Math.ceil(MiB / Buffer.byteLength(filler)));
  for (let i = 0; i < fileMiB; i++) fs.appendFileSync(file, block);
  fs.appendFileSync(file, line('event_msg', { type: 'token_count', info: { total_token_usage: { total_tokens: 1000 },
    last_token_usage: { total_tokens: 1000 }, model_context_window: 128000 } }));
  const bytes = fs.statSync(file).size;
  const parsers = Array.from({ length: 4 }, () => {
    const parser = new RolloutParser();
    parser.setRolloutPath(file, 'root');
    return parser;
  });
  const agent = new AgentActivityCollector({ inactivityTimeoutMs: 900000 });
  agent.setRootSession({ path: file, sessionId: 'root', timestamp: at, modifiedAt: at, size: bytes });
  report.logs = { readers: parsers.length, bytes, ...await measureReader(async () => {
    await Promise.all(parsers.map(async parser => {
      let cursor = -1;
      let result;
      do {
        result = await parser.parse();
        const { offset } = parser.getDiagnostics();
        assert.ok(offset > cursor, 'reader did not advance');
        cursor = offset;
      } while (result?.hasMore);
      assert.equal(cursor, bytes);
      assert.equal(result.tokenUsage.last_token_usage.total_tokens, 1000, 'last token event must be included');
    }));
  }) };
  report.agents = await measureReader(async () => {
    assert.ok(!(await agent.collect()).rootTrackingError, 'root history could not be verified');
  });
}

async function measureReader(read) {
  const monitor = monitorEventLoopDelay({ resolution: 1 });
  const initialRss = process.memoryUsage.rss();
  let peak = initialRss;
  const sample = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 5);
  monitor.enable();
  try {
    await delay(5);
    const cpu = process.cpuUsage(), started = performance.now();
    await read();
    const coldMs = ms(performance.now() - started), used = cpuMs(cpu);
    await delay(5);
    monitor.disable();
    const warm = performance.now();
    await read();
    const unchangedMs = ms(performance.now() - warm), rss = process.memoryUsage.rss();
    return { coldMs, unchangedMs, cpuMs: used, rssMiB: Math.round(rss / MiB),
      rssDeltaMiB: Math.round((rss - initialRss) / MiB), peakRssDeltaMiB: Math.round((Math.max(peak, rss) - initialRss) / MiB),
      eventLoopP95Ms: ms(monitor.percentile(95) / 1e6), eventLoopMaxMs: ms(monitor.max / 1e6) };
  } finally {
    monitor.disable();
    clearInterval(sample);
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-bench-'));
try {
  for (const key of Object.keys(process.env)) if (/^(CODEX_|CMUX_|TMUX|XDG_)/.test(key)) delete process.env[key];
  Object.assign(process.env, { HOME: dir, CODEX_HOME: dir, CODEX_HUD_LANG: 'en', NO_COLOR: '1' });
  await renderSamples();
  await readerSamples(dir);
  console.log(JSON.stringify(report, null, 2));
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
