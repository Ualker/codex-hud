import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { memorySample, RuntimeWatch } from './utils/runtime-samples.js';
import { getCodexDataNamespace, getCodexHome, getSessionsDir } from './utils/codex-path.js';
import { buildState, formatRuntime, memorySources, summarizeRuntime } from './utils/runtime-summary.js';
import { installedBuild, matchesBuild, sourceVersion } from '../scripts/build-identity.mjs';
import { readHudLogTail } from './utils/hud-log.js';
import { checkDeployment, decodeOption, inspectProcesses, publisherIssue, type Registration } from './utils/strict-doctor.js';
import { DIAGNOSTICS_OPTION, DIAGNOSTICS_TTL_MS, supervisorPid } from './utils/diagnostics-contract.js';
import { describeFooter, footerIssue, footerLine, inspectFooter, summarizeFooters, type FooterHealth } from './statusline/health.js';
import { settingsId, settingsStatus as compareSettings } from './observer/settings.js';
import { registrationStatus } from './statusline/registration.js';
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

async function checkRuntimeImports() {
  // A matching build fingerprint cannot tell whether the installed packages
  // still load. Use the same probe as renderer preflight, in a separate Node.
  try {
    await exec(process.execPath, [path.join(root, 'scripts/runtime-dependencies.mjs'), root, 'imports'], { timeout: 6000 });
  } catch {
    errors.push('Cannot load HUD dependencies. Run codex-hud-sync to repair the installation.');
  }
}

async function providerReport(socket?: string) {
  return {
    registration: codexHome ? await registrationStatus(path.join(codexHome, 'config.toml'), socket) : 'unknown',
    running: 'not-probed',
  };
}

function providerLine({ buildId, buildVersion }: { buildId: string | null; buildVersion: string | null },
  provider: Awaited<ReturnType<typeof providerReport>>) {
  return 'HUD on disk ' + (buildVersion ? 'v' + buildVersion + ' ' : '') +
    (buildId?.slice(0, 12) ?? 'unknown') + ' · shared registration ' + provider.registration +
    ' · running build not probed';
}

async function printPathChecks(): Promise<void> {
  await checkRuntimeImports();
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
  const live = await inspectRuntime(getCodexDataNamespace());
  if (live.error) {
    console.error(live.error);
    if (!errors.includes(live.error)) errors.push(live.error);
  } else {
    console.log(providerLine(live, await providerReport(live.socket)));
    for (const line of formatRuntime(live.summary)) console.log(line);
    for (const { pane, footer, settingsStatus, buildStatus } of live.panes) {
      if (settingsStatus === 'drift') {
        const message = pane + ' · saved HUD settings differ from the running observer. Review --reload --dry-run.';
        console.error(message);
        errors.push(message);
      }
      if (!footer) continue;
      console.log(footerLine(pane, footer) + ' · observer ' + buildStatus);
      const issue = footerIssue(footer);
      if (issue) {
        console.error('  ' + issue.message);
        errors.push(issue.message);
      }
    }
  }
  process.exitCode = Math.min(errors.length, 125);
}

