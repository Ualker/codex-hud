// Only automate controls we can positively identify. Capture the cursor row
// with the footer so that a prompt quoted in the transcript is never enough.
export interface Screen { lines: string[]; x: number; y: number; cursor: boolean }
export type Mode = 'classic' | 'native';

export function composer(screen: Screen): Mode | 'failed' | undefined {
  const { lines, x, y, cursor } = screen;
  if (!cursor || x !== 2 || lines[y] !== '› Ask Codex to do anything' || lines.length - y < 3 ||
      lines.length - y > 7 || !/^[─ ]*$/.test(lines[y - 1]) || !/^[─ ]*$/.test(lines[y + 1])) return;
  const footer = lines.slice(y + 2);
  if (!/(?:for shortcuts|esc to interrupt|\? shortcuts|for agents)/.test(footer.at(-1) ?? '')) return;
  if (/^Status line (?:failed|unavailable)/.test(footer[0].trim())) return 'failed';
  if (footer.length >= 3 && /^\s*CTX /.test(footer[1])) return 'native';
  if (footer.length === 2 && /|✦|/.test(footer[0])) return 'failed';
  if (footer.length === 2 && !/Initializing status line/.test(footer[0])) return 'classic';
}

export function commandVisible({ lines, x, y, cursor }: Screen): boolean {
  return cursor && x === 13 && lines[y] === '› /statusline' &&
    lines.slice(Math.max(0, y - 4), y).some(s => /^› \/statusline\s+configure which items appear/i.test(s));
}

function menu(screen: Screen) {
  return !screen.cursor && screen.lines.at(-1)?.trim() === 'enter select · esc back';
}

export function setup(screen: Screen): boolean {
  return !!menu(screen) && screen.lines.includes('› Choose a status line provider');
}

export function picker(screen: Screen): { selected: number; native: number; classic: number } | undefined {
  if (!menu(screen)) return;
  const start = screen.lines.map(s => s.trim()).lastIndexOf('Select a status line provider');
  if (start < 0) return;
  const rows = screen.lines.slice(start + 1, -1).filter(s => s.trim());
  const native = rows.findIndex(s => /^[› ]\s*\d+\. Codex HUD(?: \(current\))?\s+codex-hud \/ statusline\s*$/.test(s));
  const classic = rows.findIndex(s => /^[› ]\s*\d+\. Default status line(?: \(current\))?\s*$/.test(s));
  const selected = rows.findIndex(s => s.startsWith('› '));
  if (selected >= 0 && classic >= 0) return { native, classic, selected };
}
