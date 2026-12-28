import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { WebSocketServer } from 'ws';

import { providerBuild, registration } from '../../dist/statusline/registration.js';

// macOS runner TMPDIR plus Codex's fixed suffix exceeds the Unix socket limit.
const home = realpathSync(mkdtempSync('/tmp/hud-rpc-'));
const socket = join(home, 'app-server-control', 'app-server-control.sock');
const server = createServer();
const ws = new WebSocketServer({ server });
const config = { tui: {}, mcp_servers: {} };
const selection = { server: 'codex-hud', tool: 'statusline' };
let version = 0, reloads = 0;
let runningBuild = providerBuild;
const verified = [];
const writes = [];
ws.on('connection', client => client.on('message', data => {
  const { id, method, params } = JSON.parse(data);
  if (id === undefined) return;
  const send = (result, error) => client.send(JSON.stringify({ id, result, error }));
  switch (method) {
    case 'initialize': return send({});
    case 'thread/read':
      assert.equal(params.includeTurns, false);
      return send({ thread: { id: params.threadId, status: { type: 'active',
        activeFlags: params.threadId === 'approval' ? ['waitingOnApproval'] : [] } } });
    case 'config/read':
      return send({ layers: [{ name: { type: 'user', file: join(home, 'config.toml') }, version: String(version), config }] });
    case 'config/value/write': {
      assert.equal(params.expectedVersion, String(version));
      assert.equal(params.mergeStrategy, 'replace');
      const [section, key, nested] = params.keyPath.split('.');
      writes.push(params.keyPath);
      if (nested) config[section][key][nested] = params.value;
      else if (params.value === null) delete config[section][key];
      else config[section][key] = params.value;
      version++;
      return send({ status: 'ok' });
    }
    case 'config/mcpServer/reload': reloads++; return send({});
    case 'mcpServer/resource/read':
      assert.equal(params.uri, 'ui://codex-hud/ready');
      assert.ok(['active', 'second'].includes(params.threadId));
      verified.push(params.threadId);
      return send({ contents: [{ text: runningBuild }] });
    default: assert.fail('Unexpected RPC ' + method);
  }
}));

