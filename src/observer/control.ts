import { randomBytes } from 'node:crypto';
import { apply, preferences, quote } from './options.js';
import { discard, reloadProof } from './reload.js';
import { verifiedThread } from './session-state.js';
import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { buildState, currentBuildId, installedBuild, isVersion } from '../../scripts/build-identity.mjs';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { effectiveIcons, footerColors, metricOrder, stableHeight } from '../utils/terminal-style.js';
import { isHudBindingOwnerAlive } from '../collectors/open-huds.js';
import { bindingIssues, observerMatches, recentDiagnostic, sameSession } from '../utils/diagnostics-contract.js';
import { exactSession, guard } from '../utils/tmux-server.js';
import { decodeOption } from '../utils/strict-doctor.js';
import { checkPrivacy, control } from '../panel/endpoint.js';
import { footerStatus, inspectFooter } from '../statusline/health.js';
import { decodeSettings, root, settings, settingsId, tmux } from './settings.js';

const [action, name, preview, outdated, allDirs, target] = process.argv.slice(2);
const format = ['session_name', 'session_id', 'pane_id', 'pane_pid', 'pane_dead', '@codex_hud_main_pane',
  '@codex_hud_layout', '@codex_hud_pane', '@codex_hud_root', '@codex_hud_namespace', '@codex_hud_supervisor',
  '@codex_hud_channel', '@codex_hud_diagnostics', '@codex_hud_bound', '@codex_hud_unmanaged',
  '@codex_hud_provider', '@codex_hud_session_start'].map(k => '#{' + k + '}').join('\t');

function parse(row: string) {
  const [session, sid, main, pid, dead, marker, layout, split, dir, namespace, supervisor, channel, diag, value, retired, provider, start] = row.split('\t');
  if (!session || !/^\$\d+$/.test(sid) || !/^%\d+$/.test(main) || main !== marker || dead !== '0' ||
      !/^[1-9]\d*$/.test(pid) || retired || layout !== 'native' || split) return;
  const runtime = decodeOption(diag);
  const bound = decodeOption(value);
  const owner = Number(runtime?.pid);
  const live = !!runtime && observerMatches(runtime, pid, supervisor) && runtime.mainPane === main &&
    runtime.namespace === namespace && Number.isSafeInteger(owner) && owner > 0 &&
    recentDiagnostic(Date.parse(String(runtime.updatedAt))) && /^[a-f0-9]{32}$/.test(channel);
  return { session, sid, main, pid, dir, namespace, channel, supervisor, owner, live, runtime, bound, provider, start, encodedBinding: value };
}

type Target = NonNullable<ReturnType<typeof parse>>;

function targetRows() {
  return tmux('list-panes', '-s', '-t', exactSession(name), '-F', format).split('\n');
}

function inspect(rows = targetRows()) {
  const host = rows.map(parse).find(p => action === 'init'
    ? p?.sid === name && p.main === preview
    : p?.session === name);
  if (!host) throw new Error('No registered single-pane observer. Resume the conversation in a new managed session.');
  return host;
}

function requireOwner(host: Target) {
  const uninstall = action === 'stop' || action === 'preview-stop';
  if (realpathSync(host.dir) !== root ||
      (!uninstall && host.namespace !== getCodexDataNamespace(process.env, { strict: action === 'reload' }))) {
    throw new Error('HUD belongs to a different checkout or Codex home');
  }
  if (!host.live || !host.runtime) throw new Error('No fresh observer diagnostics. Check codex-hud --doctor.');
  const build = host.runtime.build as { root?: string } | undefined;
  if (!build?.root || realpathSync(build.root) !== root) throw new Error('Observer checkout mismatch');
  if (host.bound && (host.bound.ownerPid !== host.owner || !sameSession(host.bound, host.session, host.sid) ||
      host.bound.namespace !== host.namespace)) throw new Error('Stale HUD binding');
  return host.runtime;
}

