#!/usr/bin/env node
/**
 * Windows native-footer installer, verifier and uninstaller for Codex HUD.
 * Keeps existing config.toml comments/formatting intact and validates TOML
 * with @iarna/toml before every atomic write.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installedBuild, matchesBuild, sourceVersion, verifyRuntimeImports } from './build-identity.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const MIN_NODE = [20, 19, 0];
const PROVIDER_VALUE = '{ server = "codex-hud", tool = "statusline" }';
const SHIM_NAMES = ['codex-hud.cmd', 'codex-hud-sync.cmd', 'codex-hud-uninstall.cmd'];

async function resolveEnvVars(nodeExe) {
  const { registration } = await import(pathToFileURL(path.join(ROOT, 'dist', 'statusline', 'registration.js')).href);
  return registration(nodeExe, false, undefined, 'win32').env_vars;
}

function nodeSupported(version = process.versions.node) {
  const parts = version.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((parts[i] || 0) !== MIN_NODE[i]) return (parts[i] || 0) > MIN_NODE[i];
  }
  return true;
}

export function resolvePaths(env = process.env) {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const codexHome = env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home, '.codex');
  const binDir = path.join(home, '.local', 'bin');
  const stateDir = env.LOCALAPPDATA
    ? path.join(env.LOCALAPPDATA, 'codex-hud')
    : path.join(home, '.local', 'state', 'codex-hud');
  return {
    home,
    codexHome,
    configPath: path.join(codexHome, 'config.toml'),
    binDir,
    stateDir,
    receiptPath: path.join(stateDir, 'windows-install.json'),
    serverScript: path.join(ROOT, 'dist', 'statusline', 'server.js'),
    launcherScript: path.join(ROOT, 'bin', 'codex-hud-win.mjs'),
    setupScript: path.join(ROOT, 'scripts', 'windows-setup.mjs'),
  };
}

function tomlString(value) {
  return JSON.stringify(value);
}

function tomlStringArray(items) {
  return '[' + items.map(tomlString).join(', ') + ']';
}

function splitSections(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.length ? text.replace(/\r\n/g, '\n').split('\n') : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const sections = [];
  let current = { header: null, name: null, lines: [] };
  for (const line of lines) {
    const match = /^\s*\[([^[\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (match) {
      sections.push(current);
      current = { header: line, name: match[1].trim(), lines: [] };
    } else {
      current.lines.push(line);
    }
  }
  sections.push(current);
  return { eol, sections };
}

function joinSections({ eol, sections }) {
  const out = [];
  for (const section of sections) {
    if (section.header !== null) out.push(section.header);
    out.push(...section.lines);
  }
  return out.length ? out.join(eol) + eol : '';
}

function trimTrailingBlankLines(lines) {
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
}

function findKeyIndex(lines, key) {
  const pattern = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`);
  return lines.findIndex(line => !/^\s*#/.test(line) && pattern.test(line));
}

function setSectionKey(sections, sectionName, key, assignmentLine) {
  let section = sections.find(s => s.name === sectionName);
  if (!section) {
    const last = sections[sections.length - 1];
    if (last && (last.header !== null || last.lines.length > 0)) {
      if (last.lines.length === 0 || last.lines[last.lines.length - 1].trim() !== '') {
        last.lines.push('');
      }
    }
    section = { header: `[${sectionName}]`, name: sectionName, lines: [assignmentLine] };
    sections.push(section);
    return { existed: false, previousLine: null };
  }
  const idx = findKeyIndex(section.lines, key);
  if (idx >= 0) {
    const previousLine = section.lines[idx];
    section.lines[idx] = assignmentLine;
    return { existed: true, previousLine };
  }
  // Insert right after the last non-blank entry of this section so trailing blank lines stay intact.
  let insertAt = section.lines.length;
  while (insertAt > 0 && section.lines[insertAt - 1].trim() === '') insertAt--;
  section.lines.splice(insertAt, 0, assignmentLine);
  return { existed: false, previousLine: null };
}

function removeSectionKey(sections, sectionName, key) {
  const section = sections.find(s => s.name === sectionName);
  if (!section) return false;
  const idx = findKeyIndex(section.lines, key);
  if (idx < 0) return false;
  section.lines.splice(idx, 1);
  return true;
}

function renderMcpSectionLines(nodeExe, serverScript, envVars, extraEnv) {
  const lines = [
    `command = ${tomlString(nodeExe)}`,
    `args = ${tomlStringArray([serverScript])}`,
    `env_vars = ${tomlStringArray(envVars)}`,
  ];
  if (extraEnv && Object.keys(extraEnv).length > 0) {
    const pairs = Object.entries(extraEnv).map(([k, v]) => `${k} = ${tomlString(v)}`);
    lines.push(`env = { ${pairs.join(', ')} }`);
  }
  return lines;
}

function isManagedMcpServer(server, serverScript) {
  if (!server || typeof server !== 'object') return false;
  const args = Array.isArray(server.args) ? server.args : [];
  if (!args.length || typeof args[0] !== 'string') return false;
  const norm = value => path.resolve(value).toLowerCase();
  return norm(args[0]) === norm(serverScript) || args[0].replace(/\\/g, '/').endsWith('/dist/statusline/server.js');
}

function isManagedProvider(provider) {
  return Boolean(
    provider && typeof provider === 'object' &&
    provider.server === 'codex-hud' && provider.tool === 'statusline'
  );
}

/**
 * Pure, comment-preserving TOML update for Windows Codex config.
 * Validates the resulting TOML with @iarna/toml before returning.
 */
