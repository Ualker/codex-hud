import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parse } from '@iarna/toml';
import { applyConfigInstall, applyConfigUninstall, smokeTestServer } from '../../scripts/windows-setup.mjs';
import { parseConsoleSizeLine, WinConsoleSizeMonitor } from '../../dist/statusline/win-console-size.js';

const root = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const serverScript = path.join(root, 'dist', 'statusline', 'server.js');

const sampleConfig = [
  '# 全局配置',
  'model = "gpt-6.3-astra"',
  '',
  '[tui]',
  'status_line = ["git-branch", "model-with-reasoning"]',
  'status_line_use_colors = true',
  '',
  '[features]',
  'memories = true',
  '',
  '[mcp_servers.context7]',
  'url = "https://mcp.context7.com/mcp"',
  '',
].join('\r\n');

const nodeExe = 'S:\\SoftwareWorkspace\\nodejs\\node.exe';
const winServer = 'S:\\proj\\Github_clonespace\\codex-hud\\dist\\statusline\\server.js';

// 1. Fresh install preserves comments, CRLF, unrelated keys and sets required fields.
const installed = await applyConfigInstall(sampleConfig, { nodeExe, serverScript: winServer });
assert.ok(installed.content.includes('\r\n'), 'preserves CRLF');
assert.ok(installed.content.includes('# 全局配置'), 'preserves user comments');
const parsed = parse(installed.content);
assert.equal(parsed.features.tui_extensions_statusline, true);
assert.deepEqual(parsed.tui.status_line_provider, { server: 'codex-hud', tool: 'statusline' });
assert.equal(parsed.mcp_servers['codex-hud'].command, nodeExe);
assert.deepEqual(parsed.mcp_servers['codex-hud'].args, [winServer]);
assert.ok(parsed.mcp_servers['codex-hud'].env_vars.includes('USERPROFILE'));
assert.ok(parsed.mcp_servers['codex-hud'].env_vars.includes('CODEX_HUD_LANG'));
assert.equal(parsed.mcp_servers.context7.url, 'https://mcp.context7.com/mcp');

// 2. Repeated sync is idempotent and refuses to clobber foreign providers without --replace.
const synced = await applyConfigInstall(installed.content, { nodeExe, serverScript: winServer });
assert.equal(synced.content, installed.content);

const foreignConfig = sampleConfig.replace(
  'status_line_use_colors = true',
  'status_line_use_colors = true\r\nstatus_line_provider = { server = "other", tool = "bar" }'
);
await assert.rejects(
  () => applyConfigInstall(foreignConfig, { nodeExe, serverScript: winServer }),
  /another tool/
);
const replaced = await applyConfigInstall(foreignConfig, { nodeExe, serverScript: winServer, replace: true });
assert.deepEqual(parse(replaced.content).tui.status_line_provider, { server: 'codex-hud', tool: 'statusline' });

// 3. Uninstall restores prior state cleanly while preserving unrelated edits.
const edited = installed.content.replace('model = "gpt-6.3-astra"', 'model = "gpt-6.4-next"');
const uninstalled = await applyConfigUninstall(edited, { serverScript: winServer, previous: installed.previous });
const after = parse(uninstalled);
assert.equal(after.model, 'gpt-6.4-next');
assert.equal(after.tui.status_line_provider, undefined);
assert.equal(after.features.tui_extensions_statusline, undefined);
assert.equal(after.mcp_servers['codex-hud'], undefined);
assert.equal(after.mcp_servers.context7.url, 'https://mcp.context7.com/mcp');

// 4. Uninstall after --replace restores the original foreign provider.
const restoredForeign = await applyConfigUninstall(replaced.content, { serverScript: winServer, previous: replaced.previous });
assert.deepEqual(parse(restoredForeign).tui.status_line_provider, { server: 'other', tool: 'bar' });

// 5. Live MCP stdio server smoke test works end-to-end.
const smoke = smokeTestServer(process.execPath, serverScript);
assert.ok(smoke.rows >= 2, `expected at least 2 rows, got ${smoke.rows}`);
assert.equal(smoke.serverInfo.name, 'codex-hud');

// 6. Windows console size parser & dynamic monitor track resizes and clean shutdown.
assert.deepEqual(parseConsoleSizeLine('93 27'), { width: 93, height: 27 });
assert.deepEqual(parseConsoleSizeLine(' 157   41 \r\n'), { width: 157, height: 41 });
assert.equal(parseConsoleSizeLine('0 0'), undefined);
assert.equal(parseConsoleSizeLine('999 30'), undefined);
assert.equal(parseConsoleSizeLine('garbage'), undefined);

{
  const sizes = ['93 27', '157 41', '62 18'];
  let idx = 0;
  let killed = false;
  const monitor = new WinConsoleSizeMonitor({
    parentPid: 4242,
    minIntervalMs: 0,
    prepare: async () => 'fake-probe.exe',
    spawnProbe: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.kill = () => { killed = true; child.emit('exit', 0); };
      queueMicrotask(() => child.stdout.write(sizes[idx++] + '\n'));
      child.stdin.on('data', () => {
        if (idx < sizes.length) child.stdout.write(sizes[idx++] + '\n');
      });
      return child;
    },
  });
  assert.deepEqual(await monitor.read(100), { width: 93, height: 27 });
  assert.deepEqual(await monitor.read(100), { width: 157, height: 41 });
  assert.deepEqual(await monitor.read(100), { width: 62, height: 18 });
  monitor.close();
  assert.equal(killed, true);
}

console.log('✓ Windows setup config, console monitor & MCP smoke tests passed');
