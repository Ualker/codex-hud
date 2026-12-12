import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { readPss, RuntimeWatch } from './utils/runtime-samples.js';
import { getCodexDataNamespace, getCodexHome, getSessionsDir } from './utils/codex-path.js';
import { DIAGNOSTICS_OPTION, DIAGNOSTICS_TTL_MS } from './utils/diagnostics.js';
import { buildState, formatRuntime, summarizeRuntime } from './utils/runtime-summary.js';
import { currentBuildId, matchesBuild } from '../scripts/build-identity.mjs';
import { readHudLogTail } from './utils/hud-log.js';
const exec = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors: string[] = [];
function attempt<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!errors.includes(message)) errors.push(message);
    return null;
  }
}
const codexHome = attempt(getCodexHome);
const sessionsDir = attempt(getSessionsDir);

async function printPathChecks(): Promise<void> {
  if (codexHome) console.log(`Codex home: ${codexHome}`);
  if (sessionsDir) console.log(`Sessions directory: ${sessionsDir}`);
  for (const message of errors) console.error(message);
  try {
    const log = await readHudLogTail();
    if (!log) console.log('HUD diagnostics logging is disabled (CODEX_HUD_LOG_FILE=off)');
    else if (log.lines.length) {
      console.log(`Recent HUD diagnostics (${log.file}):`);
      for (const line of log.lines) console.log(`    ${line}`);
    } else console.log(`No HUD diagnostics logged${log.file ? ` (${log.file})` : ''}`);
  } catch (error) {
    const message = `Unable to read HUD diagnostics: ${error instanceof Error ? error.message : String(error)}`;
    console.error(message);
    errors.push(message);
  }
  // The wrapper reports unavailable tmux and path errors separately.
  const live = await inspectRuntime(getCodexDataNamespace());
  if (live.error) console.error(live.error);
  else for (const line of formatRuntime(live.summary)) console.log(line);
  process.exitCode = errors.length;
}

async function printJsonReport(): Promise<void> {
  const namespace = getCodexDataNamespace();
  let sqlite: { backend: string; message?: string };
  try {
    const { stdout } = await exec(process.execPath, [path.join(root, 'scripts/sqlite-backend.mjs'), '--json'], { timeout: 6000 });
    sqlite = JSON.parse(stdout);
  } catch (error) {
    sqlite = { backend: 'unavailable', message: 'Install sqlite3 CLI or use Node.js 22.13+ with node:sqlite enabled.' };
    errors.push(`sqlite: ${sqlite.message}`);
  }
  const live = await inspectRuntime(namespace);
  if (live.error) errors.push(live.error);
  const report = { schemaVersion: 1, generatedAt: new Date().toISOString(), node: process.version, namespace,
    sqlite,
    hud: { root, buildId: live.buildId, buildPending: !matchesBuild(root),
      version: attempt(() => JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version),
      buildModifiedAt: live.mtime === null ? null : new Date(live.mtime).toISOString() },
    codexHome, sessionsDir,
    notifyConfigured: Boolean(process.env.CODEX_HUD_NOTIFY_CMD),
    panes: live.panes, summary: live.summary, errors };
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}

