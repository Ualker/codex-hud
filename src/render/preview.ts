import { renderStatusline, type Cell } from '../statusline/render.js';
import type { Reading, Snapshot } from '../statusline/snapshot.js';
import { footerSymbols, type Appearance, type IconMode } from '../utils/terminal-style.js';
import { terminalStyle, truncate, visualLength, type TerminalStyle } from './colors.js';
import { isChinese } from './locale.js';

// Deterministic examples only. No session, account, path or clock is read.
const sample: Snapshot = {
  thread: {
    id: 'preview', workspace: { cwd: '/demo/codex-hud' }, agent: { state: 'working' },
    model: { display_name: 'GPT-6.3 Astra', reasoning_level: 'max', service_tier: 'priority' },
    usage: {
      context: { used_tokens: 190000, context_window_size: 500000, used_percentage: 38 },
      total: { total_input_tokens: 200000, output_tokens: 8000, cache_read_input_tokens: 188000 },
    },
  },
  account: { rate_limits: [{ limit_id: 'codex',
    primary_limit: { window_minutes: 300, used_percent: 36, resets_at: 8100 },
    secondary_limit: { window_minutes: 10080, used_percent: 82, resets_at: 280800 },
  }] },
};
const common: Reading = { now: 0, branch: 'main', keys: 'HS', details: true };
const busy = { ...common, agents: ['review', 'tests'], plan: { done: 2, total: 3 }, mcps: 3, tps: 48.6, ttftMs: 1200 };
const idle: Snapshot = { ...sample, thread: { ...sample.thread, agent: { state: 'ready' } } };

// Convert the native renderer's colors to SGR for a popup or README preview.
export function paintCell({ value, color, background, bold }: Cell): string {
  const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(';');
  const codes = ['0'];
  if (bold) codes.push('1');
  if (color) codes.push('38;2;' + rgb(color));
  if (background) codes.push('48;2;' + rgb(background));
  return '\x1b[' + codes.join(';') + 'm' + value;
}

/** Local state lasts exactly as long as this preview is open. */
export class FooterPreview {
  private mode: IconMode;
  private light: boolean;
  private narrow = false;
  private stable: boolean;
  private glyphs = false;
  notice = '';

  constructor(private readonly current: TerminalStyle = terminalStyle, readonly editable = false) {
    this.mode = current.ascii ? 'ascii' : current.nerd ? 'nerd' : 'standard';
    this.light = !!current.light;
    this.stable = !!current.stableHeight;
  }

  get choice(): Appearance {
    return { mode: this.mode, theme: this.light ? 'blue-purple-light' : 'blue-purple', height: this.stable ? 'stable' : 'auto' };
  }

  input(key: string): boolean {
    switch (key.toLowerCase()) {
      case 't': this.light = !this.light; break;
      case 'i': this.mode = this.mode === 'standard' ? 'nerd' : this.mode === 'nerd' ? 'ascii' : 'standard'; break;
      case 'c': this.narrow = !this.narrow; break;
      case 'g': this.glyphs = !this.glyphs; break;
      case 'h': this.stable = !this.stable; break;
      default: return false;
    }
    this.notice = '';
    return true;
  }

  render(width: number, maxLines: number): string[] {
    const columns = Math.max(1, Math.min(width, this.narrow ? 48 : 512));
    const zh = this.current.chinese ?? isChinese;
    const style = { ...this.current, ascii: this.mode === 'ascii', nerd: this.mode === 'nerd',
      light: this.light, stableHeight: this.stable };
    const foreground = this.light ? '#24292f' : '#c9d1d9';
    const background = this.light ? '#ffffff' : '#0d1117';
    function row(cells: Cell[]): string {
      if (!style.color) return cells.map(c => c.value).join('');
      const line = cells.map(c => paintCell({ ...c, color: c.color ?? foreground, background: c.background ?? background })).join('');
      const fill = ' '.repeat(Math.max(0, columns - visualLength(line)));
      return line + paintCell({ value: fill, background }) + '\x1b[0m';
    }
    const tone = this.light ? (zh ? '浅色' : 'light') : (zh ? '深色' : 'dark');
    const name = this.glyphs ? (zh ? '字形检查' : 'Glyphs') : (zh ? '底栏预览' : 'Preview');
    const size = (this.narrow ? (zh ? '分屏 ' : 'split ') : '') + columns + (zh ? ' 列' : 'c');
    const title = [[name, this.mode, tone, size].join('  '), [name, this.mode, tone, columns].join(' '),
      [name, this.mode, tone].join(' '), name + ' ' + this.mode].find(s => visualLength(s) <= width) ?? truncate(name, width, '.');
    const note = !style.color ? (zh ? '颜色已关闭，仅显示 ASCII' : 'Color disabled, ASCII only')
      : this.editable ? (zh ? 'Enter 仅应用到当前窗口' : 'Enter applies to this window')
      : (zh ? '仅示例，不保存更改' : 'Sample data, changes are not saved');
    const settings = ['CODEX_HUD_ICONS=' + this.mode, 'CODEX_HUD_THEME=' + this.choice.theme,
      'CODEX_HUD_FOOTER_HEIGHT=' + this.choice.height];
    if (this.mode !== 'ascii' && process.env.CODEX_HUD_ASCII === '1') settings.push('CODEX_HUD_ASCII=0');
    const command = settings.join(' ');
    const env = command.length <= width ? [command] : settings.flatMap(setting => {
      if (setting.length <= width) return [setting];
      const [key, value] = setting.split('=');
      return Math.max(key.length + 1, value.length) <= width ? [key + '=', value] : [];
    });
    const lines = [title];
    if (this.notice) lines.push(truncate(this.notice, width, '.'));
    if (this.glyphs) {
      const ascii = style.ascii || !style.color;
      const s = footerSymbols(ascii, style.nerd && !ascii);
      const rows = [
        s.folder + 'codex-hud  ' + s.branch + 'main  ' + s.divider + ' ' + s.end,
        s.model + 'GPT' + s.fast + '   ' + s.busy + 'Working  ' + s.ready + 'Ready  ' + s.wait + 'Waiting',
        'CTX  ' + s.full.repeat(5) + s.empty.repeat(5) + '  50%   ' + s.reset + ' 2h',
        s.agents + (zh ? '子代理  ' : 'Agents  ') + s.agent + 'test   ' + s.pipe + '   ' + s.overview + '  ' + s.details,
        zh ? '若看到方框或问号，按 i 切换图标' : 'Boxes or missing symbols? Press i to switch icons.',
      ];
      lines.push(...rows.map(line => truncate(line, width, '.')));
    } else {
      lines.push(...renderStatusline(sample, busy, columns, style).map(row));
      const idleRows = renderStatusline(idle, common, columns, style).map(row);
      if (lines.length + env.length + idleRows.length < maxLines) lines.push('', ...idleRows);
    }
    if (env.length && lines.length + env.length < maxLines) lines.push('');
    if (lines.length + env.length <= maxLines) lines.push(...env);
    if (visualLength(title + '    ' + note) <= width) lines[0] += '    ' + note;
    else if (visualLength(note) <= width) lines.push(note);
    return lines.slice(0, maxLines);
  }
}
