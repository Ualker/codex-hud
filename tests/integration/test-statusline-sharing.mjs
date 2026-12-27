// Independent provider instances share short-lived reads. A slow tmux server
// must not make every client launch a second collector or cross route scopes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { statuslineFixture } from '../fixtures/statusline.mjs';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'hud-readers-')));
Object.assign(process.env, { HOME: home, CODEX_HOME: join(home, '.codex'), XDG_STATE_HOME: join(home, 'state'),
  PATH: home + ':' + process.env.PATH });
delete process.env.GIT_DIR;
delete process.env.GIT_WORK_TREE;
const repo = join(home, 'repository'), alias = join(home, 'alias');
const calls = cmd => readFileSync(join(home, 'calls'), 'utf8').split('\n').filter(s => s === cmd).length;
const mock = (cmd, script) => writeFileSync(join(home, cmd),
  '#!/bin/sh\necho ' + cmd + ' >> "$HOME/calls"\n' + script + '\n', { mode: 0o755 });
let child;
try {
  mkdirSync(process.env.CODEX_HOME);
  mkdirSync(repo);
  symlinkSync(repo, alias);
  mock('tmux', 'sleep 0.22');
  mock('git', `case "$1" in
    symbolic-ref) sleep 0.12; echo feature ;;
    status) echo "# branch.head new-head" ;;
    *) exit 7 ;;
  esac`);
  const { paneRoutes } = await import('../../dist/statusline/panes.js');
  const { footerBranch, sharedGitStatus } = await import('../../dist/collectors/git.js');
  const readers = Array.from({ length: 6 }, () => paneRoutes('/example/one'));
  const [heads, routes] = await Promise.all([
    Promise.all(readers.map((_, i) => footerBranch(i % 2 ? repo : alias, true))),
    Promise.all(readers.map(r => r.refresh())),
  ]);
  assert.deepEqual(heads, Array(6).fill('feature'));
  assert.deepEqual(routes, Array.from({ length: 6 }, () => []));
  assert.equal(calls('git'), 1);
  assert.equal(calls('tmux'), 1);
  await paneRoutes('/example/two').refresh();
  assert.equal(calls('tmux'), 2, 'different tmux sockets must stay isolated');
  assert.equal((await sharedGitStatus(repo, repo)).branch, 'new-head');
  assert.equal(await footerBranch(alias, true), 'new-head', 'prefer the latest companion status');
  assert.equal(calls('git'), 2, 'a fresh full snapshot avoids a redundant HEAD process');
  assert.equal(await footerBranch(alias, false), 'feature', 'embedded mode stays independent');
  assert.equal(calls('git'), 3);
  mock('git', 'echo "fatal: not a git repository" >&2; exit 128');
  assert.equal(await footerBranch(home, true), undefined);
  assert.equal(await footerBranch(home, true), undefined);
  assert.equal(calls('git'), 4, 'a confirmed non-repository is a cacheable result');

  // Force backpressure, including many complete lines in a single stdin chunk.
  const { state } = statuslineFixture();
  state.thread.workspace.cwd = home;
  const script = fileURLToPath(new URL('../../dist/statusline/server.js', import.meta.url));
  child = spawn(process.execPath, [script], { cwd: home, timeout: 15000 });
  const exit = once(child, 'exit');
  let warnings = '', seen = 0;
  child.stderr.on('data', data => { warnings += String(data); });
  const n = 600;
  child.stdin.end(Array.from({ length: n }, (_, id) => JSON.stringify({ jsonrpc: '2.0', id, method: 'resources/read',
    params: { uri: 'ui://codex-hud/footer', _meta: { 'com.openai/codex-statusline-state': state } } })).join('\n') + '\n');
  await delay(300);
  for await (const line of createInterface({ input: child.stdout })) {
    const response = JSON.parse(line);
    assert.equal(response.id, seen++);
    assert.ok(response.result?.contents?.[0]?.text);
  }
  assert.deepEqual(await exit, [0, null]);
  assert.equal(seen, n);
  assert.doesNotMatch(warnings, /MaxListenersExceededWarning|Unhandled|Cannot render/);
  console.log('test-statusline-sharing: PASS (6 readers, socket isolation, Git reuse, 600 ordered replies)');
} finally {
  if (child && child.exitCode === null) child.kill();
  rmSync(home, { recursive: true, force: true });
}
