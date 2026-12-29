import { renderStatusline, renderUnrouted } from '../statusline/render.js';
import { sampleMeter } from '../statusline/usage.js';
import { bindingLabels } from '../statusline/format.js';
import { appearance, type Cell } from '../statusline/cells.js';
import type { Reading, Snapshot } from '../statusline/snapshot.js';
import { colorSettings, type Appearance, type IconMode } from '../utils/terminal-style.js';
import { terminalStyle, truncate, truncateAnsi, visualLength, type TerminalStyle } from './colors.js';
import { isChinese } from './locale.js';

// Deterministic examples only. No session, account, path or clock is read.
const week = { window_minutes: 10080, used_percent: 82, resets_at: 280800 };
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
    secondary_limit: week,
  }] },
};
const common: Reading = { now: 0, branch: 'main', keys: 'HS', details: true };
const busy = { ...common, agents: ['review', 'tests'], plan: { done: 2, total: 3 }, mcps: 3, tps: 48.6, ttftMs: 1200 };
type Example = { name: readonly [string, string]; snapshot: Snapshot; status?: Reading['bindingStatus'] };
const examples: Example[] = [
  { name: ['Agents', '子代理'], snapshot: sample },
  { name: ['7d only', '仅周额度'], snapshot: {
    thread: { ...sample.thread, permissions: { display_name: 'Full access' } },
    account: { rate_limits: [{ limit_id: 'codex', secondary_limit: week }] },
  } },
  { name: ['No quota', '无额度'], snapshot: { thread: sample.thread } },
  { name: ['Exhausted', '额度耗尽'], snapshot: {
    thread: sample.thread, account: { rate_limits: [{ limit_id: 'codex', secondary_limit: { ...week, used_percent: 100 } }] },
  } },
  ...(['pending', 'failed', 'unavailable', 'scanning'] as const).map(status => ({
    name: bindingLabels[status], status, snapshot: sample,
  })),
];

