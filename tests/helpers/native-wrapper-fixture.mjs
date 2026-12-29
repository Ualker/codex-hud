import { stopTmux } from './stop-tmux.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { recordTuiStart, useControlClient } from './attached-wrapper.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));

export async function until(check, message) {
  const end = Date.now() + 15_000;
  do {
    if (check()) return;
    await delay(50);
  } while (Date.now() < end);
  assert.fail(message);
}

export function gone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}

// Read only the environment fields under test, after the real observer has
// applied its settings. Keep dist and its build fingerprint intact.
const probe = `
const fs = require('node:fs');
const keys = ['CODEX_HOME', 'CODEX_SESSIONS_PATH', 'CODEX_HUD_CWD', 'CODEX_HUD_LABEL', 'CODEX_HUD_LAYOUT',
  'CODEX_HUD_DETAILS', 'CODEX_HUD_TOOL_DETAILS', 'NO_COLOR', 'CODEX_HUD_TMUX_STYLE', 'CODEX_HUD_HIDE_TITLES',
  'CODEX_HUD_ICONS', 'CODEX_HUD_ASCII',
  'CODEX_HUD_HYPERLINKS', 'CODEX_HUD_NOTIFY_CMD', 'CMUX_SURFACE_ID', 'CMUX_WORKSPACE_ID', 'CMUX_AGENT_LAUNCH_TEST'];
function report(name) {
  const file = process.env.HOME + '/' + name + '.json';
  fs.writeFileSync(file + '.tmp', JSON.stringify({
    pid: process.pid, parentPid: process.ppid, cwd: process.cwd(), args: process.argv.slice(2), path: process.env.PATH,
    isolated: !['CMUX_SOCKET_CAPABILITY', 'CMUX_SOCKET_PASSWORD', 'CMUX_LAUNCH_CREDENTIAL',
      'CMUX_TUI_SHELL_STATE', 'CMUX_SESSION_OUTER_ZSH', 'CMUX_SESSION_PLAN'].some(k => k in process.env),
    ...Object.fromEntries(keys.map(k => [k, process.env[k] ?? null])),
  }));
  fs.renameSync(file + '.tmp', file);
}
if (process.argv[2] === '--observe') {
  const timer = setInterval(() => {
    if (!process.env.CODEX_HUD_MAIN_PANE) return;
    clearInterval(timer);
    report(process.pid);
  }, 10);
  timer.unref();
}
module.exports = report;
`;

