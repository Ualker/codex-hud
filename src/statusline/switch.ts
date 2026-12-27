import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { getProcessStartTimesMs } from '../collectors/process-start-times.js';
import { Daemon } from './daemon.js';
import { listPanes, type Pane } from './panes.js';
import { commandVisible, composer, picker, promptProblem, setup, SwitchBlocked, type Mode, type Screen } from './screen.js';

function tm(...args: string[]) {
  return execFileSync('tmux', ['-u', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000 }).replace(/\n$/, '');
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message.split('\n')[0] : 'switch failed';
}

// A screen capture and a later tmux command may straddle a pane replacement.
// Recheck the destination in tmux's command queue for both input and layout.
function paneGuard(p: Pane, extra: string[]) {
  return ['#{pane_active}', '#{==:#{pane_in_mode},0}', '#{==:#{pane_dead},0}', '#{==:#{window_panes},2}',
    '#{==:#{pane_pid},' + p.pid + '}', '#{==:#{session_id},' + p.sid + '}',
    '#{==:#{@codex_hud_main_pane},' + p.main + '}', '#{==:#{@codex_hud_pane},' + p.hud + '}', ...extra]
    .reduce((a, b) => '#{&&:' + a + ',' + b + '}');
}

class Client {
  constructor(readonly pane: Pane, private socket: string) {}

  async verify() {
    const p = this.pane;
    const live = (await listPanes(this.socket)).find(row => row.main === p.main);
    if (!live || live.problem ||
        live.sid !== p.sid || live.tui !== p.tui || live.started !== p.started || live.owner !== p.owner ||
        live.hud !== p.hud || live.pid !== p.pid || live.thread !== p.thread) {
      throw new Error(live?.problem || 'Changed HUD binding');
    }
    if (live.mode) throw new SwitchBlocked('Leave tmux copy mode to switch.', '请先退出 tmux 复制模式。');
    if (!live.active) throw new SwitchBlocked('Focus the Codex pane first.', '请先聚焦 Codex 主窗格。');
    if (live.busy) throw new SwitchBlocked('Resolve pending input in Codex first.', '请先处理 Codex 中的待确认事项。');
    const times = await getProcessStartTimesMs([String(p.tui)]);
    if (times.get(String(p.tui)) !== p.started) throw new Error('Codex client generation changed');
    const hud = tm('display-message', '-pt', p.hud, '#{session_id} #{pane_dead} #{pane_pid} #{@codex_hud_supervisor}').split(' ');
    if (hud[0] !== p.sid || hud[1] !== '0' || !hud[2] || hud[2] !== hud[3]) throw new Error('HUD supervisor changed');
    return live;
  }

  screen(): Screen {
    const p = this.pane;
    const output = tm('display-message', '-pt', p.main,
      '#{session_id} #{pane_pid} #{pane_active} #{pane_in_mode} #{cursor_flag} #{cursor_x} #{cursor_y}',
      ';', 'capture-pane', '-pt', p.main).split('\n');
    const [sid, pid, active, mode, cursor, x, y] = output.shift()!.split(' ');
    if (sid !== p.sid || pid !== String(p.pid) || active !== '1' || mode !== '0') throw new Error('Main pane changed');
    while (output.at(-1) === '') output.pop();
    return { x: Number(x), y: Number(y), cursor: cursor === '1', lines: output };
  }

  async wait(matches: (s: Screen) => boolean, step: string, limit = 3500) {
    const end = Date.now() + limit;
    do {
      const screen = this.screen();
      if (matches(screen)) return screen;
      await pause(90);
    } while (Date.now() < end);
    throw new Error('Did not confirm ' + step);
  }