export async function applyConfigInstall(raw, { nodeExe, serverScript, replace = false, extraEnv = null }) {
  const { parse } = await import('@iarna/toml');
  const parsed = raw.trim() ? parse(raw) : {};
  const existingServer = parsed.mcp_servers?.['codex-hud'];
  if (existingServer !== undefined && !isManagedMcpServer(existingServer, serverScript) && !replace) {
    throw new Error('Existing [mcp_servers.codex-hud] belongs to another setup; pass --replace to overwrite it.');
  }
  const existingProvider = parsed.tui?.status_line_provider;
  if (existingProvider !== undefined && !isManagedProvider(existingProvider) && !replace) {
    throw new Error('Existing tui.status_line_provider is configured for another tool; pass --replace to overwrite it.');
  }

  const doc = splitSections(raw);
  const previous = {};

  // 1. Ensure [features].tui_extensions_statusline = true
  const featBefore = setSectionKey(doc.sections, 'features', 'tui_extensions_statusline', 'tui_extensions_statusline = true');
  previous.hadFeature = featBefore.existed;
  previous.previousFeatureLine = featBefore.previousLine;

  // 2. Set [tui].status_line_provider
  const provBefore = setSectionKey(doc.sections, 'tui', 'status_line_provider', `status_line_provider = ${PROVIDER_VALUE}`);
  previous.hadProvider = provBefore.existed;
  previous.previousProviderLine = provBefore.previousLine;

  // 3. Upsert [mcp_servers.codex-hud] (and replace any existing [mcp_servers.codex-hud.env] when replacing)
  const mcpIdx = doc.sections.findIndex(s => s.name === 'mcp_servers.codex-hud');
  const envVars = await resolveEnvVars(nodeExe);
  const newLines = renderMcpSectionLines(nodeExe, serverScript, envVars, extraEnv);
  if (mcpIdx >= 0) {
    previous.hadMcpSection = true;
    previous.previousMcpLines = [...doc.sections[mcpIdx].lines];
    const hadTrailingBlank = doc.sections[mcpIdx].lines.length > 0 &&
      doc.sections[mcpIdx].lines[doc.sections[mcpIdx].lines.length - 1].trim() === '';
    doc.sections[mcpIdx].lines = hadTrailingBlank ? [...newLines, ''] : newLines;
  } else {
    previous.hadMcpSection = false;
    previous.previousMcpLines = null;
    const last = doc.sections[doc.sections.length - 1];
    if (last && (last.header !== null || last.lines.length > 0)) {
      if (last.lines.length === 0 || last.lines[last.lines.length - 1].trim() !== '') {
        last.lines.push('');
      }
    }
    doc.sections.push({ header: '[mcp_servers.codex-hud]', name: 'mcp_servers.codex-hud', lines: newLines });
  }

  const next = joinSections(doc);
  // Verify the written TOML parses cleanly and matches our intended keys.
  const verify = parse(next);
  if (verify.features?.tui_extensions_statusline !== true) {
    throw new Error('Failed to verify [features].tui_extensions_statusline in config.toml');
  }
  if (!isManagedProvider(verify.tui?.status_line_provider)) {
    throw new Error('Failed to verify [tui].status_line_provider in config.toml');
  }
  if (!isManagedMcpServer(verify.mcp_servers?.['codex-hud'], serverScript)) {
    throw new Error('Failed to verify [mcp_servers.codex-hud] in config.toml');
  }
  return { content: next, previous };
}

