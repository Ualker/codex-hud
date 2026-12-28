import { hasRibbon, nativeUsageRow } from '../statusline/format.js';

// Only automate controls we can positively identify. Capture the cursor row
// with the footer so that a prompt quoted in the transcript is never enough.
export interface Screen { lines: string[]; x: number; y: number; cursor: boolean }
export type Mode = 'classic' | 'native';

// Recognized English Codex 0.180 controls. Unknown wording stays read-only.
const controls = {
  placeholder: '› Ask Codex to do anything', sidebar: /^\s*Command Center\b.*│/,
  tasks: 'Task shortcuts', resume: /^o\s+Resume$/, picker: 'Resume a previous session', search: 'Type to search',
};

// Explain a refused migration without copying any part of the screen into tmux.
// Selection mode can show the empty prompt while Enter still means copy.
export function promptProblem({ lines, cursor, y }: Screen): Error {
  if (!cursor && /\benter (?:copy & follow\s+·\s+esc clear|copy\+↓\s+·\s+esc)\b/.test(lines.at(-1) ?? '')) {
    return new Error('Text selected. Press Esc to clear, then retry.');
  }
  if (cursor && lines[y]?.startsWith('› ') && lines[y] !== controls.placeholder) {
    return new Error('Draft preserved. Retry with an empty prompt.');
  }
  return new Error('Unrecognized Codex screen. Close menus and focus an empty Codex prompt. Check CLI compatibility if this persists.');
}

export function composer(screen: Screen): Mode | 'failed' | undefined {
  const { lines, x, y, cursor } = screen;
  if (!cursor || x !== 2 || lines[y] !== controls.placeholder || lines.length - y < 3 ||
      lines.length - y > 7 || !/^[─ ]*$/.test(lines[y - 1]) || !/^[─ ]*$/.test(lines[y + 1])) return;
  const footer = lines.slice(y + 2);
  if (!/(?:for shortcuts|esc to interrupt|\? shortcuts|for agents)/.test(footer.at(-1) ?? '')) return;
  if (/^Status line (?:failed|unavailable)/.test(footer[0].trim())) return 'failed';
  // A short terminal puts usage first. A clipped model ribbon on its own
  // is still a failure, never evidence that the user chose the default.
  if (nativeUsageRow(footer[footer.length === 2 ? 0 : 1] ?? '')) return 'native';
  if (hasRibbon(footer[0])) return 'failed';
  if (footer.length === 2 && !/Initializing status line/.test(footer[0])) return 'classic';
  // A long directory wraps across two or three lines in the default footer.
  const rows = footer.slice(0, -1);
  if (rows.length >= 2 && rows.length <= 3 && rows.every(s => /^  \S/.test(s)) &&
      / · ~?\//.test(rows.map(s => s.trim()).join(' '))) return 'classic';
}

// Codex 0.180 reads the user's live display preferences when it leaves
// the session list. Entering through Command Center also works during a
// running turn. Never submit a command or accept a session selection.
export function canOpenCenter(s: Screen, source: Mode | 'failed') {
  return composer(s) === source && /^\s*← for agents\b/.test(s.lines.at(-1) ?? '');
}

function sidebar({ lines, cursor }: Screen) {
  if (cursor || !controls.sidebar.test(lines[0] ?? '')) return;
  const rows = lines.map(row => row.split('│', 1)[0].trim());
  if (!lines.at(-1)?.includes('│') || !rows[1]?.startsWith('All ')) return;
  return rows;
}

export function center(screen: Screen) {
  return /^\? help · esc back\b/.test(sidebar(screen)?.at(-1) ?? '');
}

export function help(screen: Screen) {
  const rows = sidebar(screen);
  return !!rows && rows.includes(controls.tasks) && rows.at(-1) === 'esc back';
}

export function resumeKey(screen: Screen) {
  return help(screen) && sidebar(screen)!.some(row => controls.resume.test(row));
}

export function sessionListHint(lines: string[]) {
  // Codex uses ^ on Linux and ⌃ on macOS for the same control keys.
  return lines.slice(-3).some(row => /^\s*enter resume\s+(?:[⌃^]a archive\s+)?esc exit\s+[⌃^]c exit\b/.test(row));
}

export function sessionList({ lines, cursor }: Screen) {
  return !cursor && lines[0]?.trim() === controls.picker &&
    lines.slice(1, 7).some(row => row.trim() === controls.search) && sessionListHint(lines);
}