async function printReport(strict: boolean, json: boolean, share = false): Promise<void> {
  // Strict deployment verification also validates the lockfile and imports.
  if (!strict) await checkRuntimeImports();
  const namespace = getCodexDataNamespace();
  let sqlite: { backend: string; message?: string };
  try {
    const { stdout } = await exec(process.execPath, [path.join(root, 'scripts/sqlite-backend.mjs'), '--json'], { timeout: 6000 });
    sqlite = JSON.parse(stdout);
  } catch (error) {
    sqlite = { backend: 'unavailable', message: 'Install sqlite3 CLI or use Node.js 22.13+ with node:sqlite enabled.' };
    errors.push(`sqlite: ${sqlite.message}`);
  }
  const live = await inspectRuntime(namespace, strict, !strict);
  if (live.error) errors.push(live.error);
  const report = { schemaVersion: 1, generatedAt: new Date().toISOString(), node: process.version, namespace,
    sqlite,
    hud: { root, buildId: live.buildId, buildVersion: live.buildVersion, buildPending: !matchesBuild(root),
      provider: share ? undefined : await providerReport(live.socket),
      version: attempt(() => sourceVersion(root)),
      buildModifiedAt: live.mtime === null ? null : new Date(live.mtime).toISOString() },
    codexHome, sessionsDir,
    notifyConfigured: Boolean(process.env.CODEX_HUD_NOTIFY_CMD),
    panes: live.panes, summary: live.summary, errors };
  if (share) {
    // Project a fixed set of aggregate counters. A denylist on the full
    // report would silently publish new fields, paths and diagnostic text.
    const { total, fresh, ready, bound, bindingErrors, builds, deepIdle, pendingBytes,
      longestBacklogMs, memorySamples, rssBytes, cpu, sqlite: sql, sqliteSamples, probes } = live.summary;
    const safe = {
      schemaVersion: 1, generatedAt: report.generatedAt, node: report.node,
      platform: process.platform, arch: process.arch,
      version: report.hud.version ?? undefined, buildVersion: live.buildVersion ?? undefined,
      build: live.buildId?.slice(0, 12), buildPending: report.hud.buildPending,
      backend: ['native', 'cli'].includes(sqlite.backend) ? sqlite.backend : 'unavailable',
      errorCount: errors.length,
      sessions: { total, fresh, ready, bound, bindingErrors, builds, deepIdle,
        observers: live.summary.observers, footers: live.summary.footers },
      collectors: live.summary.collectors,
      resources: { memorySamples, rssBytes, cpu, pendingBytes, longestBacklogMs,
        pssBytes: live.summary.pssBytes, pssSamples: live.summary.pssSamples, kernelSamples: live.summary.kernelSamples,
        groups: live.summary.groups, cpuTotals: live.summary.cpuTotals,
        sqliteWorkers: live.summary.sqliteWorkers, workerSamples: live.summary.workerSamples,
        refresh: live.summary.refresh, tickDelay: live.summary.tickDelay },
      sqlite: { samples: sqliteSamples, ...sql }, probes,
    };
    process.stdout.write(JSON.stringify(safe, null, 2) + '\n');
    return;
  }
  if (!strict) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }
  const result = await checkDeployment(root, namespace, report.hud.buildPending, live.sessions, live.panes, live.inventory, errors);
  process.exitCode = result.ok ? 0 : 1;
  if (json) {
    process.stdout.write(JSON.stringify({ ...report, strict: result }, null, 2) + '\n');
    return;
  }
  console.log(`Strict deployment check ${result.ok ? 'passed' : 'failed'} · ${result.checked} HUDs checked`);
  if (report.hud.provider) console.log(providerLine(live, report.hud.provider));
  for (const { pane, footer, buildStatus } of live.panes) if (footer) {
    console.log(footerLine(pane, footer) + ' · observer ' + buildStatus);
  }
  for (const issue of result.issues) {
    const target = [issue.tmuxSession, issue.pane].filter(Boolean).join(' ');
    console.log(`  [${issue.code}] ${target ? target + ' · ' : ''}${issue.message}`);
  }
}

// One optional external sample for the entire fleet, only in resource reports.
// Unavailable accounting or a disappearing process is not a zero CPU sample.
async function sampleChildren(panes: { diagnosticsFresh: boolean; runtime: Record<string, unknown> | null; childCpuMs?: number }[]) {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return;
  const fresh = panes.filter(p => p.diagnosticsFresh && Number.isSafeInteger(p.runtime?.pid));
  if (!fresh.length) return;
  try {
    const { stdout } = await exec('python3', ['-I', path.join(root, 'scripts/benchmark-child-cpu.py'),
      '--available', ...fresh.map(p => String(p.runtime!.pid))], { timeout: 2000 });
    const times: unknown = JSON.parse(stdout);
    if (!Array.isArray(times) || times.length !== fresh.length) return;
    times.forEach((value, i) => {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) fresh[i].childCpuMs = value;
    });
  } catch { /* Optional platform counters. */ }
}

