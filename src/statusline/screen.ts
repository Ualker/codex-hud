// Only automate controls we can positively identify. Capture the cursor row
// with the footer so that a prompt quoted in the transcript is never enough.
export interface Screen { lines: string[]; x: number; y: number; cursor: boolean }
export type Mode = 'classic' | 'native';

const placeholder = '› Ask Codex to do anything';

export class SwitchBlocked extends Error {
  constructor(message: string, readonly chinese: string) { super(message); }
}

// Explain a refused switch without copying any part of the screen into tmux.
// Selection mode can show the empty prompt while Enter still means copy.
export function promptProblem({ lines, cursor, y }: Screen): SwitchBlocked {
  if (!cursor && /\benter (?:copy & follow\s+·\s+esc clear|copy\+↓\s+·\s+esc)\b/.test(lines.at(-1) ?? '')) {
    return new SwitchBlocked('Text selected. Press Esc to clear, then retry.',
      '已选中文本，按 Esc 取消选择后再切换。');
  }
  if (cursor && lines[y]?.startsWith('› ') && lines[y] !== placeholder) {
    return new SwitchBlocked('Draft preserved. Retry with an empty prompt.',
      '已保留草稿，请在输入框为空时切换。');
  }
  return new SwitchBlocked('Close menus and focus an empty Codex prompt.',
    '请关闭菜单并回到空的 Codex 输入框。');
}

export function composer(screen: Screen): Mode | 'failed' | undefined {
  const { lines, x, y, cursor } = screen;
  if (!cursor || x !== 2 || lines[y] !== placeholder || lines.length - y < 3 ||
      lines.length - y > 7 || !/^[─ ]*$/.test(lines[y - 1]) || !/^[─ ]*$/.test(lines[y + 1])) return;
  const footer = lines.slice(y + 2);
  if (!/(?:for shortcuts|esc to interrupt|\? shortcuts|for agents)/.test(footer.at(-1) ?? '')) return;
  if (/^Status line (?:failed|unavailable)/.test(footer[0].trim())) return 'failed';
  if (footer.length >= 3 && /^\s*CTX (?:已用 )?(?:[▮#-]+ )?(?:\d{1,3}%|—|-)(?:\s|$)/.test(footer[1])) return 'native';
  if (/|✦|/.test(footer[0])) return 'failed';
  if (footer.length === 2 && !/Initializing status line/.test(footer[0])) return 'classic';
  // A long directory wraps across two or three lines in the default footer.
  const rows = footer.slice(0, -1);
  if (rows.length >= 2 && rows.length <= 3 && rows.every(s => /^  \S/.test(s)) &&
      / · ~?\//.test(rows.map(s => s.trim()).join(' '))) return 'classic';
}

export function commandVisible({ lines, x, y, cursor }: Screen): boolean {
  if (!cursor || x !== 13 || lines[y] !== '› /statusline') return false;
  const hints = lines.slice(Math.max(0, y - 5), y).filter(s => !/^[─ ]*$/.test(s));
  const start = hints.map(s => s.startsWith('› ')).lastIndexOf(true);
  return start >= 0 && /^› \/statusline\s+configure which items appear in the status line$/i
    .test(hints.slice(start).map(s => s.trim()).join(' '));
}

function menu(screen: Screen) {
  return !screen.cursor && screen.lines.at(-1)?.trim() === 'enter select · esc back';
}

export function setup(screen: Screen): boolean {
  return !!menu(screen) && screen.lines.filter(s => s.startsWith('› ')).at(-1) === '› Choose a status line provider';
}

export function picker(screen: Screen): { selected: number; native: number; classic: number } | undefined {
  if (!menu(screen)) return;
  const title = 'Select a status line provider';
  const headings = screen.lines.map(s => s.trim());
  // At 32 columns Codex breaks the title before "provider". Only join
  // the heading. A truncated server identity must still block selection.
  const start = headings.map((line, i) => line === title || (i > 0 && headings[i - 1] + ' ' + line === title))
    .lastIndexOf(true);
  if (start < 0) return;
  const body = screen.lines.slice(start + 1, -1);
  const rows = body.filter(s => /^[› ]\s*\d+\. /.test(s));
  const native = rows.filter(s => /^[› ]\s*\d+\. Codex HUD(?: \(current\))?\s+codex-hud \/ statusline\s*$/.test(s));
  const classic = rows.filter(s => /^[› ]\s*\d+\. Default status line(?: \(current\))?\s*$/.test(s));
  const selected = rows.filter(s => /^›\s+\d+\. /.test(s));
  if (native.length > 1 || classic.length !== 1 || selected.length !== 1) return;
  // Codex can show Default immediately, then replace the menu and move
  // the cursor while tmux is checking Enter. Allow only Escape until then.
  const pending = body.some(s => /^\s*Discovering MCP status line\b/.test(s));
  return {
    native: pending ? -1 : rows.indexOf(native[0]),
    classic: pending ? -1 : rows.indexOf(classic[0]),
    selected: rows.indexOf(selected[0]),
  };
}