async function inspectRuntime(namespace: string) {
  const mtime = attempt(() => fs.statSync(path.join(root, 'dist/index.js')).mtimeMs);
  const buildId = currentBuildId(root);
  const panes = [];
  let errorMessage: string | undefined;
  try {
    const noStart = await exec('tmux', ['-N', '-V'], { timeout: 3000 }).then(() => ['-N'], () => []);
    const format = `#{session_name} #{pane_id} #{pane_dead} #{@codex_hud_pane} #{pane_pid} #{${DIAGNOSTICS_OPTION}}`;
    const { stdout } = await exec('tmux', [...noStart, '-u', 'list-panes', '-a', '-F', format], {
      timeout: 3000, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: 'C' },
    });
    for (const line of stdout.split('\n')) {
      // tmux 3.8 clears pane_pid on exit. Keep dead panes visible even
      // when no diagnostic snapshot was published before the failure.
      const match = /^(.+) (%\d+) ([01]) (%\d+) (\d*)(?: (\S+))? *$/.exec(line);
      if (!match || match[2] !== match[4])
        continue;
      let runtime: Record<string, unknown> | null = null;
      try {
        const value = JSON.parse(Buffer.from(match[6] ?? '', 'base64').toString('utf8'));
        if (value && typeof value === 'object')
          runtime = value;
      }
      catch { /* Older HUD. */ }
      if (runtime?.namespace && runtime.namespace !== namespace) continue;
      const scopeVerified = runtime?.namespace === namespace;
      let alive = false;
      if (typeof runtime?.pid === 'number' && Number.isSafeInteger(runtime.pid) && runtime.pid > 0)
        try {
          process.kill(runtime.pid, 0);
          alive = true;
        }
        catch { /* Exited owner. */ }
      const age = typeof runtime?.updatedAt === 'string' ? Date.now() - Date.parse(runtime.updatedAt) : NaN;
      // A respawn preserves session options. A current timestamp from a
      // surviving old renderer must not certify the replacement pane.
      const panePid = Number(match[5]);
      const replaced = runtime?.parentPid !== undefined && runtime.pid !== panePid && runtime.parentPid !== panePid;
      const diagnosticsStatus = match[3] === '1' ? 'dead-pane'
        : !runtime ? 'missing' : !scopeVerified ? 'unverified-scope'
        : replaced ? 'pane-changed' : !alive ? 'renderer-exited'
        : age >= 0 && age < DIAGNOSTICS_TTL_MS ? 'fresh' : 'stale';
      const pssBytes = diagnosticsStatus === 'fresh' && typeof runtime?.pid === 'number' ? readPss(runtime.pid) : undefined;
      panes.push({ pssBytes, buildStatus: diagnosticsStatus === 'fresh' ? buildState(runtime, root, buildId) : 'unknown',
        tmuxSession: match[1], pane: match[2], dead: match[3] === '1', scopeVerified,
        diagnosticsFresh: diagnosticsStatus === 'fresh', diagnosticsStatus,
        diagnosticsAgeMs: scopeVerified && Number.isFinite(age) ? age : null,
        runtime: scopeVerified ? runtime : null });
    }
  }
  catch (error) {
    const { stderr } = error as { stderr?: string };
    const noServer = /(?:no server running|(?:error connecting to|connect failed).*\((?:No such file or directory|Connection refused)\))/.test(stderr ?? '');
    if (!noServer) errorMessage = `tmux: ${error instanceof Error ? error.message : String(error)}`;
  }
  return { mtime, buildId, panes, summary: summarizeRuntime(panes, root, buildId), error: errorMessage };
}

async function watchRuntime(seconds: number) {
  const namespace = getCodexDataNamespace();
  const watch = new RuntimeWatch();
  const until = performance.now() + seconds * 1000;
  let first = true;
  for (;;) {
    const live = await inspectRuntime(namespace);
    if (live.error || errors.length) {
      for (const message of [...errors, live.error]) if (message) console.error(message);
      process.exitCode = 1;
      return;
    }
    const delta = watch.update(live.panes);
    const summary = live.summary;
    const lines = [new Date().toISOString(), `${summary.fresh}/${summary.total} fresh`,
      `${summary.bound} bound`, `${summary.deepIdle} idle`, `${summary.sqliteWorkers} workers`,
      `${summary.pendingBytes} B backlog`];
    if (summary.memorySamples) lines.push(`RSS ${(summary.rssBytes / 1048576).toFixed(1)} MiB`);
    if (summary.pssSamples) lines.push(`PSS ${(summary.pssBytes / 1048576).toFixed(1)} MiB (${summary.pssSamples})`);
    if (delta.pairs) {
      lines.push(`Δ ${delta.pairs} HUDs · ${delta.statements} native SQL, ${delta.slow} slow, ${delta.failures} failed`);
      if (delta.cpuPairs) lines.push(`${delta.cpuMs.toFixed(1)} ms CPU (${delta.cpuPairs})`);
    } else lines.push(first ? 'baseline' : 'no comparable new samples');
    console.log(lines.join(' · '));
    first = false;
    const remaining = until - performance.now();
    if (remaining <= 0) return;
    await delay(Math.min(10_000, remaining));
  }
}

// JSON consumers use errors[] to inspect a completed report. The text
// self-check also conveys failed path checks through its process status.
if (process.argv[2] === '--text-paths') await printPathChecks();
else if (process.argv[2] === '--watch') await watchRuntime(Number(process.argv[3] ?? Infinity));
else await printJsonReport();