async function validate(encoded: string, namespace: string) {
  const env = decodeSettings(encoded);
  // A deleted override still hashes to its old namespace. Resolve the saved
  // paths exactly as the new observer will, before replacing a live process.
  if (getCodexDataNamespace({ ...env, HOME: process.env.HOME }, { strict: true }) !== namespace) {
    throw new Error('Saved Codex data roots changed');
  }
  effectiveIcons(env);
  stableHeight(env.CODEX_HUD_FOOTER_HEIGHT);
  metricOrder(env.CODEX_HUD_METRICS);
  footerColors(env.CODEX_HUD_COLORS);
  if (env.CODEX_HUD_LANG && !['en', 'zh'].includes(env.CODEX_HUD_LANG)) throw new Error('CODEX_HUD_LANG must be en or zh');
  if (env.CODEX_HUD_HIDE_TITLES && !['0', '1'].includes(env.CODEX_HUD_HIDE_TITLES)) {
    throw new Error('CODEX_HUD_HIDE_TITLES must be 0 or 1');
  }
  if (env.CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS !== undefined) {
    const { parseAgentInactivityTimeoutMs } = await import('../collectors/agent-activity.js');
    parseAgentInactivityTimeoutMs(env.CODEX_HUD_AGENT_INACTIVITY_TIMEOUT_MS);
  }
  return env;
}

function identity(host: Target) {
  return { session_id: host.sid, pane_pid: host.pid, pane_dead: '0', '@codex_hud_main_pane': host.main,
    '@codex_hud_layout': 'native', '@codex_hud_pane': '', '@codex_hud_unmanaged': '',
    '@codex_hud_namespace': host.namespace, '@codex_hud_supervisor': host.supervisor };
}

type Proposal = { previous: string; next: string; node: string; path: string; env: NodeJS.ProcessEnv };

// An old observer can lose its binding after a side chat is archived.
// Only an explicit upgrade may re-establish an entirely absent publication.
// A stale, conflicting or incomplete publication is never repair evidence.
async function reloadIdentity(host: Target, runtime: NonNullable<Target['runtime']>, cwd: string, id: string, next: string) {
  const issues = bindingIssues(host, runtime, host.bound);
  const binding = runtime.binding as Record<string, unknown> | undefined;
  const proof = (selection: Record<string, unknown>) => reloadProof(selection, id, settingsId(next));
  if (!issues.length && binding) {
    if (!host.bound?.ownerStartedAt || !await isHudBindingOwnerAlive(host.bound)) {
      throw new Error('Observer process generation changed');
    }
    return { proof: proof(binding), ownerStartedAt: host.bound.ownerStartedAt, sessionId: binding.sessionId, recovery: false };
  }
  if ((target !== host.main && target !== host.session) || host.provider !== 'shared' ||
      buildState(runtime, root, id) !== 'outdated' || host.encodedBinding ||
      binding?.sessionId !== null || binding.reliability !== 'pending' || binding.source !== 'unbound' ||
      !binding.waitingReason || binding.awaitingSessionId || issues.some(i => i.code !== 'unbound' && i.code !== 'binding-owner')) {
    throw new Error(issues[0].message + ' No observer replaced. Check codex-hud --doctor --strict.');
  }
  const { getProcessStartTimesMs } = await import('../collectors/process-start-times.js');
  const pid = String(host.owner);
  const ownerStartedAt = (await getProcessStartTimesMs([pid])).get(pid);
  if (!ownerStartedAt || !(ownerStartedAt <= Date.parse(String(runtime.startedAt)))) {
    throw new Error('Observer process generation changed');
  }
  const { SessionFinder, availableRollout } = await import('../collectors/session-finder.js');
  const finder = new SessionFinder(cwd, undefined, new Date(Number(host.start) * 1000), host.main);
  try {
    const file = availableRollout(await finder.check(true));
    const found = finder.getDiagnostics();
    if (!file || file.sessionId !== found.sessionId || !verifiedThread(found) || found.paneId !== host.main ||
        found.source !== 'daemon-connection' || !found.tuiPid || !found.tuiStartedAt ||
        !found.daemonProcessUuid || found.daemonConnectionId === undefined) {
      throw new Error('Cannot verify the foreground thread on this connection. No observer replaced.');
    }
    return { proof: proof(found), ownerStartedAt, sessionId: found.sessionId, recovery: true };
  } finally { finder.stop(); }
}

