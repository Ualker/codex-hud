import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { buildState, currentBuildId } from '../../scripts/build-identity.mjs';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { parseIconMode } from '../utils/icons.js';
import { isHudBindingOwnerAlive } from '../collectors/open-huds.js';
import { bindingIssues, observerMatches, recentDiagnostic, supervisorFormat } from '../utils/diagnostics-contract.js';
import { exactSession, guard } from '../utils/tmux-server.js';
import { decodeOption } from '../utils/strict-doctor.js';
import { control } from '../panel/endpoint.js';
import { inspectFooter } from '../statusline/health.js';
import { decodeSettings, root, settings, styleKeys, tmux } from './settings.js';

const [action, name, preview, outdated, allDirs] = process.argv.slice(2);
const format = ['session_name', 'session_id', 'pane_id', 'pane_pid', 'pane_dead', '@codex_hud_main_pane',
  '@codex_hud_layout', '@codex_hud_pane', '@codex_hud_root', '@codex_hud_namespace', '@codex_hud_supervisor',
  '@codex_hud_channel', '@codex_hud_diagnostics', '@codex_hud_bound', '@codex_hud_unmanaged',
  '@codex_hud_provider', '@codex_hud_session_start'].map(k =>
    k === '@codex_hud_supervisor' ? supervisorFormat : '#{' + k + '}').join('\t');

function parse(row: string) {
  const [session, sid, main, pid, dead, marker, layout, split, dir, namespace, registration, channel, diag, value, retired, provider, start] = row.split('\t');
  if (!session || !/^\$\d+$/.test(sid) || !/^%\d+$/.test(main) || main !== marker || dead !== '0' ||
      !/^[1-9]\d*$/.test(pid) || retired || layout !== 'native' || split) return;
  const runtime = decodeOption(diag);
  const bound = decodeOption(value);
  const owner = Number(runtime?.pid);
  const [supervisor, , job = ''] = registration.split(':');
  const live = !!runtime && observerMatches(runtime, pid, registration) && runtime.mainPane === main &&
    runtime.namespace === namespace && Number.isSafeInteger(owner) && owner > 0 &&
    recentDiagnostic(Date.parse(String(runtime.updatedAt))) && /^[a-f0-9]{32}$/.test(channel);
  return { session, sid, main, pid, dir, namespace, channel, supervisor, job, owner, live, runtime, bound, provider, start, encodedBinding: value };
}

type Target = NonNullable<ReturnType<typeof parse>>;

function targetRows() {
  return tmux('list-panes', '-s', '-t', exactSession(name), '-F', format).split('\n');
}

function inspect(rows = targetRows()) {
  const host = rows.map(parse).find(p => p?.session === name);
  if (!host) throw new Error('No registered single-pane observer. Resume the conversation in a new managed session.');
  return host;
}