export async function applyConfigUninstall(raw, { serverScript, previous = null }) {
  const { parse } = await import('@iarna/toml');
  const parsed = raw.trim() ? parse(raw) : {};
  const doc = splitSections(raw);

  // Restore or remove tui.status_line_provider only if still ours.
  if (isManagedProvider(parsed.tui?.status_line_provider)) {
    if (previous?.hadProvider && previous.previousProviderLine && !previous.previousProviderLine.includes('codex-hud')) {
      setSectionKey(doc.sections, 'tui', 'status_line_provider', previous.previousProviderLine);
    } else {
      removeSectionKey(doc.sections, 'tui', 'status_line_provider');
    }
  }

  // Restore tui_extensions_statusline only when we added or changed it.
  if (previous && !previous.hadFeature) {
    removeSectionKey(doc.sections, 'features', 'tui_extensions_statusline');
  } else if (previous?.hadFeature && previous.previousFeatureLine) {
    setSectionKey(doc.sections, 'features', 'tui_extensions_statusline', previous.previousFeatureLine);
  }

  // Remove [mcp_servers.codex-hud] only if it still points to codex-hud.
  if (isManagedMcpServer(parsed.mcp_servers?.['codex-hud'], serverScript)) {
    const idx = doc.sections.findIndex(s => s.name === 'mcp_servers.codex-hud');
    if (idx >= 0) {
      doc.sections.splice(idx, 1);
      const prev = doc.sections[idx - 1];
      if (prev) trimTrailingBlankLines(prev.lines);
    }
  }

  const next = joinSections(doc);
  if (next.trim()) parse(next);
  return next;
}

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function shimContent(nodeExe, targetScript, fixedArgs = []) {
  const args = fixedArgs.length ? ' ' + fixedArgs.join(' ') : '';
  return `@echo off\r\n"${nodeExe}" "${targetScript}"${args} %*\r\n`;
}

export function smokeTestServer(nodeExe, serverScript) {
  const cwd = process.cwd();
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2026-07-28' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: {
        uri: 'ui://codex-hud/footer',
        _meta: {
          'com.openai/codex-statusline-state': {
            account: {
              rate_limits: [
                {
                  limit_id: 'codex',
                  limit_name: 'Codex',
                  primary_limit: { used_percent: 24, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 7200 },
                  secondary_limit: { used_percent: 15, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 259200 },
                },
              ],
            },
            app: { cli_version: '0.180.0', display_mode: 'standard' },
            config: { statusline_items: [] },
            thread: {
              id: '01900000-0000-7000-8000-000000000001',
              name: null,
              workspace: { cwd },
              agent: { state: 'ready' },
              model: { display_name: 'gpt-6.3-astra', provider: 'openai', reasoning_level: 'high' },
              usage: {
                context: { used_percentage: 42, used_tokens: 84000, context_window_size: 200000 },
                total: { total_input_tokens: 100000, cache_read_input_tokens: 80000, cache_write_input_tokens: 0, other_input_tokens: 20000, output_tokens: 1200 },
              },
            },
          },
        },
      },
    },
  ];
  const input = requests.map(r => JSON.stringify(r)).join('\n') + '\n';
  const result = spawnSync(nodeExe, [serverScript], {
    input,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
    env: { ...process.env, COLUMNS: '120', LINES: '30' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`MCP server smoke check exited with ${result.status}: ${(result.stderr || '').trim()}`);
  }
  const replies = result.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const initReply = replies.find(r => r.id === 1);
  const toolsReply = replies.find(r => r.id === 2);
  const readReply = replies.find(r => r.id === 3);
  if (!initReply?.result?.serverInfo || toolsReply?.result?.tools?.[0]?.name !== 'statusline') {
    throw new Error('MCP server smoke check returned unexpected capabilities.');
  }
  const uiText = readReply?.result?.contents?.[0]?.text;
  if (!uiText) throw new Error('MCP server smoke check returned no statusline UI tree.');
  const tree = JSON.parse(uiText);
  if (tree?.type !== 'col' || !Array.isArray(tree.children) || tree.children.length < 2) {
    throw new Error('MCP server smoke check returned invalid UI tree.');
  }
  return { serverInfo: initReply.result.serverInfo, rows: tree.children.length, stderr: (result.stderr || '').trim() };
}