function exampleRows({ snapshot, status }: Example, columns: number, style: TerminalStyle, height?: number) {
  if (status === 'pending') return { active: renderUnrouted(snapshot, common.now, 'binding') };
  const ready: Snapshot = { ...snapshot, thread: { ...snapshot.thread, agent: { state: 'ready' } } };
  if (status) return { active: renderStatusline(ready, { ...common, bindingStatus: status }, columns, style, height) };
  return {
    active: renderStatusline(snapshot, busy, columns, style, height),
    idle: renderStatusline(ready, common, columns, style, height),
  };
}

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
  private contrast: boolean;
  private glyphs = false;
  private example = 0;
  notice = '';

  constructor(private readonly current: TerminalStyle = terminalStyle, readonly editable = false,
    public pane?: { width: number; height: number }, private readonly source?: { main: string; style: TerminalStyle }) {
    const style = source?.style ?? current;
    this.mode = style.ascii ? 'ascii' : style.nerd ? 'nerd' : 'standard';
    this.light = !!style.light;
    this.stable = !!style.stableHeight;
    this.contrast = !!style.highContrast;
  }

  get choice(): Appearance {
    const colors = (this.source?.style ?? this.current).colors;
    return { mode: this.mode, theme: this.light ? 'blue-purple-light' : 'blue-purple',
      height: this.stable ? 'stable' : 'auto', highContrast: this.contrast, ...(colors && { colors }) };
  }

  input(key: string): boolean {
    switch (key.toLowerCase()) {
      case 't': this.light = !this.light; break;
      case 'i': this.mode = this.mode === 'standard' ? 'nerd' : this.mode === 'nerd' ? 'ascii' : 'standard'; break;
      case 'c': this.narrow = !this.narrow; break;
      case 'g': this.glyphs = !this.glyphs; break;
      case 's': this.glyphs = false; this.example = (this.example + 1) % examples.length; break;
      case 'u':
        if (!this.glyphs) return false;
        this.mode = 'standard';
        break;
      case 'h': this.stable = !this.stable; break;
      case 'b': this.contrast = !this.contrast; break;
      default: return false;
    }
    this.notice = '';
    return true;
  }

  render(width: number, maxLines: number): string[] {
    // Render using the main PTY's dimensions first. Clip the *result* to
    // the popup, so changing popup width never changes footer layout.
    const mainWidth = this.narrow ? 48 : this.pane?.width;
    const columns = Math.max(1, Math.min(mainWidth ? mainWidth - 4 : width, 512));
    const height = this.pane?.height;
    const zh = this.current.chinese ?? isChinese;
    const style = { ...this.current, ascii: this.mode === 'ascii', nerd: this.mode === 'nerd',
      light: this.light, stableHeight: this.stable, highContrast: this.contrast, colors: this.choice.colors };
    const foreground = this.light ? '#24292f' : '#c9d1d9';
    const background = this.light ? '#ffffff' : '#0d1117';
    const visible = Math.min(columns, width);
    function row(cells: Cell[]): string {
      if (!style.color) return truncate(cells.map(c => c.value).join(''), visible, '>');
      const line = cells.map(c => paintCell({ ...c, color: c.color ?? foreground, background: c.background ?? background })).join('');
      const fill = ' '.repeat(Math.max(0, visible - visualLength(line)));
      return truncateAnsi(line + paintCell({ value: fill, background }) + '\x1b[0m', visible, '>');
    }
    const tone = this.light ? (zh ? '浅色' : 'light') : (zh ? '深色' : 'dark');
    const name = this.glyphs ? (zh ? '字形检查' : 'Glyphs') : (zh ? '底栏预览' : 'Preview');
    const dimensions = mainWidth && height ? mainWidth + 'x' + height : (mainWidth ?? columns) + (zh ? ' 列' : 'c');
    const size = (this.narrow ? (zh ? '模拟分屏 ' : 'split ') : this.pane ? (zh ? '主窗格 ' : 'pane ') :
      (zh ? '模拟 ' : 'sample ')) + dimensions + (columns > width ? (zh ? ' 右侧裁切' : ' clipped') : '');
    const label = this.contrast ? tone + (zh ? ' 高对比' : ' high contrast') : tone;
    const example = examples[this.example];
    const scene = this.glyphs ? '' : '[s] ' + example.name[zh ? 1 : 0];
    const title = [[name, this.mode, label, size, scene].filter(Boolean).join('  '),
      [name, this.mode, dimensions, scene].filter(Boolean).join(' '), [name, this.mode, scene].filter(Boolean).join(' '),
      [name, scene || this.mode].join(' '), scene || name].find(s => visualLength(s) <= width) ?? truncate(scene || name, width, '.');
    const note = !style.color ? (zh ? '颜色已关闭，仅显示 ASCII' : 'Color disabled, ASCII only')
      : this.editable ? (zh ? 'Enter 仅应用到当前窗口' : 'Enter applies to this window')
      : (zh ? '仅示例，不保存更改' : 'Sample data, changes are not saved');
    const settings = ['CODEX_HUD_ICONS=' + this.mode, 'CODEX_HUD_THEME=' + this.choice.theme,
      'CODEX_HUD_FOOTER_HEIGHT=' + this.choice.height];
    if (this.contrast || this.current.highContrast) settings.push('CODEX_HUD_HIGH_CONTRAST=' + Number(this.contrast));
    if (style.colors || this.current.colors) settings.push('CODEX_HUD_COLORS=' + colorSettings(style.colors));
    if (this.mode !== 'ascii' && process.env.CODEX_HUD_ASCII === '1') settings.push('CODEX_HUD_ASCII=0');
    const command = settings.join(' ');
    const env = command.length <= width ? [command] : settings.flatMap(setting => {
      if (setting.length <= width) return [setting];
      const key = setting.slice(0, setting.indexOf('='));
      const value = setting.slice(key.length + 1);
      return Math.max(key.length + 1, value.length) <= width ? [key + '=', value] : [];
    });
    const lines = [title];
    if (this.source) lines.push(truncate((zh ? '外观来源 ' : 'Style from ') + this.source.main +
      (zh ? '  只应用到当前窗口' : '  Apply here only'), width, '.'));
    if (this.notice) lines.push(truncate(this.notice, width, '.'));
    if (this.glyphs) {
      const glyphs = appearance(style);
      const s = glyphs.symbols;
      const rows = [
        (zh ? '项目  ' : 'Project  ') + s.folder + 'codex-hud  ' + s.branch + 'main  ' + s.divider + ' ' + s.end,
        (zh ? '状态  ' : 'State    ') + s.model + 'GPT' + s.fast + '   ' + s.busy + 'Working  ' + s.ready + 'Ready  ' + s.wait + 'Waiting',
        row([{ value: 'CTX  ' }, ...sampleMeter(glyphs), { value: ' 50%   ' + s.reset + ' 2h' }]),
        (zh ? '代理  ' : 'Agents   ') + s.agents + '2  ' + s.agent + 'test   ' + s.pipe,
        (zh ? '按键  ' : 'Keys     ') + s.prefix + s.overview + '  ' + s.details,
        ...(style.color ? [zh ? 'u 标准图标，保留 Unicode 进度条' : 'u standard, keep Unicode meters'] : []),
        zh ? '若看到方框或问号，按 i 切换图标' : 'Boxes or missing symbols? Press i to switch icons.',
      ];
      lines.push(...rows.map(line => truncateAnsi(line, width, '.')));
    } else {
      const { active, idle } = exampleRows(example, columns, style, height);
      lines.push(...active.map(row));
      if (idle && lines.length + env.length + idle.length < maxLines) lines.push('', ...idle.map(row));
    }
    if (env.length && lines.length + env.length < maxLines) lines.push('');
    if (lines.length + env.length <= maxLines) lines.push(...env);
    if (visualLength(title + '    ' + note) <= width) lines[0] += '    ' + note;
    else if (visualLength(note) <= width) lines.push(note);
    return lines.slice(0, maxLines);
  }
}
