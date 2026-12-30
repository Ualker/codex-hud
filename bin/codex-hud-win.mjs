#!/usr/bin/env node
/**
 * Windows native launcher for Codex HUD.
 * Runs Codex with the native MCP statusline footer (no tmux required).
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePaths } from '../scripts/windows-setup.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

const OPTIONS_WITH_VALUE = new Set([
  '-c', '--config', '-p', '--profile', '-m', '--model', '-s', '--sandbox',
  '-a', '--ask-for-approval', '-C', '--cd', '-i', '--image',
  '--enable', '--disable', '--local-provider', '--add-dir',
  '--remote', '--remote-auth-token-env', '--env',
]);

const PASSTHROUGH_COMMANDS = new Set([
  'exec', 'e', 'review', 'login', 'logout', 'mcp', 'plugin', 'mcp-server',
  'app-server', 'exec-server', 'remote-control', 'app', 'completion', 'update',
  'doctor', 'sandbox', 'debug', 'apply', 'a', 'archive', 'delete', 'unarchive',
  'cloud', 'features', 'help', 'agents', 'queue', 'migrate-rollouts', 'migrate-nfs-db',
]);

function isPassthrough(args) {
  let positional = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (OPTIONS_WITH_VALUE.has(arg)) {
      i++;
      continue;
    }
    if (arg === '--') return false;
    if (arg === '--help' || arg === '-h' || arg === '--version' || arg === '-V') return true;
    if (arg.startsWith('--') && arg.includes('=')) continue;
    if (arg.startsWith('-')) continue;
    if (positional === 0 && PASSTHROUGH_COMMANDS.has(arg)) return true;
    positional++;
  }
  return false;
}

function findCodexExecutable() {
  if (process.env.CODEX_CLI_PATH && fs.existsSync(process.env.CODEX_CLI_PATH)) {
    return process.env.CODEX_CLI_PATH;
  }
  const npmDir = process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : null;
  if (npmDir) {
    for (const candidate of ['codex.cmd', 'codex.exe']) {
      const full = path.join(npmDir, candidate);
      if (fs.existsSync(full)) return full;
    }
  }
  try {
    const out = execFileSync('where.exe', ['codex'], { encoding: 'utf8', windowsHide: true });
    for (const line of out.split(/\r?\n/)) {
      const candidate = line.trim();
      if (!candidate) continue;
      const lower = path.basename(candidate).toLowerCase();
      if (lower === 'codex.exe' || lower === 'codex.cmd') return candidate;
    }
  } catch { /* fall through */ }
  throw new Error('codex CLI not found in PATH. Install @openai/codex first.');
}

function runNodeScript(script, args) {
  const res = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit' });
  if (res.error) throw res.error;
  process.exit(res.status ?? 1);
}

function showHelp() {
  console.log(`codex-hud (Windows native footer)
Usage: codex-hud [HUD command | Codex arguments]

  --hud-version [--json]           Show HUD version, Git revision and build
  --doctor [--json]                Verify config.toml, build, SQLite, Git and MCP smoke test
  --install [--replace] [--dry-run] Register codex-hud in config.toml and install .cmd shims
  --sync [--dry-run]               Rebuild and refresh Windows installation
  --uninstall [--dry-run]          Restore config.toml and remove shims
  --native [Codex arguments]       Force inline MCP statusline override for this invocation only
  --help                           Show this help

All other arguments (e.g. \`codex-hud\`, \`codex-hud resume\`, \`codex-hud exec ...\`)
are passed through to Codex CLI with current terminal dimensions exported.
Set CODEX_HUD_LANG=zh, CODEX_HUD_THEME, CODEX_HUD_ICONS, CODEX_HUD_COLORS, etc. in your shell.`);
}

async function main() {
  const args = process.argv.slice(2);
  const first = args[0];

  if (first === '-h' || first === '--help') {
    showHelp();
    return;
  }
  if (first === '--hud-version') {
    runNodeScript(path.join(ROOT, 'scripts', 'version.mjs'), ['show', ...args.slice(1)]);
    return;
  }
  if (first === '--doctor' || first === '--self-check') {
    runNodeScript(path.join(ROOT, 'scripts', 'windows-setup.mjs'), ['doctor', ...args.slice(1)]);
    return;
  }
  if (first === '--install' || first === '--sync' || first === '--uninstall') {
    runNodeScript(path.join(ROOT, 'scripts', 'windows-setup.mjs'), [first.slice(2), ...args.slice(1)]);
    return;
  }

  let forceNative = false;
  let codexArgs = args;
  if (first === '--native') {
    forceNative = true;
    codexArgs = args.slice(1);
  }

  const codex = findCodexExecutable();
  const env = { ...process.env };
  if (!env.COLUMNS && process.stdout.columns) env.COLUMNS = String(process.stdout.columns);
  if (!env.LINES && process.stdout.rows) env.LINES = String(process.stdout.rows);
  if (!env.CODEX_HUD_ICONS && env.CODEX_HUD_DEFAULT_ICONS) {
    env.CODEX_HUD_ICONS = env.CODEX_HUD_DEFAULT_ICONS;
  }

  let launchArgs = codexArgs;
  if (!isPassthrough(codexArgs) && forceNative) {
    const paths = resolvePaths(env);
    if (!fs.existsSync(paths.serverScript)) {
      execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')], { cwd: ROOT, stdio: 'inherit' });
    }
    const override = execFileSync(process.execPath, [path.join(ROOT, 'dist', 'statusline', 'registration.js')], {
      encoding: 'utf8',
      env,
      windowsHide: true,
    });
    launchArgs = [
      '-c', override,
      '-c', 'tui.alternate_screen="always"',
      '-c', 'tui.status_line_provider={server="codex-hud",tool="statusline"}',
      ...codexArgs,
    ];
  }

  const useShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(codex);
  const result = useShell
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', codex, ...launchArgs], { stdio: 'inherit', env })
    : spawnSync(codex, launchArgs, { stdio: 'inherit', env });
  if (result.error) throw result.error;
  process.exit(result.status ?? 0);
}

main().catch(error => {
  console.error('codex-hud:', error.message);
  process.exit(1);
});
