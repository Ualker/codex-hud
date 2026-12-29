// Exercise interleaved requests to one provider with real popup files and
// independent rollout cursors. Keep every path, including Details, private.
import assert from 'node:assert/strict';
import { executeSql } from '../helpers/sqlite.mjs';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { statuslineFixture } from '../fixtures/statusline.mjs';
import { canonicalSessionMeta, cleanupAgentTestRoot, makeAgentTestRoot, taskStarted } from '../helpers/agent-rollout-fixture.mjs';

const home = realpathSync(makeAgentTestRoot());
const dir = join(home, 'details');
Object.assign(process.env, { HOME: home, CODEX_HOME: home, XDG_STATE_HOME: home, XDG_CACHE_HOME: home,
  PATH: home + ':' + process.env.PATH });
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'CODEX_HUD_HIDE_TITLES', 'CODEX_SESSIONS_PATH']) delete process.env[key];
const { dateDirectory } = await import('../../dist/collectors/rollout-discovery.js');
const { releaseIdleSqliteWorker } = await import('../../dist/collectors/sqlite.js');
const { AsyncSnapshotCache } = await import('../../dist/utils/async-snapshot-cache.js');
const { FooterViews } = await import('../../dist/statusline/views.js');
const { Popup } = await import('../../dist/statusline/details.js');
const warnings = [], panes = [];
const routes = new AsyncSnapshotCache([], async () => panes.slice(), { ttlMs: 750 });
const tty = { width: 104, height: 40 };
const options = { terminalSize: () => tty, report: source => warnings.push(source), popup: owner => new Popup(dir, owner) };
const shared = new FooterViews({ ...options, routes });
const embedded = new FooterViews(options);
const file = (state, pid) => join(dir, state.thread.id + '.' + pid + '.json');
const details = (state, pid) => JSON.parse(readFileSync(file(state, pid), 'utf8')).join('\n');