const fakeCodex = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'app-server') process.exit(1);
// Independently apply --cd, retaining argv so a rewritten prompt is visible.
let directory;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--') break;
  if (['-c', '--config'].includes(args[i])) { i++; continue; }
  if (['-C', '--cd'].includes(args[i])) directory = args[++i];
  else if (args[i].startsWith('--cd=')) directory = args[i].slice(5);
  else if (args[i].startsWith('-C')) directory = args[i].slice(2).replace(/^=/, '');
}
if (directory) process.chdir(directory);
require('./probe.cjs')(process.env.TMUX_PANE);
setTimeout(() => {}, 120000);
`;

export async function withNativeWrapper(run) {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/hud-wrap-'));
  const dir = name => fs.mkdirSync(path.join(root, name), { recursive: true, mode: 0o700 });
  const checkout = dir("caller's checkout 中文 $literal"), bin = dir('bin');
  const wrapper = path.join(checkout, 'bin/codex-hud');
  const env = {
    HOME: dir('home'), TMPDIR: root, TMUX_TMPDIR: dir('socket'), TERM: 'xterm-256color',
    SHELL: '/bin/sh', PATH: bin + path.delimiter + process.env.PATH,
    LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
    NODE_OPTIONS: '--require=' + path.join(bin, 'probe.cjs'), npm_config_offline: 'true',
    CODEX_HUD_BIND_TOGGLE: '0', CODEX_HUD_LOG_FILE: 'off',
  };
  const children = [];
  const opts = { cwd: checkout, env, encoding: 'utf8', stdio: 'pipe', timeout: 30_000 };
  const tmux = (...args) => execFileSync('tmux', args, opts).trim();
  const option = (target, key) => tmux('show-option', '-qv', '-t', target, '@codex_hud_' + key);
  const pane = (target, format) => tmux('display-message', '-p', '-t', target, format);
  const snapshot = (target, key) => {
    const value = option(target, key);
    return value && JSON.parse(Buffer.from(value, 'base64'));
  };
  const report = name => {
    const file = path.join(env.HOME, name + '.json');
    return fs.existsSync(file) && JSON.parse(fs.readFileSync(file));
  };
  const sessions = () => tmux('list-sessions', '-F', '#{session_name}').split('\n');
  const control = (args, caller = env, status = 0) => {
    const result = spawnSync(wrapper, args, { ...opts, env: caller });
    if (result.error) throw result.error;
    assert.equal(result.status, status, result.stdout + result.stderr);
    return result.stdout + result.stderr;
  };
  function start(args, caller = env, cwd = checkout, installation = checkout) {
    const child = spawn(path.join(installation, 'bin/codex-hud'), args, { cwd, env: caller, stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    child.output = '';
    for (const pipe of [child.stdout, child.stderr]) pipe.on('data', chunk => { child.output += chunk; });
    return child;
  }
  async function launch({ options = [], args = [], caller = env, cwd = checkout, installation = checkout } = {}) {
    const prior = sessions();
    const client = start(['--new-session', ...options, '--no-daemon', ...args], caller, cwd, installation);
    let session, main;
    await until(() => {
      assert.equal(client.exitCode, null, client.output);
      session = sessions().find(item => !prior.includes(item));
      main = session && option(session, 'main_pane');
      return main && report(main);
    }, 'wrapper did not start the foreground CLI');
    const codex = report(main);
    recordTuiStart(codex.CODEX_HOME || path.join(env.HOME, '.codex'), codex.pid);
    const diagnostics = () => snapshot(session, 'diagnostics');
    await until(() => {
      const binding = snapshot(session, 'bound');
      const live = diagnostics();
      return binding?.freshPrompt && binding.ownerPid === live?.pid && live.binding.awaitingSessionId &&
        !live.binding.publicationPending && report(binding.ownerPid) && pane(main, '#{@codex_hud_channel}');
    }, 'observer did not publish a verified ready prompt');
    const mainPid = pane(main, '#{pane_pid}');
    const assertIntact = () => {
      const live = diagnostics();
      assert.equal(live.role, 'observer');
      assert.equal(live.mainPane, main);
      assert.equal(live.mainPid, Number(mainPid));
      assert.equal(live.parentPid, Number(pane(main, '#{@codex_hud_supervisor}')));
      assert.equal(snapshot(session, 'bound').ownerPid, live.pid);
      assert.equal(pane(main, '#{pane_pid}|#{pane_dead}|#{window_panes}|#{@codex_hud_layout}|#{@codex_hud_pane}'),
        mainPid + '|0|1|native|');
      assert.equal(report(main).pid, codex.pid, 'the foreground CLI must not be relaunched');
      process.kill(codex.pid, 0);
    };
    assert.equal(pane(session, '#{session_attached}'), '1', client.output);
    assert.equal(option(session, 'provider'), 'embedded');
    assert.equal(pane(main, '#{pane_active}'), '1');
    assertIntact();
    return { session, main, codex, diagnostics, observer: () => report(diagnostics().pid), assertIntact };
  }
  try {
    for (const name of ['bin', 'scripts', 'src', 'dist', 'install.sh', 'uninstall.sh', 'node_modules',
      'package.json', 'package-lock.json', 'tsconfig.json', '.npmrc']) {
      const src = path.join(repo, name);
      if (fs.existsSync(src)) fs.cpSync(src, path.join(checkout, name), { recursive: true, verbatimSymlinks: true });
    }
    fs.writeFileSync(path.join(bin, 'probe.cjs'), probe);
    fs.writeFileSync(path.join(bin, 'codex'), fakeCodex, { mode: 0o755 });
    useControlClient(bin);
    execFileSync('bash', ['-c', 'source scripts/build-lock.sh && record_dependency_inputs "$PWD"'], opts);
    await run({ root, dir, checkout, env, tmux, option, snapshot, pane, sessions, control, start, launch });
  } finally {
    for (const child of children) child.stdin.destroy();
    await stopTmux(env.TMUX_TMPDIR);
    // kill-server returns before observers flush Node's compile cache and
    // supervisors finish their tmux exit traps. Include retired generations
    // from reloads and respawns, even after their pane metadata is gone.
    const workers = new Set();
    for (const file of fs.readdirSync(env.HOME)) {
      if (!/^[0-9]+\.json$/.test(file)) continue;
      const { pid, parentPid } = report(file.slice(0, -5));
      workers.add(pid);
      workers.add(parentPid);
    }
    await until(() => children.every(child => child.exitCode !== null || child.signalCode !== null) &&
      [...workers].every(gone), 'wrapper, observer or supervisor still using the test checkout');
    fs.rmSync(root, { recursive: true, force: true });
  }
}
