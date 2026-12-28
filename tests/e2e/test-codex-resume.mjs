// Opt-in regression for the real Codex 0.180 TUI. Only the two synthetic
// threads below exist in its private home. No user settings or model calls.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import TOML from '@iarna/toml';
import { managedRegistration } from '../../dist/statusline/registration.js';
import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';
import { executeSql } from '../helpers/sqlite.mjs';
import { currentPanel } from '../helpers/panel-lease.mjs';

const root = fs.realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hud = path.join(root, 'bin/codex-hud');
function executable() {
  const entry = fs.realpathSync(process.env.CODEX_CLI_BIN || execFileSync('which', ['codex'], { encoding: 'utf8' }).trim());
  if (path.basename(entry) === 'codex') return entry;
  // Use the npm package's native binary. A Node shim between the pane
  // shell and Codex must fail the real migration's foreground check.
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

async function exercise(migrated, preference) {
  const resize = migrated && !preference;
  const cwd = fs.realpathSync(fs.mkdtempSync('/tmp/hud-cli-'));
  const home = path.join(cwd, '.codex');
  const socket = path.join(cwd, 'tmux-' + process.getuid(), 'default');
  const control = path.join(home, 'app-server-control/app-server-control.sock');
  const proxy = 'http://127.0.0.1:1';
  const env = { HOME: cwd, TMPDIR: cwd, TMUX_TMPDIR: cwd, CODEX_HOME: home,
    ...(resize && { CODEX_HUD_FOOTER_HEIGHT: 'stable' }),
    PATH: path.dirname(cli) + path.delimiter + process.env.PATH, SHELL: '/bin/bash',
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
  let server;
  try {
    fs.mkdirSync(path.dirname(control), { recursive: true });
    fs.mkdirSync(path.dirname(socket), { mode: 0o700 });
    assert.match(run(cli, '--version'), /0\.180\./, 'This test uses the Codex 0.180 state schema and keyboard layout');
    register(migrated ? { server: 'codex-hud', tool: 'statusline' } : preference);
    server = spawn(cli, ['app-server', '--listen', 'unix://', '--managed-daemon'], { cwd, env, stdio: 'ignore' });
    await until(() => fs.existsSync(control) && fs.existsSync(path.join(home, 'state_5.sqlite')), 'Private daemon did not start');
    const session = 'codex-hud-offline';
    const first = seed(home, cwd, 'FixtureStart', 24);
    const command = migrated
      ? ['bash', '-c', '"$1" --remote unix:// resume "$2"; exit $?', 'fixture', cli, first]
      : ['bash', path.join(root, 'bin/lib/native-codex.sh'), cli, process.execPath, 'shared', 'resume', first];
    const pane = tm('new-session', '-dP', '-F', '#{pane_id}', '-s', session, '-x', '139', '-y', '45', '--', ...command);
    assert.match(pane, /^%\d+$/);
    const field = k => tm('display-message', '-pt', pane, '#{' + k + '}');
    const screen = () => tm('capture-pane', '-pt', pane);
    const keys = (...args) => tm('send-keys', '-t', pane, ...args);
    const see = text => until(() => screen().includes(text), 'Missing ' + text);
    const native = () => /(\n|^) *CTX /.test(screen().split('Ask Codex to do anything').at(-1));
    const diagnostics = () => JSON.parse(Buffer.from(field('@codex_hud_diagnostics'), 'base64').toString() || '{}');
    const pid = field('pane_pid');
    const original = field('status-right');
    await see('Recorded answer FixtureStart');
    await until(native, 'Expected a native footer at startup');
    if (migrated) {
      // Reproduce the exact post-migration owner and restore the ordinary
      // user preference, without depending on a historical HUD checkout.
      const marker = randomBytes(16).toString('hex');
      const fields = { root, cwd, main_pane: pane, node: process.execPath, path: env.PATH, provider: 'shared',
        layout: 'native', namespace: getCodexDataNamespace(env), session_start: String(Math.floor(Date.now() / 1000)), hide_titles: '0' };
      for (const [k, v] of Object.entries(fields)) tm('set-option', '-t', pane, '@codex_hud_' + k, v);
      run(process.execPath, path.join(root, 'dist/observer/control.js'), 'init', session);
      tm('set-option', '-p', '-t', pane, '@codex_hud_job', marker);
      tm('run-shell', '-b', '-t', pane, 'exec /bin/bash #{q:@codex_hud_root}/bin/codex-hud-observer --adopt ' +
        pane + ' ' + pid + ' ' + marker);
      register(preference);
      await until(() => diagnostics().binding?.sessionId === first, 'Wait for verified startup');
    }
    assert.equal(field('@codex_hud_provider'), 'shared');
    const tui = migrated ? diagnostics().binding.tuiPid : Number(pid);
    let owner = field('@codex_hud_channel');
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
        assert.equal(diagnostics().binding.tuiPid, tui);
        assert.equal(field('@codex_hud_channel'), owner);
        assert.equal(field('status-right'), original);
      }
      const report = JSON.parse(run(hud, '--doctor', '--strict', '--json'));
      assert.equal(report.panes.find(p => p.pane === pane).footer.visible, 'native');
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
      if (migrated) {
        const percent = { cancel: '24% used', select: '53% used', new: '-' }[op];
        const expected = 'HUD CTX ' + percent + ' 5h 82% 7d 69% left';
        await until(() => {
          const compact = field('T:status-right');
          if (compact.includes('HUD CTX ') && !compact.includes('CTX -')) assert.equal(compact, expected);
          return compact === expected;
        }, 'No matching temporary usage after ' + op);
        // The old client still needs its temporary usage after /resume
        // at 13 rows. Enlarge the fixture before the guarded menu recovery.
        if (resize && op === 'cancel') tm('resize-window', '-t', pane, '-x', '139', '-y', '45');
        await until(() => {
          const b = diagnostics().binding;
          return b?.reliability === 'verified' && (op === 'new' ? b.sessionId && b.sessionId !== selected : b.sessionId === selected);
        }, 'Wrong thread after ' + op);
        const before = diagnostics().binding.sessionId;
        const args = ['--migrate', '--target', pane];
        if (op === 'cancel') {
          if (!preference) {
            // A second picker while the fallback is still active invalidates
            // its previous proof, even if the user eventually cancels again.
            keys('/resume');
            await pause(250);
            keys('Enter');
            await see('Resume a previous session');
            await until(() => field('T:status-right').startsWith('HUD Binding'), 'Old CTX survived a second picker');
            keys('Escape');
            await until(() => field('T:status-right') === expected, 'Did not revalidate the same thread');
            // A new shell can resolve the same Node through a different
            // absolute path. Reloading must not break the recovery below.
            const alias = path.join(cwd, 'node');
            fs.symlinkSync(process.execPath, alias);
            const supervisor = field('@codex_hud_supervisor');
            assert.match(run('env', 'PATH=' + cwd + path.delimiter + env.PATH,
              hud, '--reload', '--target', pane), /Reloaded observer/);
            assert.equal(field('@codex_hud_node'), alias);
            assert.equal(field('@codex_hud_supervisor'), supervisor);
            assert.notEqual(field('@codex_hud_channel'), owner);
            owner = field('@codex_hud_channel');
            await until(() => field('T:status-right') === expected, 'Reload lost temporary usage');
            const doctor = spawnSync(hud, ['--doctor', '--strict', '--json'], opts);
            assert.ok(doctor.status > 0);
            const report = JSON.parse(doctor.stdout);
            assert.ok(report.strict.issues.some(issue => issue.code === 'footer-default'));
            assert.equal(report.summary.footers.compact, 1);
            assert.equal(report.summary.footers.classic, 1);
            const panel = await currentPanel(field('@codex_hud_channel'), pane, until);
            try {
              await panel.see(/Current/);
              panel.key('i');
              await panel.see(/Footer Codex default.*tmux usage visible/s);
              panel.key('R');
              await panel.see(new RegExp('codex-hud --migrate --target ' + pane + ' --dry-run'));
              assert.equal(field('T:status-right'), expected, 'recovery help must leave the live fallback alone');
              assert.equal(diagnostics().binding.sessionId, before);
              assert.equal(field('pane_pid'), pid);
            } finally { panel.close(); }
          }
          keys('preserve-this-draft');
          await see('preserve-this-draft');
          assert.notEqual(spawnSync(hud, args, opts).status, 0);
          assert.ok(screen().includes('preserve-this-draft'));
          keys('C-u');
          await see('Ask Codex to do anything');
        }
        assert.match(run(hud, ...args, '--dry-run'), /keep existing observer/);
        assert.equal(field('T:status-right'), expected);
        assert.match(run(hud, ...args), /Restored native HUD/);
        await until(() => field('status-right') === original, 'tmux did not resume the inherited status');
        assert.equal(diagnostics().binding.sessionId, before);
        assert.equal(diagnostics().binding.tuiPid, tui);
        assert.equal(field('@codex_hud_channel'), owner);
      }
      await until(native, 'No native footer after ' + op);
      assert.equal(field('pane_pid'), pid);
      process.kill(tui, 0);
      const saved = TOML.parse(fs.readFileSync(config, 'utf8'));
      assert.equal(saved.tui.status_line_provider, preference);
      assert.equal(saved.mcp_servers['codex-hud'].command, process.execPath);
      console.log(migrated ? 'migrated' : 'direct', preference || 'unset', op, 'PASS');
    }
  } finally {
    if (fs.existsSync(socket)) spawnSync('tmux', ['-S', socket, 'kill-server'], opts);
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      await until(() => server.exitCode !== null || server.signalCode !== null, 'Daemon did not exit', 5000)
        .catch(() => server.kill('SIGKILL'));
    }
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

for (const preference of [undefined, 'default']) {
  await exercise(false, preference);
  await exercise(true, preference);
}