try {
  const now = Date.now(), stamp = new Date(now).toISOString();
  const folder = dateDirectory(join(home, 'sessions'), new Date(now));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(home, 'git'), '#!/bin/sh\n' +
    'if [ "${PWD##*/}" = blocking ]; then echo $$ >"$HOME/probe"; exec sleep 8; fi\n' +
    'echo "branch-${PWD##*/}"\n', { mode: 0o755 });
  const make = (index, label, hideTitles) => {
    const { state } = statuslineFixture(now);
    const { thread } = state;
    const id = thread.id = thread.id.slice(0, -1) + index;
    thread.name = 'title-' + label;
    thread.model.display_name = 'model-' + label;
    thread.workspace.cwd = join(home, label);
    mkdirSync(thread.workspace.cwd);
    panes.push({ thread: id, tui: 100 + index, width: 116, height: 40, hideTitles,
      style: { color: false, ascii: true, chinese: hideTitles } });
    const rows = [canonicalSessionMeta({ id, timestamp: stamp }),
      taskStarted({ turnId: 't', timestamp: stamp, startedAt: Math.floor(now / 1000) })];
    if (index === 1) rows.push({ type: 'event_msg', timestamp: stamp,
      payload: { type: 'plan_update', turn_id: 't', plan: [{ step: 'one', status: 'completed' }] } });
    writeFileSync(join(folder, 'rollout-2026-01-01T00-00-00-' + id + '.jsonl'),
      rows.map(r => JSON.stringify(r) + '\n').join(''));
    return state;
  };
  const a = make(1, 'alpha', true), b = make(2, 'beta', false);
  b.account.rate_limits[0].primary_limit.used_percent = 95;
  b.thread.usage.total.output_tokens = 50000;
  await routes.refresh();
  const draw = async () => {
    const first = await shared.render(a);
    const second = await shared.render(b);
    assert.match(JSON.stringify(first), /model-alpha/);
    assert.match(JSON.stringify(second), /model-beta/);
    return [details(a, 101), details(b, 102)];
  };
  await draw();
  await delay(300);
  a.thread.usage.total.output_tokens += 60;
  let [left, right] = await draw();
  assert.match(left, /tok\/s  [0-9.]+/);
  assert.doesNotMatch(right, /tok\/s/);
  for (let i = 0; i < 80; i++) {
    [left, right] = await draw();
    if (left.includes('任务进度') && left.includes('branch-alpha') && right.includes('branch-beta')) break;
    await delay(50);
  }
  assert.match(left, /任务进度  1\/1/);
  assert.match(left, /分支  branch-alpha/);
  assert.match(left, /5h 剩余  64%/);
  assert.doesNotMatch(left, /title-|beta/);
  assert.match(right, /Branch  branch-beta/);
  assert.match(right, /5h left  5%/);
  assert.match(right, /title-beta/);
  assert.doesNotMatch(right, /alpha|tok\/s|Plan/);

  panes[0].height = 13;
  await routes.refresh(true);
  const compact = await shared.render(a);
  assert.equal(compact.children.length, 1);
  assert.match(JSON.stringify(compact), /CTX .*5h .*64%.*7d .*42%/);
  assert.ok((await shared.render(b)).children.length > 1, 'another pane retains its own height');
  panes[0].height = 40;
  await routes.refresh(true);
  assert.ok((await shared.render(a)).children.length > 1);

  a.thread.workspace.cwd = b.thread.workspace.cwd;
  await shared.render(a);
  assert.doesNotMatch(details(a, 101), /branch-alpha|tok\/s/, 'changing cwd resets the old view');
  assert.equal(details(b, 102), right);
  panes[0].tui = 201;
  await routes.refresh(true);
  await shared.render(a);
  assert(!existsSync(file(a, 101)) && existsSync(file(a, 201)));
  const solo = panes[0];
  panes[0] = { thread: solo.thread, width: 90, height: 13, hideTitles: true, keys: '-', ambiguous: true,
    style: { color: false, ascii: true, chinese: true } };
  await routes.refresh(true);
  const multiple = JSON.stringify(await shared.render(a));
  assert.match(multiple, /多窗口/);
  assert.match(multiple, /model-alpha/);
  assert.doesNotMatch(multiple, /title-|详情|总览/);
  assert(!existsSync(file(a, 201)), 'withdraw an existing private popup on ambiguity');
  panes[0] = solo;
  await routes.refresh(true);
  await shared.render(a);
  assert(existsSync(file(a, 201)), 'resume private details once the owner is verified again');
  panes.shift();
  await routes.refresh(true);
  const pending = await shared.render(a);
  assert.equal(pending.children.length, 1);
  assert.match(JSON.stringify(pending), /CTX .*5h .*7d .*Binding.*model-alpha/);
  assert.doesNotMatch(JSON.stringify(pending), /[^\x20-\x7e]|title-|branch-|Overview|Details/);
  assert(!existsSync(file(a, 201)), 'withdraw Details on an unverified route');
  // A second column sends requests for its own thread on the same MCP
  // connection. Keep its native usage without exposing either pane's data.
  const side = structuredClone(b);
  side.thread.id = b.thread.id.slice(0, -1) + '3';
  side.thread.model.display_name = 'side-model';
  side.thread.usage.context.used_percentage = 13;
  executeSql(join(home, 'state_5.sqlite'), `CREATE TABLE threads(id TEXT PRIMARY KEY, thread_source TEXT);
    INSERT INTO threads VALUES ('${side.thread.id}', 'tui_side_chat');`);
  let sideFrame = await shared.render(side);
  assert.match(JSON.stringify(sideFrame), /Binding/, 'the first frame never waits for a metadata query');
  for (let i = 0; i < 120; i++) {
    sideFrame = await shared.render(side);
    if (JSON.stringify(sideFrame).includes('Side')) break;
    await delay(25);
  }
  assert.equal(sideFrame.children.length, 1);
  assert.match(JSON.stringify(sideFrame), /CTX .*13%.*5h .*5%.*Side.*side-model/);
  assert.doesNotMatch(JSON.stringify(sideFrame), /Binding|doctor|title-|branch-|Overview|Details/);
  assert.ok(!readdirSync(dir).some(name => name.startsWith(side.thread.id)));
  assert.match(JSON.stringify(await shared.render(a)), /Binding/, 'a real route miss still needs binding');
  assert.equal(details(b, 102), right);
  shared.close();
  assert.deepEqual(readdirSync(dir), []);

  tty.height = 14;
  assert.equal((await embedded.render(a)).children.length, 1);
  tty.height = 15;
  assert.equal((await embedded.render(a)).children.length, 2);
  await embedded.render(b);
  assert.deepEqual(readdirSync(dir), [b.thread.id + '.' + process.ppid + '.json']);
  const marker = join(home, 'probe');
  b.thread.workspace.cwd = join(home, 'blocking');
  mkdirSync(b.thread.workspace.cwd);
  await embedded.render(b);
  for (let i = 0; i < 100 && !existsSync(marker); i++) await delay(10);
  const pid = Number(readFileSync(marker, 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  const alive = () => {
    try { process.kill(pid, 0); return true; }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  };
  assert.ok(alive());
  embedded.close();
  for (let i = 0; i < 60 && alive(); i++) await delay(10);
  assert(!alive(), 'retiring a view must cancel a blocked branch probe before the command timeout');
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(warnings, []);
  console.log('test-statusline-views: PASS (isolation, privacy, owner change and embedded switch)');
} finally {
  shared.close();
  embedded.close();
  await releaseIdleSqliteWorker();
  cleanupAgentTestRoot(home);
}