async function inspectRuntime(namespace: string, strict = false, children = false, checkFooters = true) {
  const mtime = attempt(() => fs.statSync(path.join(root, 'dist/index.js')).mtimeMs);
  const { id: buildId, version: buildVersion } = installedBuild(root);
  const panes = [];
  const sessions = new Map<string, Registration>();
  let socket: string | undefined;
  let errorMessage: string | undefined;
  try {
    const noStart = await exec('tmux', ['-N', '-V'], { timeout: 3000 }).then(() => ['-N'], () => []);
    // Request ownership and binding from the same server snapshot as the
    // diagnostic. Keep these extra fields out of the public pane payload.
    const keys = ['session_id', 'session_name', '@codex_hud_layout', '@codex_hud_root', '@codex_hud_namespace',
      '@codex_hud_main_pane', '@codex_hud_pane', 'pane_id', 'pane_dead', 'pane_pid', '@codex_hud_supervisor',
      '@codex_hud_bound', DIAGNOSTICS_OPTION, '@codex_hud_provider', '@codex_hud_channel', 'pane_height',
      '@codex_hud_settings', '@codex_hud_hide_titles', 'socket_path'];
    const format = keys.map(key => '#{' + key + '}').join('\t');
    const { stdout } = await exec('tmux', [...noStart, '-u', 'list-panes', '-a', '-F',
      `#{?@codex_hud_unmanaged,,${format}}`], {
      timeout: 3000, maxBuffer: 10 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' },
    });
    for (const row of stdout.split('\n')) {
      if (!row) continue;
      const fields = row.split('\t');
      const [id, name, layout, checkout, marker, main, companion, pane, dead, pid, supervisor, bound, diagnostic,
        provider, channel, height, saved, privacy, server] = fields;
      // A dead pane can have an empty pane_pid on tmux 3.8.
      if (fields.length !== keys.length || !/^%\d+$/.test(pane) || !/^[01]$/.test(dead) || !/^\d*$/.test(pid)) {
        if (strict) throw new Error('Incomplete tmux pane inventory.');
        continue;
      }
      socket ??= server;
      const native = layout === 'native';
      const publisher = native ? main : companion;
      // A user split may come first and may shadow session options. The
      // publisher's own row is authoritative for its binding and diagnostics.
      let session = sessions.get(id);
      if (!session || pane === publisher) {
        session = { session: name, sid: id, checkout, namespace: marker, native, main, companion, publisher, provider, channel, height: Number(height),
          settingsId: saved ? settingsId(saved) : undefined, hidden: privacy !== '0',
          bound: decodeOption(bound), runtime: decodeOption(diagnostic), panes: session?.panes ?? new Map() };
        sessions.set(id, session);
      }
      session.panes.set(pane, { pid: Number(pid), dead: dead === '1', supervisor: supervisorPid(supervisor) });
    }
  }
  catch (error) {
    const { stderr } = error as { stderr?: string };
    const noServer = /(?:no server running|(?:error connecting to|connect failed).*\((?:No such file or directory|Connection refused)\))/.test(stderr ?? '');
    if (!noServer) errorMessage = `tmux: ${error instanceof Error ? error.message : String(error)}`;
  }
  const registrations = [...sessions.values()];
  const inventory = await inspectProcesses(registrations, strict);
  for (const session of registrations) {
    const { publisher, runtime } = session;
    const pane = session.panes.get(publisher);
    if (!pane) continue;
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
    const diagnosticsStatus = pane.dead ? 'dead-pane'
      : !runtime ? 'missing' : !scopeVerified ? 'unverified-scope'
      : !alive ? 'renderer-exited' : publisherIssue(session, pane, inventory) ??
        (age >= 0 && age < DIAGNOSTICS_TTL_MS ? 'fresh' : 'stale');
    const memory = diagnosticsStatus === 'fresh' && typeof runtime?.pid === 'number' ?
      memorySample(runtime.pid, (runtime.resources as { rssBytes?: number } | undefined)?.rssBytes) : undefined;
    let footer: FooterHealth | undefined;
    if (checkFooters && diagnosticsStatus === 'fresh' && session.native && session.namespace === namespace &&
        session.checkout === root && (session.provider === 'shared' || session.provider === 'embedded')) {
      const binding = runtime?.binding as { tuiPid?: number } | undefined;
      const overridden = !!binding?.tuiPid && inventory.overrides.has(binding.tuiPid);
      const launch = overridden ? 'override' : 'unknown';
      const observation = await inspectFooter(publisher, pane.pid, session.height ?? 0, session.channel ?? '');
      footer = describeFooter(session.provider, launch, observation, runtime?.lastFooterRequest, buildId);
    }
    const settingsStatus = diagnosticsStatus !== 'fresh' || !session.native ? 'unknown'
      : compareSettings(runtime?.settingsId, runtime?.hideTitles, session.settingsId, session.hidden);
    panes.push({ ...memory, footer, settingsStatus, buildStatus: diagnosticsStatus === 'fresh' ? buildState(runtime, root, buildId) : 'unknown',
      tmuxSession: session.session, pane: publisher, dead: pane.dead, scopeVerified,
      diagnosticsFresh: diagnosticsStatus === 'fresh', diagnosticsStatus,
      diagnosticsAgeMs: scopeVerified && Number.isFinite(age) ? age : null,
      runtime: scopeVerified ? runtime : null });
  }
  const owners = new Map<string, FooterHealth>();
  for (const { footer, runtime } of panes) {
    const binding = runtime?.binding as { sessionId?: string; reliability?: string; publicationPending?: boolean } | undefined;
    if (footer?.provider !== 'shared' || binding?.reliability !== 'verified' || !binding.sessionId || binding.publicationPending) continue;
    const previous = owners.get(binding.sessionId);
    if (previous) previous.ambiguous = footer.ambiguous = true;
    else owners.set(binding.sessionId, footer);
  }
  if (children) await sampleChildren(panes);
  const summary = { ...summarizeRuntime(panes, root, buildId), ...summarizeFooters(panes) };
  return { mtime, buildId, buildVersion, socket, panes, sessions: registrations, inventory, summary, error: errorMessage };
}

