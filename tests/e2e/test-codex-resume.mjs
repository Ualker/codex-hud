// Opt-in regression for the real Codex 0.180 TUI. Only the two synthetic
// threads below exist in its private home. No user settings or model calls.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import TOML from '@iarna/toml';
import { managedRegistration } from '../../dist/statusline/registration.js';
import { useControlClient } from '../helpers/attached-wrapper.mjs';
import { executeSql } from '../helpers/sqlite.mjs';
import { currentPanel } from '../helpers/panel-lease.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hud = path.join(root, 'bin/codex-hud');
function executable() {
  const entry = fs.realpathSync(process.env.CODEX_CLI_BIN || execFileSync('which', ['codex'], { encoding: 'utf8' }).trim());
  if (path.basename(entry) === 'codex') return entry;
  // Use the npm package's native binary for both the foreground CLI and daemon.
  const platform = 'codex-' + process.platform + '-' + process.arch;
  const vendor = path.resolve(path.dirname(entry), '../node_modules/@openai', platform, 'vendor');
  const binaries = fs.readdirSync(vendor).map(dir => path.join(vendor, dir, 'bin/codex')).filter(fs.existsSync);
  assert.equal(binaries.length, 1, 'Point CODEX_CLI_BIN at the native Codex executable');
  return binaries[0];
}
const cli = executable();