async function replace(host: Target, id: string, proposal: Proposal, expected: string) {
  const { main, owner, channel } = host;
  const { previous, next, env, node, path } = proposal;
  const checks = { ...identity(host), '@codex_hud_settings': previous, '@codex_hud_provider': host.provider };
  const token = (Math.floor(Date.now() / 1000) + 35) + '-' + randomBytes(16).toString('hex');
  const pending = tmux('show-option', '-pqv', '-t', main, '@codex_hud_reload');
  if (pending && (!/^\d+-[a-f0-9]{32}$/.test(pending) || Number(pending.split('-')[0]) * 1000 > Date.now())) {
    throw new Error('HUD reload already in progress');
  }
  let activated = false;
  try {
    apply(main, { ...checks, '@codex_hud_channel': channel, '@codex_hud_bound': host.encodedBinding,
      '@codex_hud_reload': pending }, [
      ...discard(main),
      ...Object.entries({ next_settings: next, next_node: node, next_path: path, reload: token })
        .map(([key, value]) => 'set-option -p -t ' + main + ' @codex_hud_' + key + ' ' + quote(value)),
    ]);
    await control(channel, 'reload', main, owner);
    const end = Date.now() + 20_000;
    while (Date.now() < end) {
      await delay(100);
      const [reservation, candidate] = tmux('display-message', '-pt', main,
        '#{@codex_hud_reload}:#{@codex_hud_candidate}').split(':');
      if (reservation !== token) throw new Error('Replacement did not start. Original settings retained.');
      if (!candidate) continue;
      const match = /^([1-9]\d*)-([a-f0-9]{32})-([a-f0-9]{64})$/.exec(candidate);
      if (!match || match[3] !== expected || Number(match[1]) === owner || match[2] === channel ||
          currentBuildId(root) !== id) throw new Error('Replacement build or Codex thread changed. Original settings retained.');
      await control(match[2], 'check', main, Number(match[1]));
      // Commit everything in the same tmux queue as the handoff. Never
      // change the public privacy bit or PATH while the old owner is live.
      apply(main, { ...checks, '@codex_hud_reload': token, '@codex_hud_candidate': candidate,
        '@codex_hud_channel': '', '@codex_hud_next_settings': next }, [
        ...preferences(main, next, env, proposal),
        'set-option -p -t ' + main + ' @codex_hud_channel ' + match[2], ...discard(main),
      ]);
      activated = true;
      return match[2];
    }
    throw new Error('Replacement did not confirm the original thread. Original settings retained.');
  } finally {
    if (!activated) {
      tmux('if-shell', '-F', '-t', main, guard({ pane_pid: host.pid, '@codex_hud_supervisor': host.supervisor,
        '@codex_hud_reload': token }), discard(main).join(' ; '), '');
    }
  }
}

function skip(reason: string) {
  console.log('Skipped ' + name + ' (' + reason + ')');
  process.exitCode = 2;
}