  // Never send Enter or Esc based on a timer. Check the foreground TUI,
  // recapture the menu, then guard the exact pane in tmux's command queue.
  key(key: '/statusline' | 'Enter' | 'Down' | 'Up' | 'Escape', matches: (s: Screen) => boolean) {
    const p = this.pane;
    const [tty, stat, ...exe] = execFileSync('ps', ['-p', String(p.tui), '-o', 'tty=,stat=,comm='],
      { encoding: 'utf8', timeout: 1800 }).trim().split(/\s+/);
    if ('/dev/' + tty !== p.tty || !stat?.includes('+') || !/(^|\/)codex$/.test(exe.join(' '))) {
      throw new Error('Codex is no longer in the foreground');
    }
    const screen = this.screen();
    if (!matches(screen)) throw new Error('Screen changed, no key sent');
    const guard = paneGuard(p, ['#{==:#{cursor_flag},' + Number(screen.cursor) + '}',
      '#{==:#{cursor_x},' + screen.x + '}', '#{==:#{cursor_y},' + screen.y + '}']);
    const result = tm('if-shell', '-F', '-t', p.main, guard,
      'send-keys -t ' + p.main + ' ' + key + ' ; display-message -p sent', '');
    if (result !== 'sent') throw new Error('Pane changed before input');
  }

  async select(daemon: Daemon, source: string, goal: Mode) {
    const previous = await daemon.preference();
    this.key('/statusline', screen => composer(screen) === source);
    await this.wait(commandVisible, 'the /statusline command');
    this.key('Enter', commandVisible);
    await this.wait(setup, 'status line settings');
    this.key('Enter', setup);
    // The picker shows Default while asynchronous discovery is still running.
    const screen = await this.wait(s => (picker(s)?.[goal] ?? -1) >= 0, 'provider selection', 9000)
      .catch(error => {
        const current = this.screen();
        if (!picker(current)) throw error;
        return current;
      });
    const menu = picker(screen)!;
    const target = menu[goal];
    if (target < 0) {
      this.key('Escape', s => !!picker(s));
      await this.wait(setup, 'status line settings');
      this.key('Escape', setup);
      throw new Error(menu.classic < 0 ? 'Provider discovery timed out' : 'Codex HUD not listed');
    }
    let index = menu.selected;
    const selected = (s: Screen) => {
      const row = picker(s);
      return row?.[goal] === target && row.selected === index;
    };
    while (index !== target) {
      this.key(index < target ? 'Down' : 'Up', selected);
      index += Math.sign(target - index);
      await this.wait(selected, 'target provider');
    }
    await this.verify();
    this.key('Enter', selected);
    try {
      await this.wait(setup, 'saved selection', 7000);
    } finally {
      await daemon.restore(previous, goal === 'native');
    }
    this.key('Escape', setup);
    await this.wait(s => composer(s) === goal, goal + ' footer', 9000);
  }

  async layout(goal: Mode) {
    const p = await this.verify();
    const native = goal === 'native';
    if (p.zoom && p.marker !== String(p.tui)) throw new Error('Preserved a manually zoomed window');
    if (p.marker && !/^\d+$/.test(p.marker)) throw new Error('Unexpected native zoom marker');
    const guard = paneGuard(p, ['#{==:#{window_zoomed_flag},' + Number(p.zoom) + '}',
      '#{==:#{@codex_hud_native},' + p.marker + '}']);
    const commands = [];
    if (p.zoom !== native) commands.push('resize-pane -Z -t ' + p.main);
    commands.push(native ? 'set-option -t ' + p.main + ' @codex_hud_native ' + p.tui :
      'set-option -qu -t ' + p.main + ' @codex_hud_native', 'display-message -p applied');
    if (tm('if-shell', '-F', '-t', p.main, guard, commands.join(' ; '), '') !== 'applied') {
      throw new Error('Pane or zoom changed before layout');
    }
    await this.wait(s => composer(s) === goal, 'final footer');
    const final = await this.verify();
    if (final.zoom !== native || final.marker !== (native ? String(p.tui) : '')) throw new Error('Layout changed during switch');
  }
}