function seed(home, cwd, title, used) {
  const now = Math.floor(Date.now() / 1000) - 300;
  const timestamp = new Date(now * 1000).toISOString();
  const id = randomUUID();
  const dir = path.join(home, 'sessions', timestamp.slice(0, 10).replaceAll('-', '/'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-' + timestamp.slice(0, 19).replaceAll(':', '-') + '-' + id + '.jsonl');
  const tokens = { input_tokens: 12000 + used * 1000, total_tokens: 12000 + used * 1000,
    cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
  const answer = 'Recorded answer ' + title;
  const rows = [
    ['session_meta', { id, timestamp, cwd, originator: 'codex-tui', source: 'cli',
      cli_version: '0.180.0', model_provider: 'offline', base_instructions: { text: 'Offline fixture' } }],
    ['event_msg', { type: 'user_message', message: title, images: [], local_images: [], text_elements: [] }],
    ['response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: title }] }],
    ['response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] }],
    ['event_msg', { type: 'agent_message', message: answer }],
    ['event_msg', { type: 'token_count', info: { total_token_usage: tokens, last_token_usage: tokens, model_context_window: 112000 },
      rate_limits: { limit_id: 'codex', primary: { window_minutes: 300, used_percent: 18, resets_at: now + 10800 },
        secondary: { window_minutes: 10080, used_percent: 31, resets_at: now + 340000 } } }],
  ];
  fs.writeFileSync(file, rows.map(([type, payload]) => JSON.stringify({ timestamp, type, payload })).join('\n') + '\n');
  const record = { id, rollout_path: file, created_at: now, updated_at: now, source: 'cli', model_provider: 'offline',
    cwd, title, sandbox_policy: '{"type":"read-only"}', approval_mode: 'on-request', has_user_event: 1,
    cli_version: '0.180.0', first_user_message: title, preview: title, model: 'gpt-5.4' };
  const literal = v => typeof v === 'number' ? v : "'" + v.replaceAll("'", "''") + "'";
  executeSql(path.join(home, 'state_5.sqlite'), 'PRAGMA busy_timeout=3000; INSERT INTO threads (' +
    Object.keys(record).join(',') + ') VALUES (' + Object.values(record).map(literal).join(',') + ')');
  return id;
}

async function until(check, message, ms = 25000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await pause(120);
  }
  assert.fail(message);
}

async function exercise(preference, heightMode) {
  const resize = heightMode === 'stable';
  const cwd = fs.realpathSync(fs.mkdtempSync('/tmp/hud-cli-'));
  const home = path.join(cwd, '.codex');
  const bin = path.join(cwd, 'bin');
  const socket = path.join(cwd, 'tmux-' + process.getuid(), 'default');
  const control = path.join(home, 'app-server-control/app-server-control.sock');
  const proxy = 'http://127.0.0.1:1';
  const env = { HOME: cwd, TMPDIR: cwd, TMUX_TMPDIR: cwd, CODEX_HOME: home,
    CODEX_HUD_FOOTER_HEIGHT: heightMode, CODEX_HUD_BIND_TOGGLE: '0',
    PATH: [bin, path.dirname(cli), process.env.PATH].join(path.delimiter), SHELL: '/bin/bash',
    LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8', TERM: 'xterm-256color',
    XDG_CACHE_HOME: cwd + '/cache', XDG_DATA_HOME: cwd + '/data', XDG_STATE_HOME: cwd + '/state',
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '127.0.0.1',
    OPENAI_API_KEY: 'offline-fixture', CODEX_HUD_LOG_FILE: 'off', npm_config_offline: 'true' };
  const opts = { cwd, env, timeout: 30000, encoding: 'utf8', stdio: 'pipe' };
  const run = (...args) => execFileSync(args[0], args.slice(1), opts).trimEnd();
  const tm = (...args) => run('tmux', '-u', '-S', socket, '-f', '/dev/null', ...args);
  const config = path.join(home, 'config.toml');
  const register = provider => fs.writeFileSync(config, TOML.stringify({
    model: 'gpt-5.4', model_provider: 'offline', check_for_update_on_startup: false,
    cli_auth_credentials_store: 'file', analytics: { enabled: false },
    model_providers: { offline: { name: 'offline', base_url: proxy + '/v1', wire_api: 'responses', requires_openai_auth: false } },
    features: { tui_extensions_statusline: true }, projects: { [cwd]: { trust_level: 'trusted' } },
    tui: { alternate_screen: 'always', status_line: ['model-name', 'run-state'],
      ...(provider && { status_line_provider: provider }) },
    mcp_servers: { 'codex-hud': managedRegistration(process.execPath, true, socket) },
  }));
  let server, client;
  try {
    fs.mkdirSync(path.dirname(control), { recursive: true });
    fs.mkdirSync(path.dirname(socket), { mode: 0o700 });
    assert.match(run(cli, '--version'), /0\.180\./, 'This test uses the Codex 0.180 state schema and keyboard layout');
    fs.mkdirSync(bin);
    useControlClient(bin);
    register(preference);
    server = spawn(cli, ['app-server', '--listen', 'unix://', '--managed-daemon'], { cwd, env, stdio: 'ignore' });
    await until(() => fs.existsSync(control) && fs.existsSync(path.join(home, 'state_5.sqlite')), 'Private daemon did not start');
    const first = seed(home, cwd, 'FixtureStart', 24);
    // Use the actual single-pane launcher. Only the attachment uses tmux
    // control mode, so the CLI has a real PTY even on a headless runner.
    tm('new-session', '-d', '-s', 'unrelated', 'exec sleep 300');
    const original = 'personal clock %H:%M';
    tm('set-option', '-g', 'status-right', original);
    client = spawn(hud, ['--new-session', 'resume', first], { cwd, env, stdio: ['pipe', 'ignore', 'pipe'] });
    let errors = '';
    client.stderr.on('data', chunk => { errors += chunk; });
    let pane;
    await until(() => {
      assert.equal(client.exitCode, null, errors);
      pane = tm('list-panes', '-a', '-F', '#{@codex_hud_main_pane}').split('\n').find(Boolean);
      return pane && tm('display-message', '-pt', pane, '#{@codex_hud_channel}');
    }, 'The managed observer did not start');
    assert.match(pane, /^%\d+$/);
    tm('resize-window', '-t', pane, '-x', '139', '-y', '45');
    const field = k => tm('display-message', '-pt', pane, '#{' + k + '}');
    const screen = () => tm('capture-pane', '-pt', pane);
    const keys = (...args) => tm('send-keys', '-t', pane, ...args);
    const see = text => until(() => screen().includes(text), 'Missing ' + text);
    const native = () => /(\n|^) *CTX /.test(screen().split('Ask Codex to do anything').at(-1));
    const diagnostics = () => JSON.parse(Buffer.from(field('@codex_hud_diagnostics'), 'base64').toString() || '{}');
    const pid = field('pane_pid');
    await see('Recorded answer FixtureStart');
    await until(native, 'Expected a native footer at startup');
    const boundThread = () => {
      const b = diagnostics().binding;
      return b?.reliability === 'verified' && !b.publicationPending ? b.sessionId : undefined;
    };
    await until(() => boundThread() === first, 'Observer did not confirm the original thread');
    assert.equal(field('@codex_hud_provider'), 'shared');
    const tui = diagnostics().binding.tuiPid;
    const supervisor = field('@codex_hud_supervisor');
    let owner = field('@codex_hud_channel');
    const check = () => {
      assert.equal(field('pane_pid'), pid);
      assert.equal(diagnostics().binding.tuiPid, tui);
      assert.equal(field('@codex_hud_supervisor'), supervisor);
      assert.equal(field('@codex_hud_channel'), owner);
      assert.equal(field('status-right'), original);
      process.kill(tui, 0);
      const saved = TOML.parse(fs.readFileSync(config, 'utf8'));
      assert.equal(saved.tui.status_line_provider, preference);
      assert.equal(saved.mcp_servers['codex-hud'].command, process.execPath);
    };
    const verifyFooter = () => {
      const report = JSON.parse(run(hud, '--doctor', '--strict', '--json'));
      const row = report.panes.find(p => p.pane === pane);
      assert.equal(report.strict.ok, true);
      assert.equal(row.footer.launch, 'override');
      assert.equal(row.footer.visible, 'native');
      assert.equal(row.footer.provider, 'shared');
      assert.equal(report.summary.footers.native, 1);
    };
    check();
    verifyFooter();
    if (resize) {
      // A height-only resize can cut a three-row tree down to the ribbon
      // and an ellipsis. Wait for the real CLI to repaint each layout.
      for (const [height, rows] of [[21, 3], [14, 1], [15, 2], [20, 2], [21, 3], [13, 1]]) {
        tm('resize-window', '-t', pane, '-x', '114', '-y', String(height));
        await until(() => {
          const lines = screen().split('\n');
          const prompt = lines.findLastIndex(line => line === '› Ask Codex to do anything');
          const footer = lines.slice(prompt + 2, -1);
          return prompt >= 0 && footer.length === rows && !footer.at(-1).endsWith('…') &&
            footer[rows === 1 ? 0 : 1].trimStart().startsWith('CTX ');
        }, 'Truncated usage at pane height ' + height);
        assert.equal(field('pane_height'), String(height));
        check();
      }
      verifyFooter();
    }
    let selected = first;
    for (const op of ['cancel', 'select', 'new']) {
      if (op === 'select') selected = seed(home, cwd, 'FixturePicked', 53);
      keys(op === 'new' ? '/new' : '/resume');
      await pause(250);
      keys('Enter');
      if (op !== 'new') {
        await see('Resume a previous session');
        if (op === 'select') {
          keys('FixturePicked');
          await until(() => screen().split('FixturePicked').length >= 3, 'Picker did not find the seeded thread');
          keys('Enter');
          await see('Recorded answer FixturePicked');
        } else keys('Escape');
      } else await until(() => !screen().includes('Recorded answer FixturePicked'), 'New thread not opened');
      await until(() => {
        const id = boundThread();
        return op === 'new' ? id && id !== selected && id !== first : id === selected;
      }, 'Wrong thread after ' + op);
      await until(native, 'No native footer after ' + op);
      if (op === 'new') {
        // The first frame can look healthy even with a broken activity feed.
        // Require a real request after the provider's five-second grace period.
        const empty = boundThread();
        const afterGrace = Date.now() + 5000;
        await pause(5000);
        await until(() => diagnostics().lastFooterRequest?.at >= afterGrace,
          'No live request for the empty thread after startup', 35000);
        const footer = screen().split('› Ask Codex to do anything').at(-1);
        assert.match(footer, /Ready/);
        assert.doesNotMatch(footer, /Binding|Unlinked|Multi-pane/);
        assert.equal(boundThread(), empty);
        assert.equal(diagnostics().binding.awaitingFirstTurn, true);
        assert.ok(!diagnostics().rollout?.path);
      }
      check();
      verifyFooter();
      if (resize && op === 'select') {
        // Re-read the same thread on a normal observer reload while a real
        // unsent draft is on screen. No component may edit the input line.
        tm('resize-window', '-t', pane, '-x', '139', '-y', '45');
        keys('preserve-this-draft');
        await see('preserve-this-draft');
        const alias = path.join(cwd, 'node');
        fs.symlinkSync(process.execPath, alias);
        assert.match(run('env', 'PATH=' + cwd + path.delimiter + env.PATH,
          hud, '--reload', '--target', pane), /Reloaded observer/);
        assert.equal(field('@codex_hud_node'), alias);
        assert.notEqual(field('@codex_hud_channel'), owner);
        owner = field('@codex_hud_channel');
        check();
        assert.equal(boundThread(), selected);
        assert.ok(screen().includes('preserve-this-draft'));
        keys('C-u');
        await see('Ask Codex to do anything');
        await until(native, 'Reload lost the native footer');
        const panel = await currentPanel(owner, pane, until);
        try {
          await panel.see(/Current/);
          panel.key('i');
          await panel.see(/Footer native HUD/);
          panel.key('R');
          await panel.see(/Native footer visible\. No recovery needed/);
          assert.equal(boundThread(), selected);
          check();
        } finally { panel.close(); }
      }
      console.log(heightMode, preference || 'unset', op, 'PASS');
    }
  } finally {
    client?.stdin.destroy();
    if (fs.existsSync(socket)) spawnSync('tmux', ['-S', socket, 'kill-server'], opts);
    try {
      if (client) await until(() => client.exitCode !== null || client.signalCode !== null, 'Wrapper did not exit', 5000);
    } finally {
      if (server && server.exitCode === null && server.signalCode === null) {
        server.kill('SIGTERM');
        await until(() => server.exitCode !== null || server.signalCode !== null, 'Daemon did not exit', 5000)
          .catch(() => server.kill('SIGKILL'));
      }
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  }
}

for (const preference of [undefined, 'default']) {
  for (const height of ['auto', 'stable']) await exercise(preference, height);
}