async function reload(host: Target, { id, version: release }: ReturnType<typeof installedBuild>) {
  const build = host.live ? buildState(host.runtime, root, id) : 'unknown';
  if (outdated === '1' && build !== 'outdated') return skip('build: ' + build);
  const runtime = requireOwner(host);
  if (!id || build === 'unknown') throw new Error('Cannot verify observer build');
  const saved = (key: string) => tmux('show-option', '-qv', '-t', host.main, '@codex_hud_' + key);
  const cwd = saved('cwd');
  if (!cwd.startsWith('/') || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('Missing saved working directory: ' + cwd.replace(/[\x00-\x1f\x7f-\x9f]/g, '?'));
  }
  if (!/^[1-9]\d*$/.test(host.start)) throw new Error('Missing saved start time');
  const previous = saved('settings');
  const old = decodeSettings(previous);
  const batch = allDirs === '1';
  const next = batch ? previous : settings(process.env, previous);
  const expected = await reloadIdentity(host, runtime, cwd, id, next);
  const env = await validate(next, host.namespace);
  if (host.provider === 'embedded' && old.CODEX_HUD_HIDE_TITLES !== '1' && env.CODEX_HUD_HIDE_TITLES === '1') {
    throw new Error('Cannot change title privacy for a running embedded provider. Start a new session.');
  }
  const savedPath = saved('path'), savedNode = saved('node');
  const path = batch ? savedPath : process.env.PATH;
  const node = batch ? savedNode : process.argv0;
  if (!path) throw new Error('No saved observer PATH. Use --reload --target with the correct PATH.');
  if (!node.startsWith('/')) throw new Error('Expected an absolute Node executable');
  let version: string;
  try {
    version = execFileSync(node, ['-e',
      "require('node:child_process').execFileSync('tmux', ['-V']); process.stdout.write(process.version)"], {
      cwd, env: { ...process.env, PATH: path }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
    });
  } catch { throw new Error('Saved PATH cannot resolve tmux or run Node. Use --reload --target with the correct PATH.'); }
  const [major, minor] = version.slice(1).split('.').map(Number);
  if (!(major > 20 || (major === 20 && minor >= 19))) throw new Error('Expected Node.js 20.19+');
  await control(host.channel, 'check', host.main, host.owner);
  if (preview === '1') {
    const privacy = (e: NodeJS.ProcessEnv) => e.CODEX_HUD_HIDE_TITLES === '1' ? 'hidden' : 'visible';
    const oldBuild = runtime.build as { id: string; version?: unknown };
    console.log('Would reload ' + name + ' (build: ' + build + ') | main ' + host.main +
      ' | running ' + oldBuild.id.slice(0, 12) + ' -> disk ' + id.slice(0, 12) +
      ' | HUD ' + (isVersion(oldBuild.version) ? 'v' + oldBuild.version : 'unknown') + ' -> ' + (release ? 'v' + release : 'unknown') +
      ' | icons ' + effectiveIcons(old) + ' -> ' + effectiveIcons(env) +
      ' | height ' + (old.CODEX_HUD_FOOTER_HEIGHT || 'auto') + ' -> ' + (env.CODEX_HUD_FOOTER_HEIGHT || 'auto') +
      ' | metrics ' + (metricOrder(old.CODEX_HUD_METRICS).join() || 'none') + ' -> ' +
      (metricOrder(env.CODEX_HUD_METRICS).join() || 'none') +
      ' | titles ' + privacy(old) + ' -> ' + privacy(env) +
      ' | watcher ' + (env.CHOKIDAR_USEPOLLING === '1' ? 'polling' : 'native') +
      ' | notifications ' + (env.CODEX_HUD_NOTIFY_CMD ? 'on' : 'off') +
      ' | Node ' + version + ' (preflight, ' + (node === savedNode ? 'unchanged' : 'changed') +
      ') | PATH ' + (batch ? 'saved' : 'caller') + ' (saved ' + (savedPath === process.env.PATH ? 'matches' : 'differs from') +
      ' caller) | settings ' + (previous === next ? 'unchanged' : 'changed') +
      (expected.recovery ? ' | foreground thread reverified' : ''));
    return;
  }
  const before = inspect();
  if (before.channel !== host.channel || before.sid !== host.sid || before.pid !== host.pid ||
      before.main !== host.main || before.owner !== host.owner || before.start !== host.start ||
      before.supervisor !== host.supervisor || before.provider !== host.provider || saved('cwd') !== cwd ||
      saved('node') !== savedNode || saved('path') !== savedPath) throw new Error('HUD changed before reload');
  const current = await reloadIdentity(before, requireOwner(before), cwd, id, next);
  if (current.proof !== expected.proof || current.ownerStartedAt !== expected.ownerStartedAt ||
      current.recovery !== expected.recovery) throw new Error('Binding changed before reload');
  const confirmed = await replace(before, id, { previous, next, node, path, env }, expected.proof);
  const end = Date.now() + 20_000;
  for (let n = 1; Date.now() < end; n++) {
    await delay(Math.min(100 * n, 500));
    const after = inspect();
    if (after.sid !== host.sid || after.main !== host.main || after.pid !== host.pid ||
        after.supervisor !== host.supervisor) throw new Error('Main pane or supervisor changed');
    if (!after.live || after.owner === host.owner || after.channel !== confirmed || !after.runtime ||
        bindingIssues(after, after.runtime, after.bound).length) continue;
    if (expected.sessionId && expected.sessionId !== after.bound?.sessionId) throw new Error('HUD resolved a different thread');
    if (buildState(requireOwner(after), root, id) !== 'current') throw new Error('New observer has the wrong build');
    await control(after.channel, 'check', after.main, after.owner);
    console.log('Reloaded observer ' + name + ' ' + host.main + (release ? ' · HUD v' + release : ''));
    return;
  }
  throw new Error('Timed out verifying replacement observer and original thread. Check codex-hud --doctor --strict.');
}

