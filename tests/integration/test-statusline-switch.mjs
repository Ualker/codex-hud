import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { providerBuild, registration } from '../../dist/statusline/registration.js';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'hud-rpc-')));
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
  await assert.rejects(daemon.checkThread('approval'), /waiting for input/);
  await daemon.checkThread('active');
  const original = await daemon.preference();
  assert.equal(original, null);
  const prepare = (action, threads = ['active']) => daemon.prepare(threads, '/tmp/fixture/socket', true, process.execPath, action);
  await assert.rejects(prepare('reload'), /No managed/);
  await assert.rejects(prepare('preview'), /No managed/);
  assert.deepEqual(writes, []);
  await prepare('switch');
  await prepare('switch');
  assert.equal(reloads, 1);
  assert.deepEqual(writes, ['mcp_servers.codex-hud']);
  assert.deepEqual(verified, ['active', 'active']);
  const key = 'codex-hud';
  const tagged = structuredClone(config.mcp_servers[key]);
  assert.match(providerBuild, /^[a-f0-9]{64}$/);
  assert.deepEqual(tagged.args.slice(-2), ['--build', providerBuild]);
  await assert.rejects(daemon.prepare(['active'], '/another/socket', true, process.execPath, 'switch'), /left unchanged/);
  for (const foreign of [
    { ...tagged, args: [...tagged.args, '--custom'] }, { ...tagged, enabled: false },
    { ...tagged, args: [...tagged.args.slice(0, -1), 'invalid'] }, { ...tagged, command: '/different/node' },
  ]) {
    config.mcp_servers[key] = foreign;
    await assert.rejects(prepare('reload'), /left unchanged/);
    assert.deepEqual(config.mcp_servers[key], foreign);
  }
  config.mcp_servers[key] = registration(process.execPath, true, '/tmp/fixture/socket');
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
  await assert.rejects(prepare('reload'), /different build/);
  runningBuild = providerBuild;
  config.tui.status_line_provider = selection;
  config.tui.extra = 'concurrent change';
  version++;
  await daemon.restore(original, true);
  assert.deepEqual(config.tui, { extra: 'concurrent change' });
  config.tui.status_line_provider = 'default';
  const builtIn = await daemon.preference();
  config.tui.status_line_provider = selection;
  await daemon.restore(builtIn, true);
  assert.equal(config.tui.status_line_provider, 'default');
  config.tui.status_line_provider = { server: 'other', tool: 'statusline' };
  await assert.rejects(daemon.restore(builtIn, true), /changed independently/);
  assert.equal(config.tui.status_line_provider.server, 'other');
  assert.deepEqual(writes, ['mcp_servers.codex-hud', 'mcp_servers.codex-hud.args', 'tui.status_line_provider', 'tui.status_line_provider']);
} finally {
  daemon?.close();
  ws.close();
  server.close();
  if (previous === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previous;
  rmSync(home, { recursive: true });
}
console.log('test-statusline-switch: PASS (versioned registration, activation checks, approval guard, preference restoration)');