function ensureDependenciesAndBuild() {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  if (!fs.existsSync(path.join(ROOT, 'node_modules', '@iarna', 'toml')) ||
      !fs.existsSync(path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'))) {
    console.log('[codex-hud] Installing locked dependencies (npm ci)...');
    execFileSync(npm, ['ci'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  }
  if (!matchesBuild(ROOT)) {
    console.log('[codex-hud] Building TypeScript runtime...');
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.mjs')], { cwd: ROOT, stdio: 'inherit' });
  }
}

async function runInstall({ dryRun = false, replace = false, sync = false, extraEnv = null }) {
  if (!nodeSupported()) {
    throw new Error(`Node.js >= ${MIN_NODE.join('.')} is required (found ${process.versions.node}).`);
  }
  const paths = resolvePaths();
  if (!dryRun) {
    ensureDependenciesAndBuild();
  } else if (!fs.existsSync(paths.serverScript)) {
    throw new Error('Build missing for --dry-run; run `npm run build` first.');
  }
  await verifyRuntimeImports(ROOT);
  const smoke = smokeTestServer(process.execPath, paths.serverScript);
  const { id: buildId, version: buildVersion } = installedBuild(ROOT);

  let consoleProbePath = null;
  if (!dryRun && process.platform === 'win32') {
    const { ensureWinConsoleProbe } = await import(pathToFileURL(path.join(ROOT, 'dist', 'statusline', 'win-console-size.js')).href);
    consoleProbePath = await ensureWinConsoleProbe({ stateDir: paths.stateDir });
  }

  const hadConfig = fs.existsSync(paths.configPath);
  const rawConfig = hadConfig ? fs.readFileSync(paths.configPath, 'utf8') : '';
  const { content: nextConfig, previous } = await applyConfigInstall(rawConfig, {
    nodeExe: process.execPath,
    serverScript: paths.serverScript,
    replace,
    extraEnv,
  });

  console.log(`[codex-hud] ${sync ? 'sync' : 'install'} · v${buildVersion ?? sourceVersion(ROOT)} · build ${(buildId ?? 'unknown').slice(0, 12)} · smoke OK (${smoke.rows} rows)`);
  console.log(`  config: ${paths.configPath}`);
  console.log(`  shims:  ${paths.binDir}\\${SHIM_NAMES.join(', ')}`);
  if (process.platform === 'win32' && !dryRun) {
    console.log(`  console probe: ${consoleProbePath ?? 'unavailable (falling back to COLUMNS/120)'}`);
  }
  if (dryRun) {
    console.log('[codex-hud] --dry-run: no files were modified.');
    return;
  }

  // Keep the earliest pre-install backup so repeated syncs do not overwrite original state.
  let savedPrevious = previous;
  if (fs.existsSync(paths.receiptPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(paths.receiptPath, 'utf8'));
      if (existing?.previous) savedPrevious = existing.previous;
    } catch { /* Replace unreadable receipt cleanly. */ }
  }

  writeAtomic(paths.configPath, nextConfig);
  fs.mkdirSync(paths.binDir, { recursive: true });
  writeAtomic(path.join(paths.binDir, 'codex-hud.cmd'), shimContent(process.execPath, paths.launcherScript));
  writeAtomic(path.join(paths.binDir, 'codex-hud-sync.cmd'), shimContent(process.execPath, paths.setupScript, ['sync']));
  writeAtomic(path.join(paths.binDir, 'codex-hud-uninstall.cmd'), shimContent(process.execPath, paths.setupScript, ['uninstall']));

  const receipt = {
    version: 1,
    repo: ROOT,
    node: process.execPath,
    configPath: paths.configPath,
    binDir: paths.binDir,
    shims: SHIM_NAMES,
    hadConfig,
    previous: savedPrevious,
  };
  writeAtomic(paths.receiptPath, JSON.stringify(receipt, null, 2) + '\n');

  const pathEntries = (process.env.PATH || '').split(path.delimiter).map(p => p.replace(/[\\/]+$/, '').toLowerCase());
  const inPath = pathEntries.includes(paths.binDir.replace(/[\\/]+$/, '').toLowerCase());
  if (!inPath) {
    console.log(`[codex-hud] Note: add ${paths.binDir} to your User PATH to run codex-hud from any terminal.`);
  }
  console.log('[codex-hud] Installed. Start `codex` or `codex-hud` in any terminal.');
}

async function runUninstall({ dryRun = false }) {
  const paths = resolvePaths();
  let receipt = null;
  if (fs.existsSync(paths.receiptPath)) {
    receipt = JSON.parse(fs.readFileSync(paths.receiptPath, 'utf8'));
  }
  const configPath = receipt?.configPath || paths.configPath;
  const binDir = receipt?.binDir || paths.binDir;
  const shims = receipt?.shims || SHIM_NAMES;
  const hasConfig = fs.existsSync(configPath);
  const rawConfig = hasConfig ? fs.readFileSync(configPath, 'utf8') : '';
  const nextConfig = hasConfig
    ? await applyConfigUninstall(rawConfig, { serverScript: paths.serverScript, previous: receipt?.previous ?? null })
    : null;

  console.log(`[codex-hud] uninstall · config ${configPath}`);
  for (const name of shims) {
    const file = path.join(binDir, name);
    if (fs.existsSync(file)) console.log(`  remove shim: ${file}`);
  }
  if (dryRun) {
    console.log('[codex-hud] --dry-run: no files were modified.');
    return;
  }
  if (hasConfig && nextConfig !== rawConfig) {
    writeAtomic(configPath, nextConfig);
  }
  for (const name of shims) {
    fs.rmSync(path.join(binDir, name), { force: true });
  }
  if (fs.existsSync(paths.stateDir)) {
    for (const name of fs.readdirSync(paths.stateDir)) {
      if (name.startsWith('win-console-size-') && name.endsWith('.exe')) {
        fs.rmSync(path.join(paths.stateDir, name), { force: true });
      }
    }
  }
  fs.rmSync(paths.receiptPath, { force: true });
  console.log('[codex-hud] Uninstalled managed config entries and shims.');
}

async function runDoctor({ json = false }) {
  const paths = resolvePaths();
  const report = {
    platform: process.platform,
    node: process.versions.node,
    nodeSupported: nodeSupported(),
    version: sourceVersion(ROOT),
    build: installedBuild(ROOT),
    buildCurrent: matchesBuild(ROOT),
    configPath: paths.configPath,
    configOk: false,
    featureEnabled: false,
    providerBound: false,
    mcpBound: false,
    shimsPresent: [],
    sqlite: 'unavailable',
    git: 'unavailable',
    consoleProbe: process.platform === 'win32' ? 'missing' : 'not-needed',
    smoke: null,
    ok: false,
  };

  if (process.platform === 'win32' && fs.existsSync(path.join(ROOT, 'dist', 'statusline', 'win-console-size.js'))) {
    try {
      const { probeExecutablePath, findCscExecutable } = await import(pathToFileURL(path.join(ROOT, 'dist', 'statusline', 'win-console-size.js')).href);
      const probePath = probeExecutablePath(paths.stateDir);
      report.consoleProbe = fs.existsSync(probePath) ? probePath : (findCscExecutable() ? 'pending-compile' : 'unavailable');
    } catch { /* optional */ }
  }

  try {
    const sqlite = await import('node:sqlite');
    if (sqlite?.DatabaseSync) report.sqlite = 'node:sqlite';
  } catch { /* fallback checked below */ }

  try {
    const gitOut = execFileSync('git', ['--version'], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
    report.git = gitOut;
  } catch { /* optional */ }

  if (fs.existsSync(paths.configPath)) {
    try {
      const { parse } = await import('@iarna/toml');
      const cfg = parse(fs.readFileSync(paths.configPath, 'utf8'));
      report.configOk = true;
      report.featureEnabled = cfg.features?.tui_extensions_statusline === true;
      report.providerBound = isManagedProvider(cfg.tui?.status_line_provider);
      report.mcpBound = isManagedMcpServer(cfg.mcp_servers?.['codex-hud'], paths.serverScript);
    } catch (error) {
      report.configError = error.message;
    }
  }

  for (const name of SHIM_NAMES) {
    if (fs.existsSync(path.join(paths.binDir, name))) report.shimsPresent.push(name);
  }

  if (fs.existsSync(paths.serverScript)) {
    try {
      report.smoke = smokeTestServer(process.execPath, paths.serverScript);
    } catch (error) {
      report.smokeError = error.message;
    }
  }

  report.ok = Boolean(
    report.nodeSupported &&
    report.buildCurrent &&
    report.configOk &&
    report.featureEnabled &&
    report.providerBound &&
    report.mcpBound &&
    report.smoke &&
    !report.smokeError
  );

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`codex-hud ${report.version} · Node ${report.node} · ${report.platform}`);
    console.log(`build:    ${report.build.id ? report.build.id.slice(0, 12) : 'missing'} (${report.buildCurrent ? 'current' : 'rebuild needed'})`);
    console.log(`sqlite:   ${report.sqlite}`);
    console.log(`git:      ${report.git}`);
    console.log(`config:   ${report.configPath}`);
    console.log(`  tui_extensions_statusline: ${report.featureEnabled ? 'enabled' : 'missing'}`);
    console.log(`  tui.status_line_provider:  ${report.providerBound ? 'codex-hud' : 'not bound'}`);
    console.log(`  mcp_servers.codex-hud:     ${report.mcpBound ? 'bound' : 'not bound'}`);
    console.log(`shims:    ${report.shimsPresent.length ? report.shimsPresent.join(', ') : 'none'} (${paths.binDir})`);
    if (process.platform === 'win32') console.log(`probe:    ${report.consoleProbe}`);
    console.log(`smoke:    ${report.smoke ? `OK (${report.smoke.rows} rows)` : `FAILED (${report.smokeError ?? 'missing dist'})`}`);
    console.log(`status:   ${report.ok ? 'OK' : 'NEEDS ATTENTION'}`);
  }
  if (!report.ok) process.exitCode = 1;
}

function parseCli(argv) {
  const [action = 'install', ...rest] = argv;
  const opts = { action, dryRun: false, replace: false, json: false, extraEnv: null };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--replace') opts.replace = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--lang') {
      const value = rest[++i];
      if (value !== 'zh' && value !== 'en') throw new Error('--lang must be zh or en');
      opts.extraEnv = { ...(opts.extraEnv ?? {}), CODEX_HUD_LANG: value };
    } else if (arg === '-h' || arg === '--help') {
      opts.action = 'help';
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function showHelp() {
  console.log(`Usage: node scripts/windows-setup.mjs <install|sync|uninstall|doctor> [options]

Commands:
  install    Build codex-hud, register [mcp_servers.codex-hud] & tui.status_line_provider, install .cmd shims
  sync       Rebuild and refresh registration and shims
  uninstall  Restore config.toml status_line_provider and remove managed shims
  doctor     Verify build, config.toml binding, SQLite, Git and live MCP smoke test

Options:
  --dry-run       Preview without writing changes
  --replace       Replace an existing third-party status_line_provider or codex-hud MCP server
  --lang zh|en    Persist default CODEX_HUD_LANG inside [mcp_servers.codex-hud].env
  --json          Machine-readable output (doctor)`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    const opts = parseCli(process.argv.slice(2));
    if (opts.action === 'help') showHelp();
    else if (opts.action === 'install') await runInstall({ ...opts, sync: false });
    else if (opts.action === 'sync') await runInstall({ ...opts, sync: true });
    else if (opts.action === 'uninstall') await runUninstall(opts);
    else if (opts.action === 'doctor') await runDoctor(opts);
    else throw new Error(`Unknown command: ${opts.action}`);
  } catch (error) {
    console.error('codex-hud:', error.message);
    process.exitCode = 1;
  }
}