async function watchRuntime(seconds: number) {
  const namespace = getCodexDataNamespace();
  const watch = new RuntimeWatch();
  const until = performance.now() + seconds * 1000;
  let first = true;
  for (;;) {
    const live = await inspectRuntime(namespace, false, true, false);
    if (live.error || errors.length) {
      for (const message of [...errors, live.error]) if (message) console.error(message);
      process.exitCode = 1;
      return;
    }
    const delta = watch.describe(live.panes);
    const summary = live.summary;
    const lines = [new Date().toISOString(), `${summary.fresh}/${summary.total} fresh`,
      `${summary.bound} bound`, `${summary.deepIdle} idle`,
      `${summary.pendingBytes} B backlog`];
    if (summary.workerSamples) lines.push(`workers ${summary.sqliteWorkers}`);
    if (summary.memorySamples) lines.push(`RSS ${(summary.rssBytes / 1048576).toFixed(1)} MiB (${memorySources(summary)})`);
    if (summary.pssSamples) lines.push(`PSS ${(summary.pssBytes / 1048576).toFixed(1)} MiB (${summary.pssSamples})`);
    if (delta.length) lines.push(...delta);
    else lines.push(first ? 'baseline' : 'no comparable new samples');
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
else if (process.argv.includes('--share')) await printReport(false, true, true);
else if (process.argv[2] === '--watch') await watchRuntime(Number(process.argv[3] ?? Infinity));
else await printReport(process.argv.includes('--strict'), process.argv.includes('--json'));
