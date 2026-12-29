import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import TOML from '@iarna/toml';
import { statuslineFixture } from '../fixtures/statusline.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const home = mkdtempSync(join(tmpdir(), 'hud-footer-'));
const script = join(root, 'dist/statusline/server.js');
const env = {
  HOME: home, CODEX_HOME: join(home, '.codex'), PATH: home + ':' + process.env.PATH,
  TERM: 'xterm-256color', NO_COLOR: '1', CODEX_HUD_ASCII: '1', CMUX_CODEX_HOOKS_DISABLED: '1',
};
const invoke = (file, args, options = {}) => {
  const result = spawnSync(file, args, { env, cwd: home, encoding: 'utf8', timeout: 15000, ...options });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
try {
  mkdirSync(env.CODEX_HOME);
  const config = join(env.CODEX_HOME, 'config.toml');
  const original = '[tui]\nstatus_line_provider="default"\n';
  writeFileSync(config, original);
  writeFileSync(join(home, 'codex'), '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))\n', { mode: 0o755 });
  const binding = String.raw`bind-key -T prefix S run-shell -C "display-popup -E -w 94% -h 90% -T \" Codex 完整状态 \" \"/home/test/.local/bin/codex-statusline --watch --pane #{pane_id}\""`;
  writeFileSync(join(home, 'tmux'), "#!/bin/sh\nprintf '%s\\n' '" + binding + "'\n", { mode: 0o755 });
  const run = (args, flags = {}) => JSON.parse(invoke(join(root, 'bin/codex-hud'), ['--native', ...args], { env: { ...env, ...flags } }));
  for (const args of [['--version'], ['exec', 'hello'], ['--config', 'model="test"', 'mcp', 'list']]) {
    assert.deepEqual(run(args), args, 'commands must remain passthroughs');
  }
  for (const tmux of [false, true]) {
    const args = ['-C', '/a directory/中文', 'resume', 'abc', 'echo "exec"'];
    const actual = run(args, tmux ? { TMUX: 'test' } : {});
    assert.deepEqual(actual.splice(-args.length), args);
    assert.equal(actual.shift(), '--no-daemon');
    assert.ok(actual.includes('tui.alternate_screen="always"'));
    const overrides = {};
    while (actual.length) {
      assert.equal(actual.shift(), '-c');
      Object.assign(overrides, TOML.parse(actual.shift()));
    }
    const server = overrides.mcp_servers['codex-hud'];
    assert.ok(server.command.startsWith('/'));
    assert.deepEqual(server.args, tmux ? [script, '--popup'] : [script]);
    assert.ok(server.env_vars.includes('CODEX_HOME') && !server.env_vars.includes('OPENAI_API_KEY'));
    assert.deepEqual(overrides.tui.status_line_provider, { server: 'codex-hud', tool: 'statusline' });
  }
  assert.equal(run(['--no-daemon', 'resume']).filter(x => x === '--no-daemon').length, 1);
  assert.equal(run(['--', '--no-daemon']).filter(x => x === '--no-daemon').length, 2, 'literal prompt survives');
  assert.equal(readFileSync(config, 'utf8'), original);

  const uri = 'ui://codex-hud/footer';
  const { state } = statuslineFixture(Date.now());
  state.thread.workspace.cwd = home;
  const next = structuredClone(state);
  next.thread.agent.state = 'ready';
  next.thread.id = '01234567-89ab-7cde-abcd-ef0000000002';
  next.thread.model.display_name = 'different';
  next.thread.model.reasoning_level = '';
  next.thread.usage = { context: {} };
  delete next.account;
  const msg = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const read = (id, state) => msg(id, 'resources/read', { uri, _meta: { 'com.openai/codex-statusline-state': state } });
  const ready = msg(82, 'resources/read', { uri: 'ui://codex-hud/ready' }) + '\n';
  const expectedBuild = JSON.parse(readFileSync(join(root, 'dist/.codex-hud-build.json'))).id;
  const exact = JSON.parse(invoke(process.execPath, [script, '--tmux', '/fake/socket', '--build', '0'.repeat(64)], { input: ready }));
  assert.equal(exact.result.contents[0].text, expectedBuild, 'report the loaded build even with a stale registration');
  assert.equal(JSON.parse(invoke(process.execPath, [script], { input: ready })).error.code, -32602);
  const input = [
    msg(1, 'initialize', { protocolVersion: '2025-06-18' }), msg(undefined, 'notifications/initialized'),
    msg(2, 'tools/list'), msg(3, 'resources/list'), msg(4, 'resources/templates/list'),
    '{', '[]', msg(5, 'unknown'), msg(6, 'resources/read', { uri: 'file:///bad' }),
    read(7, { thread: {} }), read(8, state), read(9, next), msg(10, 'ping'),
  ].join('\n') + '\n';
  const responses = invoke(process.execPath, [script], { input }).split('\n').map(s => JSON.parse(s));
  assert.deepEqual(responses.map(r => r.id), [1, 2, 3, 4, null, null, 5, 6, 7, 8, 9, 10]);
  assert.ok(responses.every(r => r.jsonrpc === '2.0'));
  assert.equal(responses[0].result.protocolVersion, '2025-06-18');
  const hudVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  assert.equal(responses[0].result.serverInfo.version, hudVersion);
  assert.deepEqual(responses[1].result.tools[0]._meta['openai/ui'].entrypoints, [{ type: 'statusline', resourceUri: uri }]);
  assert.equal(responses[2].result.resources[0].uri, uri);
  assert.deepEqual(responses[3].result.resourceTemplates, []);
  assert.deepEqual(responses.slice(4, 9).map(r => r.error.code), [-32700, -32600, -32601, -32602, -32602]);
  const [active, idle] = responses.slice(9, 11).map(r => {
    const [content] = r.result.contents;
    assert.equal(content.mimeType, 'application/json');
    assert.equal(content.uri, uri);
    assert.doesNotMatch(content.text, /background|\\u001b|⌃B/);
    return JSON.parse(content.text);
  });
  assert.equal(active.children.length, 3);
  assert.match(JSON.stringify(active), /Working/);
  assert.equal(idle.children.length, 2);
  assert.match(JSON.stringify(idle), /Ready/);
  assert.doesNotMatch(JSON.stringify(idle), /GPT-6|Cache|5h|7d|tok\/s|Working/);
  assert.deepEqual(responses.at(-1).result, {});

  // A daemon can pool this process. Discovery is stateless, and neither
  // resource reads nor a previous client's protocol version may be reused.
  const version = '2026-07-28';
  const protocol = 'io.modelcontextprotocol/protocolVersion';
  const meta = { [protocol]: version };
  const modern = [
    msg(1, 'server/discover'), msg(2, 'tools/list', { _meta: meta }),
    msg(3, 'resources/templates/list', { _meta: meta }),
    msg(4, 'resources/read', { uri, _meta: { ...meta, 'com.openai/codex-statusline-state': state } }),
    msg(5, 'resources/read', { uri, _meta: meta }),
    msg(6, 'ping', { _meta: { [protocol]: 'unsupported' } }),
    msg(7, 'tools/list', { _meta: { [protocol]: false } }),
    msg(8, 'tools/list'), read(9, next),
  ].join('\n') + '\n';
  const replies = invoke(process.execPath, [script], { input: modern }).split('\n').map(line => JSON.parse(line));
  assert.deepEqual(replies.map(r => r.id), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (const { result } of replies.slice(0, 4)) {
    assert.equal(result.resultType, 'complete');
    assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name, 'codex-hud');
    assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].version, hudVersion);
    assert.equal(result.cacheScope, 'private');
  }
  const discovery = replies[0].result;
  assert.deepEqual(discovery.supportedVersions, [version]);
  assert.deepEqual(discovery.capabilities, responses[0].result.capabilities);
  assert.deepEqual(replies[1].result.tools, responses[1].result.tools);
  assert.deepEqual(replies[2].result.resourceTemplates, []);
  assert.equal(replies[3].result.ttlMs, 0);
  assert.match(replies[3].result.contents[0].text, /GPT-6/);
  assert.deepEqual(replies.slice(4, 7).map(r => r.error.code), [-32602, -32022, -32602]);
  assert.deepEqual(replies[5].error.data, { supported: [version], requested: 'unsupported' });
  assert.deepEqual(replies[7].result, responses[1].result);
  assert.deepEqual(replies[8].result, responses[10].result);

  // Exercise the actual MCP child, including environment resolution and
  // serialization. A font fallback must not also drop the colored blocks.
  const icons = structuredClone(state);
  delete icons.account; // No ticking reset clocks in the frame comparison.
  icons.thread.workspace.cwd = join(home, 'repo');
  mkdirSync(icons.thread.workspace.cwd);
  const frame = (mode, ascii = '0') => {
    const output = invoke(process.execPath, [script], {
      detached: true, // Use the deterministic fallback width, even in a narrow terminal.
      input: read(11, icons) + '\n',
      env: { ...env, NO_COLOR: '', CODEX_HUD_ICONS: mode, CODEX_HUD_ASCII: ascii },
    });
    const ui = JSON.parse(JSON.parse(output).result.contents[0].text);
    assert.ok(ui.children[0].children.some(item => item.props.background));
    const flatten = node => typeof node === 'string' ? node : node.children.map(flatten).join('');
    return flatten(ui);
  };
  const standard = frame(undefined);
  assert.doesNotMatch(standard, /\p{Private_Use}/u);
  assert.match(standard, /repo.*Working.*CTX .*▮/);
  assert.match(frame('nerd'), /\uf07b repo.*\ue0b0/);
  const ascii = frame('ascii');
  assert.match(ascii, /repo.*Working.*CTX #/);
  assert.doesNotMatch(ascii, /[^\x20-\x7e]/);
  assert.equal(frame('nerd', '1'), ascii, 'explicit ASCII takes precedence over a patched font');
  console.log('test-statusline: PASS (launcher, provider discovery, protocol errors, thread switch)');
} finally {
  rmSync(home, { recursive: true, force: true });
}