async function run() {
  if (action === 'list') {
    const id = currentBuildId(root);
    const rows = tmux('list-panes', '-a', '-F', format + '\t#{pane_height}\t#{pane_current_path}').split('\n');
    const fields = format.split('\t').length;
    const summaries = await Promise.all(rows.map(async row => {
      const parts = row.split('\t');
      const [, , pane, pid, dead] = parts;
      if (!/^%\d+$/.test(pane)) return '';
      const host = parse(row);
      let status = '';
      if (host) {
        status = 'observer unavailable';
        if (host.live && host.runtime) {
          try {
            await control(host.channel, 'check', host.main, host.owner);
            const build = buildState(host.runtime, root, id);
            status = build === 'outdated' ? 'observer outdated (codex-hud --reload)' : 'observer ' + build;
            const release = (host.runtime.build as { version?: unknown } | undefined)?.version;
            if (isVersion(release)) status += ' v' + release;
            if (host.dir === root && host.namespace === getCodexDataNamespace() &&
                (host.provider === 'shared' || host.provider === 'embedded')) {
              const observation = await inspectFooter(pane, Number(pid), Number(parts[fields]), host.channel);
              status += ' · ' + footerStatus(observation);
            }
          } catch { /* Stale marker, failed restart or owner stopped. */ }
        }
      }
      return [pane, dead === '1' ? 'dead' : 'live', pid, status, parts.slice(fields + 1).join('\t')].join('|');
    }));
    console.log(summaries.filter(Boolean).join('\n'));
    return;
  }
  const rows = targetRows();
  // Batch reload only operates on managed observers. An old split has
  // no observer to replace and must keep both of its original processes.
  if (action === 'reload' && allDirs === '1' && rows.some(row => {
    const [session, , pane, , , main, layout, split] = row.split('\t');
    return session === name && !layout && pane === main && /^%\d+$/.test(split) && main !== split;
  })) return skip('legacy split');
  const host = inspect(rows);
  if (action === 'init') {
    const encoded = settings();
    const env = await validate(encoded, host.namespace);
    if (realpathSync(host.dir) !== root || host.supervisor || host.channel) {
      throw new Error('Invalid observer reservation');
    }
    apply(host.main, identity(host), preferences(host.main, encoded, env));
    return;
  }
  if (action === 'reload') {
    if (allDirs === '1' && (realpathSync(host.dir) !== root || host.namespace !== getCodexDataNamespace())) {
      return skip('foreign checkout or Codex home');
    }
    return reload(host, installedBuild(root));
  }
  requireOwner(host);
  // A preview has uninstall's checkout scope and guard's read-only probe.
  // Keep it a distinct action so an older control.js cannot interpret it as stop.
  if (action === 'guard' || action === 'preview-stop') {
    await control(host.channel, 'check', host.main, host.owner);
    console.log(host.sid, host.main, host.pid, host.supervisor, host.channel);
    return;
  }
  if (action === 'check') {
    if (preview && preview !== host.main) throw new Error('HUD main pane changed');
    const titles = process.env.CODEX_HUD_HIDE_TITLES === '1';
    const tools = process.env.CODEX_HUD_TOOL_DETAILS === 'off';
    if (titles || tools) {
      await checkPrivacy(host.channel, host.main, host.owner, titles, tools);
      const after = inspect();
      requireOwner(after);
      if (after.sid !== host.sid || after.main !== host.main || after.pid !== host.pid || after.owner !== host.owner ||
          after.channel !== host.channel || after.supervisor !== host.supervisor || after.provider !== host.provider ||
          tmux('show-option', '-pqv', '-t', host.main, '@codex_hud_reload')) throw new Error('HUD changed during privacy check');
      if (titles && tmux('show-option', '-qv', '-t', host.main, '@codex_hud_hide_titles') !== '1') throw new Error('HUD may show titles');
      return;
    }
  } else if (action !== 'stop') throw new Error('Invalid observer action');
  await control(host.channel, action, host.main, host.owner);
  if (action === 'stop') {
    for (let attempt = 0; attempt < 80; attempt++) {
      await delay(75);
      const after = inspect();
      if (after.sid !== host.sid || after.main !== host.main || after.pid !== host.pid ||
          (after.supervisor && after.supervisor !== host.supervisor)) throw new Error('Observer changed during uninstall');
      if (!after.supervisor && !after.channel) {
        console.log(host.sid, host.main, host.pid);
        return;
      }
    }
    throw new Error('Observer did not stop');
  }
}

run().catch(e => {
  console.error('Codex HUD: ' + (e instanceof Error && !('code' in e) && !('cmd' in e) ? e.message : 'Observer preflight failed'));
  process.exitCode = 1;
});
