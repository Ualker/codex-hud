import { setTimeout as pause } from 'node:timers/promises';
import { tmux } from '../observer/settings.js';
import { guard } from '../utils/tmux-server.js';
import type { Daemon } from '../statusline/daemon.js';
import { foreground, fixed, type Target } from './pane.js';
import { canOpenCenter, center, composer, help, promptProblem, resumeKey, sessionList, type Mode, type Screen } from './screen.js';

// The sole caller is an explicit one-way migration. Never navigate on behalf
// of a normal launch, reattach, reload or a popup shortcut.
export class FooterRefresh {
  refreshed = false;
  constructor(readonly pane: Target, private token: string, private verify: () => Promise<unknown>) {}

  mode() {
    const screen = this.screen();
    const mode = composer(screen);
    if (!mode) throw promptProblem(screen);
    if (mode === 'failed') throw new Error('Cannot verify a complete status line');
    if (mode === 'classic') {
      if (this.pane.width < 100 || screen.lines.length < 25) throw new Error('Expand Codex to at least 100 × 25');
      if (!canOpenCenter(screen, mode)) throw new Error('Cannot identify the Command Center shortcut');
    }
    return mode;
  }

  screen(): Screen {
    const p = this.pane;
    const output = tmux('display-message', '-pt', p.main,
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

  // Never send a key based on a timer. Check the foreground TUI,
  // recapture the menu, then guard the exact pane in tmux's command queue.
  key(key: 'Left' | '?' | 'o' | 'Escape', matches: (s: Screen) => boolean) {
    const p = this.pane;
    // A repaint can move the hidden cursor between capture and if-shell.
    // Retry only a confirmed refusal, never a send with an unknown result.
    for (let attempt = 0; attempt < 3; attempt++) {
      foreground(p);
      const screen = this.screen();
      if (!matches(screen)) throw new Error('Screen changed, no key sent');
      const checks = guard({ ...fixed(p), '@codex_hud_job': this.token,
        cursor_flag: Number(screen.cursor), cursor_x: screen.x, cursor_y: screen.y });
      const result = tmux('if-shell', '-F', '-t', p.main, checks,
        'send-keys -t ' + p.main + ' ' + key + ' ; display-message -p sent', 'display-message -p refused');
      if (result === 'sent') return;
      if (result !== 'refused' || screen.cursor) break;
    }
    throw new Error('Pane changed before input');
  }

  async refresh(daemon: Daemon, source: Mode | 'failed', goal: Mode) {
    this.key('Left', screen => canOpenCenter(screen, source));
    try {
      await this.wait(center, 'Command Center');
      this.key('?', center);
      const shortcuts = await this.wait(help, 'task shortcuts');
      if (!resumeKey(shortcuts)) throw new Error('Unsupported session shortcut');
      this.key('Escape', resumeKey);
      await this.wait(center, 'Command Center');
      await this.verify();
      await daemon.checkThread(this.pane.thread);
      this.key('o', center);
      await this.wait(sessionList, 'session list');
      await daemon.withProvider(goal === 'native', async () => {
        this.key('Escape', sessionList);
        this.refreshed = true;
        await this.wait(center, 'preference refresh', 5000);
      });
      this.key('Escape', center);
      await this.wait(s => composer(s) === goal, goal + ' footer', 9000);
    } catch (error) {
      // Exit only our verified overlays. Esc on a running prompt would
      // interrupt the turn. Do not touch an unexpected screen or draft.
      const screen = this.screen();
      const overlay = help(screen) ? help : sessionList(screen) ? sessionList : undefined;
      if (overlay) {
        this.key('Escape', overlay);
        await this.wait(center, 'Command Center');
      }
      if (center(this.screen())) this.key('Escape', center);
      throw error;
    }
  }
}