async function run() {
  const [mode, ...args] = process.argv.slice(2);
  const dry = args.includes('--dry-run');
  const reload = mode === '--reload-native';
  const opts = args.filter(a => a !== '--dry-run');
  const all = opts.length === 1 && opts[0] === '--all';
  const target = opts.length === 2 && opts[0] === '--target' ? opts[1] : undefined;
  if (reload && opts.length) throw new Error('Usage: codex-hud --reload-native [--dry-run]');
  if ((!reload && mode !== 'classic' && mode !== 'native' && mode !== 'toggle') || (!all && opts.length && !target) || (mode === 'toggle' && all)) {
    throw new Error('Usage: codex-hud --switch native|classic|toggle [--target SESSION|--all] [--dry-run]');
  }
  const socket = tm('display-message', '-p', '#{socket_path}');
  const current = target ?? (process.env.TMUX && process.env.TMUX_PANE);
  const panes = (await listPanes(socket)).filter(p => reload || all || !current || [p.session, p.main, p.hud, p.sid].includes(current));
  if (!panes.length || (!reload && !all && panes.length !== 1)) throw new Error('Select an owned HUD with --target SESSION or --all');
  const bind = tm('list-keys', '-T', 'prefix');
  const popup = /prefix\s+S\s+.*codex-statusline --watch/.test(bind);
  const node = process.argv0;
  if (!node.startsWith('/') || realpathSync(node) !== process.execPath) throw new Error('Expected an absolute Node.js executable');
  const daemon = new Daemon();
  try {
    await daemon.open();
    if (reload) {
      // Config refresh applies to all loaded threads. Never send keys, touch
      // zoom, install bindings or change the user's default status line here.
      const bad = panes.find(p => p.problem);
      if (bad) throw new Error('Unverified HUD ' + bad.main + ' (' + bad.problem + ')');
      const { changed, build } = await daemon.prepare(panes.map(p => p.thread), socket, popup, node, dry ? 'preview' : 'reload');
      console.log((dry ? 'Preview' : 'Verified') + ' native provider ' + build + ' (' + panes.length +
        ' threads, registration ' + (changed ? 'update' : 'unchanged') + ')');
      return;
    }
    for (const p of panes) {
      const client = new Client(p, socket);
      try {
        if (p.problem) throw new Error(p.problem);
        const live = await client.verify();
        if (live.zoom && live.marker !== String(p.tui)) throw new SwitchBlocked('Undo manual zoom first.', '请先取消手动缩放。');
        if (live.marker && !/^\d+$/.test(live.marker)) throw new Error('Unexpected native zoom marker');
        const screen = client.screen();
        const from = composer(screen);
        if (!from) throw promptProblem(screen);
        const goal = mode === 'toggle' ? (from === 'classic' ? 'native' : 'classic') : mode;
        // Codex 0.180 hides the server/tool identity below 60 columns.
        // Refuse before typing anything if the picker cannot be authenticated.
        const minWidth = goal === 'native' ? 60 : 32;
        if (from !== goal && live.width < minWidth) {
          throw new SwitchBlocked('Widen Codex to ' + minWidth + ' columns.', '请把 Codex 窗格加宽到 ' + minWidth + ' 列。');
        }
        await daemon.checkThread(p.thread);
        await daemon.preference();
        if (!dry) {
          if (goal === 'native') await daemon.prepare([p.thread], socket, popup, node, 'switch');
          await client.verify();
          if (from !== goal) {
            try { await client.select(daemon, from, goal); }
            catch (error) {
              // A forced-inline client may show just the ribbon. Keep the
              // companion visible and undo only a confirmed failed selection.
              if (from === 'classic' && composer(client.screen()) === 'failed') {
                await client.verify();
                await client.select(daemon, 'failed', 'classic');
              }
              throw error;
            }
          }
          await client.layout(goal);
        }
        console.log((dry ? 'Preview ' : 'Verified ') + p.main + ' ' + p.session + ' ' + from + ' -> ' + goal);
      } catch (error) {
        console.error('Blocked ' + p.main + ' ' + p.session + ' ' + errorText(error));
        // Only Prefix+N supplies a client. A delivered notice completes the
        // key action. CLI failures and previews always keep a nonzero exit.
        const tty = process.env.CODEX_HUD_SWITCH_CLIENT;
        if (!dry && mode === 'toggle' && (target === p.main || target === p.hud) &&
            tty?.startsWith('/dev/') && error instanceof SwitchBlocked) {
          // tmux 3.2a advertises -c but does not parse its argument.
          // Use the invoking client directly when it is still current.
          const recipient = tm('display-message', '-p', '#{client_tty}') === tty ? [] : ['-c', tty];
          tm('display-message', '-d', '4500', ...recipient, '-t', p.main,
            'HUD · ' + (p.style?.chinese ? error.chinese : error.message));
        } else {
          process.exitCode = 1;
        }
      }
    }
  } finally {
    daemon.close();
  }
}

run().catch(error => {
  console.error('Codex HUD switch: ' + errorText(error));
  process.exitCode = 1;
});