function requireOwner(host: Target) {
  if (realpathSync(host.dir) !== root ||
      (action !== 'stop' && host.namespace !== getCodexDataNamespace(process.env, { strict: action === 'reload' }))) {
    throw new Error('HUD belongs to a different checkout or Codex home');
  }
  if (!host.live || !host.runtime) throw new Error('No fresh observer diagnostics. Check codex-hud --doctor.');
  const build = host.runtime.build as { root?: string } | undefined;
  if (!build?.root || realpathSync(build.root) !== root) throw new Error('Observer checkout mismatch');
  if (host.bound && (host.bound.ownerPid !== host.owner || host.bound.tmuxSession !== name ||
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
  parseIconMode(env.CODEX_HUD_ICONS);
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

// A tmux command block is parsed only once. Do not send user-provided data
// through a shell, a format expansion, the process list or the preview.
function quote(value: string) {
  if (/[\r\n\0]/.test(value)) throw new Error('Expected a single-line environment value');
  return '"' + value.replace(/[\\"$]/g, '\\$&') + '"';
}

function write(host: Target, encoded: string, env: NodeJS.ProcessEnv,
  update?: { previous: string; node: string; path: string }) {
  const { main, sid, pid, channel } = host;
  const checks = [
    ['session_id', sid], ['pane_pid', pid], ['pane_dead', '0'], ['@codex_hud_main_pane', main],
    ['@codex_hud_layout', 'native'], ['@codex_hud_pane', ''], ['@codex_hud_unmanaged', ''],
    ['@codex_hud_namespace', host.namespace],
  ];
  if (update) {
    checks.push(['@codex_hud_channel', channel], ['@codex_hud_supervisor', host.supervisor], ['@codex_hud_job', host.job],
      ['@codex_hud_settings', update.previous], ['@codex_hud_bound', host.encodedBinding]);
  }
  const condition = guard(Object.fromEntries(checks));
  const values: Record<string, string> = {
    settings: encoded, hide_titles: env.CODEX_HUD_HIDE_TITLES === '1' ? '1' : '0',
    ...(update && { node: update.node, path: update.path }),
  };
  const commands = Object.entries(values).map(([key, value]) =>
    'set-option -t ' + main + ' @codex_hud_' + key + ' ' + quote(value));
  // An embedded provider inherits the pane's environment. Mask stale values
  // left in a long-running tmux server without exporting labels or commands.
  for (const key of styleKeys) {
    commands.push(env[key] ? 'set-environment -t ' + main + ' ' + key + ' ' + quote(env[key]) :
      'set-environment -r -t ' + main + ' ' + key);
  }
  const input = "if-shell -F -t " + main + " '" + condition + "' {\n" + commands.join('\n') +
    '\ndisplay-message -p applied\n}\n';
  const result = execFileSync('tmux', ['-u', 'source-file', '-'], {
    input, encoding: 'utf8', timeout: 3500, stdio: ['pipe','pipe','pipe'],
  });
  if (result.trim() !== 'applied') throw new Error('Pane changed while saving HUD settings');
}

function skip(reason: string) {
  console.log('Skipped ' + name + ' (' + reason + ')');
  process.exitCode = 2;
}

async function reload(host: Target, id: string | null) {
  const build = host.live ? buildState(host.runtime, root, id) : 'unknown';
  if (outdated === '1' && build !== 'outdated') return skip('build: ' + build);
  const runtime = requireOwner(host);
  if (!id || build === 'unknown') throw new Error('Cannot verify observer build');
  const issues = bindingIssues(host, runtime, host.bound);
  if (issues.length) throw new Error(issues[0].message + ' No observer replaced. Check codex-hud --doctor --strict.');
  if (!host.bound?.ownerStartedAt || !await isHudBindingOwnerAlive(host.bound)) {
    throw new Error('Observer process generation changed');
  }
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
    const oldBuild = (runtime.build as { id: string }).id;
    console.log('Would reload ' + name + ' (build: ' + build + ') | main ' + host.main +
      ' | running ' + oldBuild.slice(0, 12) + ' -> disk ' + id.slice(0, 12) +
      ' | titles ' + privacy(old) + ' -> ' + privacy(env) +
      ' | watcher ' + (env.CHOKIDAR_USEPOLLING === '1' ? 'polling' : 'native') +
      ' | notifications ' + (env.CODEX_HUD_NOTIFY_CMD ? 'on' : 'off') +
      ' | Node ' + version + ' (preflight, ' + (node === savedNode ? 'unchanged' : 'changed') +
      ') | PATH ' + (batch ? 'saved' : 'caller') + ' (saved ' + (savedPath === process.env.PATH ? 'matches' : 'differs from') +
      ' caller) | settings ' + (previous === next ? 'unchanged' : 'changed'));
    return;
  }
  const before = inspect();
  if (before.channel !== host.channel || before.sid !== host.sid || before.pid !== host.pid ||
      before.owner !== host.owner || before.bound?.sessionId !== host.bound.sessionId ||
      before.bound?.ownerStartedAt !== host.bound.ownerStartedAt ||
      before.supervisor !== host.supervisor || before.job !== host.job || before.provider !== host.provider || saved('cwd') !== cwd ||
      saved('node') !== savedNode || saved('path') !== savedPath) throw new Error('HUD changed before reload');
  if (bindingIssues(before, requireOwner(before), before.bound).length) throw new Error('Binding changed before reload');
  write(before, next, env, { previous, node, path });
  await control(host.channel, 'reload', host.main, host.owner);
  const end = Date.now() + 20_000;
  for (let n = 1; Date.now() < end; n++) {
    await delay(Math.min(100 * n, 500));
    const after = inspect();
    if (after.sid !== host.sid || after.main !== host.main || after.pid !== host.pid ||
        after.supervisor !== host.supervisor || after.job !== host.job) throw new Error('Main pane or supervisor changed');
    if (!after.live || after.owner === host.owner || after.channel === host.channel || !after.runtime ||
        bindingIssues(after, after.runtime, after.bound).length) continue;
    if (host.bound?.sessionId && host.bound.sessionId !== after.bound?.sessionId) throw new Error('HUD resolved a different thread');
    if (buildState(requireOwner(after), root, id) !== 'current') throw new Error('New observer has the wrong build');
    await control(after.channel, 'check', after.main, after.owner);
    console.log('Reloaded observer ' + name + ' ' + host.main);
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
            if (host.dir === root && host.namespace === getCodexDataNamespace() &&
                (host.provider === 'shared' || host.provider === 'embedded')) {
              const { visible, compact } = await inspectFooter(pane, Number(pid), Number(parts[fields]), host.channel);
              status += ' · footer ' + visible + (compact ? ' + tmux usage' : '');
              if (host.job) status += ' · migrated';
              if (visible === 'classic' && host.job) status += ' (codex-hud --migrate --target ' + pane + ')';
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
  // Migration is explicit. Reload never types into the Codex prompt.
  if (action === 'reload' && rows.some(row => {
    const [session, , pane, , , main, layout, split] = row.split('\t');
    return session === name && !layout && pane === main && /^%\d+$/.test(split) && main !== split;
  })) {
    const message = 'legacy split, use codex-hud --migrate --target ' + name + ' --dry-run';
    if (allDirs === '1') return skip(message);
    throw new Error('No registered single-pane observer: ' + message);
  }
  const host = inspect(rows);
  if (action === 'init') {
    const encoded = settings();
    const env = await validate(encoded, host.namespace);
    if (realpathSync(host.dir) !== root || host.supervisor || host.channel) {
      throw new Error('Invalid observer reservation');
    }
    write(host, encoded, env);
    return;
  }
  if (action === 'reload') {
    if (allDirs === '1' && (realpathSync(host.dir) !== root || host.namespace !== getCodexDataNamespace())) {
      return skip('foreign checkout or Codex home');
    }
    return reload(host, currentBuildId(root));
  }
  const runtime = requireOwner(host);
  if (action === 'guard') {
    await control(host.channel, 'check', host.main, host.owner);
    console.log(host.sid, host.main, host.pid, host.supervisor, host.channel);
    return;
  }
  if (action === 'check') {
    if (process.env.CODEX_HUD_HIDE_TITLES === '1' && runtime.hideTitles !== true) throw new Error('HUD may show titles');
    if (process.env.CODEX_HUD_TOOL_DETAILS === 'off' && (runtime.preferences as { tools?: string })?.tools !== 'off') {
      throw new Error('HUD may show tool details');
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