const previous = process.env.CODEX_HOME;
process.env.CODEX_HOME = home;
let daemon;
try {
  mkdirSync(join(home, 'app-server-control'));
  server.listen(socket);
  await once(server, 'listening');
  const { Daemon } = await import('../../dist/statusline/daemon.js');
  daemon = new Daemon();
  await daemon.open();
  const prepare = (action, threads = ['active']) => daemon.prepare(threads, '/tmp/fixture/socket', true, process.execPath, action);
  await assert.rejects(prepare('reload'), /No managed/);
  await assert.rejects(prepare('preview'), /No managed/);
  assert.deepEqual(writes, []);
  await assert.rejects(prepare('reload', []), /No verified/);
  await assert.rejects(prepare('preview', []), /No verified/);
  config.tui = { status_line_provider: { server: 'other', tool: 'one' }, unrelated: 'keep' };
  const existingPreferences = structuredClone(config.tui);
  assert.equal((await prepare('launch', [])).changed, true);
  assert.equal((await prepare('launch', [])).changed, false);
  assert.deepEqual(verified, [], 'a fresh launch cannot assume an existing thread');
  assert.deepEqual(config.tui, existingPreferences);
  await prepare('reload');
  await prepare('reload');
  assert.equal(reloads, 1);
  assert.deepEqual(writes, ['mcp_servers.codex-hud']);
  assert.deepEqual(verified, ['active', 'active']);
  const key = 'codex-hud';
  const tagged = structuredClone(config.mcp_servers[key]);
  assert.match(providerBuild, /^[a-f0-9]{64}$/);
  assert.deepEqual(tagged.args.slice(-2), ['--build', providerBuild]);
  const alias = join(home, 'node');
  symlinkSync(process.execPath, alias);
  assert.equal((await daemon.prepare(['active'], '/tmp/fixture/socket', true, alias, 'preview')).changed, false);
  await assert.rejects(daemon.prepare(['active'], '/tmp/fixture/socket', true, '/bin/sh', 'preview'), /left unchanged/);
  await assert.rejects(daemon.prepare(['active'], '/another/socket', true, process.execPath, 'launch'), /left unchanged/);
  for (const foreign of [
    { ...tagged, args: [...tagged.args, '--custom'] }, { ...tagged, enabled: false },
    { ...tagged, args: [...tagged.args.slice(0, -1), 'invalid'] }, { ...tagged, command: '/different/node' },
    { ...tagged, command: '/bin/sh' }, { ...tagged, command: 'node' },
    { ...tagged, command: alias, env_vars: [] }, { ...tagged, command: alias, args: [...tagged.args, '--custom'] },
  ]) {
    config.mcp_servers[key] = foreign;
    await assert.rejects(prepare('reload'), /left unchanged/);
    assert.deepEqual(config.mcp_servers[key], foreign);
  }
  config.mcp_servers[key] = registration(process.execPath, false, '/tmp/fixture/socket');
  const targets = ['active', 'second'];
  assert.equal((await prepare('preview', targets)).changed, true);
  assert.equal(reloads, 1);
  assert.equal(writes.length, 1);
  assert.equal(verified.length, 2);
  await prepare('reload', targets);
  assert.deepEqual(config.mcp_servers[key], tagged);
  assert.deepEqual(verified.slice(-2), targets);
  assert.equal(reloads, 2);
  assert.equal((await prepare('reload', targets)).changed, false);
  assert.equal(reloads, 2, 'up-to-date providers stay running');
  runningBuild = '0'.repeat(64);
  const beforeStale = writes.length;
  await assert.rejects(prepare('reload'), /different build/);
  assert.deepEqual(writes.slice(beforeStale), ['mcp_servers.codex-hud.args', 'mcp_servers.codex-hud.args']);
  assert.deepEqual(config.mcp_servers[key], tagged, 'restore the managed tag even if refresh failed');
  runningBuild = providerBuild;
  assert.deepEqual(config.tui, existingPreferences, 'reload never changes the default provider');
  for (const status_line_provider of [selection, 'default', { server: 'other', tool: 'statusline' }]) {
    const current = { status_line_provider, extra: 'concurrent change' };
    config.tui = structuredClone(current);
    version++;
    await prepare('launch', []);
    await prepare('reload', targets);
    assert.deepEqual(config.tui, current);
  }
  assert.deepEqual(writes, ['mcp_servers.codex-hud', ...Array(3).fill('mcp_servers.codex-hud.args')]);
  config.mcp_servers[key] = registration(alias, false, '/tmp/fixture/socket');
  const beforeAlias = writes.length;
  assert.equal((await prepare('reload')).changed, true);
  assert.deepEqual(writes.slice(beforeAlias), ['mcp_servers.codex-hud.args']);
  assert.deepEqual(config.mcp_servers[key], { ...tagged, command: alias });
  assert.equal((await prepare('reload')).changed, false);
  assert.equal(writes.length, beforeAlias + 1);
  await daemon.checkThread('active');
  await assert.rejects(daemon.checkThread('approval'), /waiting for input/);
  for (const previous of [null, 'default', selection]) {
    config.tui = previous === null ? {} : { status_line_provider: previous };
    await daemon.checkPreference();
    const prevCount = writes.length;
    await daemon.withProvider(true, async () => {
      assert.deepEqual(config.tui.status_line_provider, selection);
      config.tui.other = 'preserved';
      version++;
    });
    assert.deepEqual(config.tui.status_line_provider ?? null, previous);
    assert.equal(config.tui.other, 'preserved');
    assert.equal(writes.length, prevCount + (previous === selection ? 0 : 2));
    await assert.rejects(daemon.withProvider(false, async () => {
      assert.equal(config.tui.status_line_provider ?? 'default', 'default');
      throw new Error('menu changed');
    }), /menu changed/);
    assert.deepEqual(config.tui.status_line_provider ?? null, previous);
    await assert.rejects(daemon.withProvider(true, async () => { throw new Error('menu gone'); }), /menu gone/);
    assert.deepEqual(config.tui.status_line_provider ?? null, previous);
  }
  config.tui = {};
  await assert.rejects(daemon.withProvider(true, async () => {
    config.tui = { status_line_provider: { server: 'custom', tool: 'own' } };
    version++;
  }), /independently/);
  await assert.rejects(daemon.checkPreference(), /Another status/);
  await assert.rejects(daemon.withProvider(true, async () => assert.fail()), /Another status/);
  assert.equal(config.tui.status_line_provider.server, 'custom');
} finally {
  daemon?.close();
  ws.close();
  server.close();
  if (previous === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previous;
  rmSync(home, { recursive: true });
}
console.log('test-statusline-registration: PASS (versioned registration, launch, activation checks, foreign preferences)');
