/**
 * ANSI color and style utilities for terminal rendering
 * Use the terminal foreground for content and one accent for live activity.
 */

import { isChinese } from './locale.js';
import { type Appearance, type FooterColors, type Metric, effectiveIcons, footerColors, metricOrder, resetIcon, stableHeight } from '../utils/terminal-style.js';

// ANSI escape codes
const ESC = '\x1b[';
const RESET = `${ESC}0m`;
// NO_COLOR disables color only when it is present *and non-empty*; an empty
// value is explicitly "not set" per the convention, so it must not strip color.
const NO_COLOR = process.env.NO_COLOR;
const COLOR_ENABLED =
  (NO_COLOR === undefined || NO_COLOR === '') && process.env.TERM !== 'dumb';
const iconMode = effectiveIcons(process.env);
let ASCII_MODE = iconMode === 'ascii';
let HIGH_CONTRAST = process.env.CODEX_HUD_HIGH_CONTRAST === '1';

function ansi(code: string, text: string): string {
  return COLOR_ENABLED ? `${ESC}${code}m${text}${RESET}` : text;
}

// Foreground colors
export const colors = {
  // Basic colors
  black: (text: string) => ansi('30', text),
  red: (text: string) => ansi('31', text),
  green: (text: string) => ansi('32', text),
  yellow: (text: string) => ansi('33', text),
  blue: (text: string) => ansi('34', text),
  magenta: (text: string) => ansi('35', text),
  cyan: (text: string) => ansi('36', text),
  white: (text: string) => ansi('37', text),
  
  // Bright colors
  brightBlack: (text: string) => ansi('90', text),
  brightRed: (text: string) => ansi('91', text),
  brightGreen: (text: string) => ansi('92', text),
  brightYellow: (text: string) => ansi('93', text),
  brightBlue: (text: string) => ansi('94', text),
  brightMagenta: (text: string) => ansi('95', text),
  brightCyan: (text: string) => ansi('96', text),
  brightWhite: (text: string) => ansi('97', text),
  
  // Semantic styles (NO_COLOR disables all SGR sequences; dim stays disabled in HIGH_CONTRAST)
  dim: (text: string) => HIGH_CONTRAST ? text : ansi('2', text),
  bold: (text: string) => ansi('1', text),
  italic: (text: string) => ansi('3', text),
  underline: (text: string) => ansi('4', text.replace(/\x1b\[0m/g, '\x1b[0m\x1b[4m')),
  inverse: (text: string) => ansi('7', text.replace(/\x1b\[0m/g, '\x1b[0m\x1b[7m')),
  background: (code: string, text: string) =>
    COLOR_ENABLED ? `${ESC}${code}m${text.replace(/\x1b\[0m/g, `\x1b[0m${ESC}${code}m`)}${RESET}` : text,
};

// Keep ordinary content neutral. Color signals activity or a state requiring
// attention, rather than giving each kind of metadata its own bright hue.
const palettes = new Map([
  ['blue-purple', { activity: '38;2;146;180;255', model: '38;2;185;163;227', selectionBg: '48;2;36;44;66' }],
  ['blue-purple-light', { activity: '38;2;36;79;153', model: '38;2;104;67;139', selectionBg: '48;2;226;234;248' }],
]);
// Classic terminals can interpret the RGB parameters as separate SGR
// attributes. Keep semantic colors and use the base ANSI palette there.
const basicTerminal = /^(?:ansi|linux|vt\d+|screen|tmux|xterm|rxvt)(?:-color)?$/i.test(process.env.TERM ?? '') &&
  !/^(?:truecolor|24bit)$/i.test(process.env.COLORTERM ?? '');
const themeName = process.env.CODEX_HUD_THEME ?? process.env.CODEX_HUD_TMUX_STYLE ?? '';
let palette = basicTerminal ? undefined : palettes.get(themeName);
const foreground = (text: string) => text;
const accentMark = (text: string) => ansi(palette?.activity ?? '36', text);
const accent = (text: string) => HIGH_CONTRAST ? foreground(text) : accentMark(text);
const secondaryAccent = (text: string) => HIGH_CONTRAST ? foreground(text) : ansi(palette?.model ?? '36', text);

function detectTerminalTone(): 'dark' | 'light' | undefined {
  const fgbg = process.env.COLORFGBG;
  if (!fgbg) return undefined;
  const bg = Number(fgbg.split(';').pop());
  if (!Number.isInteger(bg)) return undefined;
  return bg >= 7 && bg !== 8 ? 'light' : 'dark';
}

const terminalTone = detectTerminalTone();

// The daemon can serve light and dark terminals in different languages.
// Send resolved display settings with each pane's diagnostics.
export interface TerminalStyle {
  color: boolean;
  ascii: boolean;
  nerd?: boolean;
  light?: boolean;
  highContrast?: boolean;
  chinese?: boolean;
  stableHeight?: boolean;
  metrics?: readonly Metric[];
  colors?: FooterColors;
}
export const terminalStyle: TerminalStyle = {
  color: COLOR_ENABLED, ascii: ASCII_MODE, highContrast: HIGH_CONTRAST, chinese: isChinese,
  ...(iconMode === 'nerd' && !ASCII_MODE && { nerd: true }),
  ...(stableHeight(process.env.CODEX_HUD_FOOTER_HEIGHT) && { stableHeight: true }),
  ...(process.env.CODEX_HUD_METRICS && { metrics: metricOrder(process.env.CODEX_HUD_METRICS) }),
  ...(process.env.CODEX_HUD_COLORS && { colors: footerColors(process.env.CODEX_HUD_COLORS) }),
  light: themeName === 'blue-purple-light' || (themeName !== 'blue-purple' && terminalTone === 'light'),
};

// Soft background highlight preserves semantic foreground colors and avoids
// colliding with progress-bar tracks (▁) or OSC 8 link underlines. When the
// terminal background polarity is unknown in the default theme, rely on the
// bold accent indicator + highlighted title instead of guessing a dark/light bg.
const selectionBackground = () => Boolean(
  !HIGH_CONTRAST && COLOR_ENABLED && !basicTerminal && (palette?.selectionBg || terminalTone)
);

export let HAS_SELECTION_BACKGROUND = selectionBackground();

const selectionStyle = (text: string): string => {
  if (HIGH_CONTRAST) return colors.inverse(text);
  if (!COLOR_ENABLED) return colors.bold(text);
  if (palette?.selectionBg) return colors.background(palette.selectionBg, text);
  if (!basicTerminal && terminalTone === 'dark') return colors.background('48;5;237', text);
  if (!basicTerminal && terminalTone === 'light') return colors.background('48;5;254', text);
  return text;
};

export const theme = {
  selection: selectionStyle,
  // Model and primary info
  model: secondaryAccent,
  modelBracket: colors.dim,
  
  // Git status (oh-my-zsh style)
  gitBranch: colors.dim,
  gitClean: colors.dim,
  gitDirty: colors.yellow,
  gitAhead: colors.dim,
  gitBehind: colors.red,
  gitPrefix: colors.dim,
  
  // Project info
  projectName: colors.bold,
  projectPath: colors.dim,
  
  // Status indicators
  success: colors.green,
  warning: colors.yellow,
  error: colors.red,
  info: accent,
  
  // Separators and decorations
  separator: colors.dim,
  label: colors.dim,
  // Values render in the terminal's default foreground: hard-coded white
  // (SGR 37) disappears on light backgrounds.
  value: (text: string) => text,
  dim: colors.dim,
  
  // Context bar colors (based on percentage)
  contextSafe: accent,
  contextWarning: colors.yellow,
  contextDanger: colors.red,
  
  // Tool activity
  toolRunning: accent,
  toolCompleted: colors.dim,
  toolError: colors.red,
  toolName: accent,
  toolTarget: colors.dim,
  
  // Agent activity
  agentType: accent,
  agentRunning: accent,
  agentCompleted: colors.dim,
  
  // Plan/Todo progress
  planProgress: accent,
  planStepCompleted: colors.dim,
  planStepPending: colors.dim,
  planStepInProgress: (text: string) => text,
  
  // Token usage
  tokenCount: (text: string) => text,
  tokenWarning: colors.yellow,
  tokenDanger: colors.red,
};

/** A quiet inline divider; column alignment uses whitespace instead. */
export function inlineSeparator(): string {
  return colors.dim(icons.separator);
}

// Progress bar characters. Every glyph here stays inside the block-element
// family: the light shade `░` was drawn at a different height from `█` on the
// user's terminal font (measured on this machine, 2026-08-10), so the gauge
// read as a broken staircase. A lower-eighth block keeps the track visible in
// the same font and at the same height.
function progressSymbols(ascii: boolean) {
  return {
    filled: ascii ? '#' : '█',
    empty: ascii ? '-' : '▁',
    half: ascii ? '=' : '▄',
  };
}

// Status icons
function panelSymbols(ascii: boolean) {
  return {
    // Git
    dirty: '*',
    ahead: ascii ? '^' : '↑',
    behind: ascii ? 'v' : '↓',
    modified: '!',
    added: '+',
    deleted: ascii ? '-' : '✘',
    untracked: '?',

    // Activity. The half-filled circles ◐◓◑◒ and the pause glyph ⏸ are absent
    // from the user's terminal font: the fallback glyph is wider than one cell
    // and smears into its neighbour (measured on this machine, 2026-08-10). The
    // verified-safe set is ● ○ · ▲ ▸ and the block elements, so the spinner is
    // a pulsing dot and the pause marker a triangle.
    check: ascii ? 'OK' : '✓',
    cross: ascii ? 'X' : '✗',
    running: ascii ? '|' : '●',       // In-progress marker
    // Alternate filled and hollow circles so the spinner stays legible and
    // never collides with the inline dot separator `·`.
    spinner: ascii ? ['|', '/', '-', '\\'] : ['●', '○'],
    pause: ascii ? 'II' : '▲',

    // Info
    // Text-style glyph: emoji have ambiguous VS16 widths in some terminals
    // and every other HUD glyph is a text character.
    plan: ascii ? '=' : '≡',
    // Hollow counterpart of the spinner family, for "nothing is running yet".
    pending: ascii ? 'o' : '○',
    bullet: ascii ? '>' : '▸',
    multiply: ascii ? 'x' : '×',
    refresh: resetIcon(ascii),
    descendant: ascii ? '>' : '↳',
    atLeast: ascii ? '>=' : '≥',
    arrow: ascii ? '->' : '→',  // Trend / projection

    // Separators
    separator: ascii ? ' | ' : ' · ',
    ellipsis: ascii ? '.' : '…',
    pipe: '|',
    bar: ascii ? '|' : '│',
  };
}

export let progressChars = progressSymbols(terminalStyle.ascii);
export let icons = panelSymbols(terminalStyle.ascii);

// Only a guarded window preference change may update a live observer.
// Keep the style object shared by diagnostics and the panel renderer.
export function setAppearance(choice: Appearance) {
  ASCII_MODE = choice.mode === 'ascii';
  HIGH_CONTRAST = choice.highContrast;
  palette = basicTerminal ? undefined : palettes.get(choice.theme);
  Object.assign(terminalStyle, {
    ascii: ASCII_MODE, nerd: choice.mode === 'nerd', light: choice.theme === 'blue-purple-light',
    stableHeight: choice.height === 'stable', highContrast: HIGH_CONTRAST, colors: choice.colors,
  });
  HAS_SELECTION_BACKGROUND = selectionBackground();
  progressChars = progressSymbols(ASCII_MODE);
  icons = panelSymbols(ASCII_MODE);
}

/**
 * Strip ANSI codes to get visual length
 */
export function stripAnsi(text: string): string {
  // CSI sequences plus OSC sequences (BEL- or ST-terminated, e.g. OSC 8
  // hyperlinks) — both occupy zero terminal cells.
  // eslint-disable-next-line no-control-regex
  return text.replace(
    /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g,
    ''
  );
}

/**
 * Make untrusted dynamic labels safe to write to a terminal. Styling is added
 * only after this boundary, so embedded ANSI/OSC/control/bidi sequences cannot
 * alter the HUD or visually reorder text. The editor preserves whitespace
 * while composing a label; persisted labels use the normalized form.
 */
export function sanitizeTerminalText(text: string, preserveSpaces = false): string {
  const safe = stripAnsi(text)
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '');
  return preserveSpaces ? safe : safe.replace(/\s+/g, ' ').trim();
}

/**
 * Approximate the number of terminal cells occupied by a grapheme.
 */
function graphemeWidth(grapheme: string): number {
  if (!grapheme) {
    return 0;
  }
  // Single printable-ASCII characters dominate HUD strings; classify them
  // without the pictographic/mark regex machinery below.
  if (grapheme.length === 1) {
    const code = grapheme.charCodeAt(0);
    if (code >= 0x20 && code < 0x7f) {
      return 1;
    }
  }
  // tmux keeps a default-wide base (⚡, ⌚, ✅) at two cells even with
  // VS15. Text-default bases (⚠, ❤, ©) only widen with VS16.
  if (/\p{Emoji_Presentation}/u.test(grapheme) ||
      /\p{Emoji}\uFE0F/u.test(grapheme) ||
      /^[#*0-9]\uFE0F?\u20E3$/u.test(grapheme)) {
    return 2;
  }

  let width = 0;
  for (const character of grapheme) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (
      codePoint === 0 ||
      codePoint < 32 ||
      (codePoint >= 0x7f && codePoint < 0xa0) ||
      codePoint === 0x00ad ||
      codePoint === 0x034f ||
      codePoint === 0x061c ||
      (codePoint >= 0x1160 && codePoint <= 0x11ff) ||
      (codePoint >= 0x200b && codePoint <= 0x200f) ||
      (codePoint >= 0x202a && codePoint <= 0x202e) ||
      (codePoint >= 0x2060 && codePoint <= 0x206f) ||
      (codePoint >= 0xd7b0 && codePoint <= 0xd7ff) ||
      (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
      codePoint === 0xfeff ||
      (codePoint >= 0xe0000 && codePoint <= 0xe01ef) ||
      /\p{Mark}/u.test(character)
    ) {
      continue;
    }

    const isWide =
      codePoint >= 0x1100 &&
      (
        codePoint <= 0x115f ||
        codePoint === 0x2329 ||
        codePoint === 0x232a ||
        (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
        (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
        (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
        (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
        (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
        (codePoint >= 0xff00 && codePoint <= 0xff60) ||
        (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
        (codePoint >= 0x20000 && codePoint <= 0x3fffd)
      );
    width += isWide ? 2 : 1;
  }
  return width;
}

// Constructing a Segmenter is costly and this runs dozens of times per frame.
const graphemeSegmenter =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

export function segmentGraphemes(text: string): string[] {
  if (graphemeSegmenter) {
    return [...graphemeSegmenter.segment(text)].map((part) => part.segment);
  }
  return Array.from(text);
}

function plainVisualLength(text: string): number {
  return segmentGraphemes(text).reduce(
    (total, grapheme) => total + graphemeWidth(grapheme),
    0
  );
}

// Frames repaint at up to 2Hz with mostly identical strings, and one
// measurement costs ~20µs (Segmenter + per-grapheme classification). Repeat
// widths are served from a bounded cache; elapsed-timer churn refills it, so
// clear-on-full keeps it from growing without bound.
const visualLengthCache = new Map<string, number>();
const VISUAL_LENGTH_CACHE_LIMIT = 2048;

/**
 * Get visual length of text (excluding ANSI codes).
 */
export function visualLength(text: string): number {
  const cached = visualLengthCache.get(text);
  if (cached !== undefined) {
    return cached;
  }
  const width = plainVisualLength(stripAnsi(text));
  if (visualLengthCache.size >= VISUAL_LENGTH_CACHE_LIMIT) {
    visualLengthCache.clear();
  }
  visualLengthCache.set(text, width);
  return width;
}

/**
 * Pad text to specified width (accounting for ANSI codes)
 */
export function padEnd(text: string, width: number): string {
  const currentLength = visualLength(text);
  if (currentLength >= width) return text;
  return text + ' '.repeat(width - currentLength);
}

/**
 * Truncate text to specified width (accounting for ANSI codes)
 */
export function truncate(text: string, maxWidth: number, ellipsis = icons.ellipsis): string {
  if (maxWidth <= 0) return '';
  const stripped = stripAnsi(text);
  // stripAnsi is idempotent, so the memoized visualLength gives the same
  // width as plainVisualLength here and shares its cache.
  if (visualLength(stripped) <= maxWidth) return text;
  const ellipsisWidth = plainVisualLength(ellipsis);
  const useEllipsis = ellipsisWidth <= maxWidth ? ellipsis : '';
  const limit = Math.max(0, maxWidth - plainVisualLength(useEllipsis));
  let output = '';
  let width = 0;
  for (const grapheme of segmentGraphemes(stripped)) {
    const nextWidth = graphemeWidth(grapheme);
    if (width + nextWidth > limit) {
      break;
    }
    output += grapheme;
    width += nextWidth;
  }
  return output + useEllipsis;
}

/**
 * Truncate plain text from the start while preserving the most specific tail.
 * Useful for paths where the final directory components carry the most value.
 */
export function truncateStart(text: string, maxWidth: number, ellipsis = icons.ellipsis): string {
  const stripped = stripAnsi(text);
  if (visualLength(stripped) <= maxWidth) return text;
  if (maxWidth <= 0) return '';

  const ellipsisWidth = plainVisualLength(ellipsis);
  const useEllipsis = ellipsisWidth <= maxWidth ? ellipsis : '';
  const limit = Math.max(0, maxWidth - plainVisualLength(useEllipsis));
  const graphemes = segmentGraphemes(stripped);
  let output = '';
  let width = 0;
  for (let index = graphemes.length - 1; index >= 0; index--) {
    const grapheme = graphemes[index] ?? '';
    const nextWidth = graphemeWidth(grapheme);
    if (width + nextWidth > limit) {
      break;
    }
    output = grapheme + output;
    width += nextWidth;
  }
  return useEllipsis + output;
}

/**
 * Truncate text to a visual width while preserving ANSI sequences.
 */
const OSC8_CLOSE = '\x1b]8;;\x1b\\';

export function truncateAnsi(text: string, maxWidth: number, ellipsis = icons.ellipsis): string {
  if (maxWidth <= 0) return '';
  if (visualLength(text) <= maxWidth) return text;

  const ellipsisWidth = plainVisualLength(ellipsis);
  const useEllipsis = ellipsisWidth <= maxWidth ? ellipsis : '';
  const limit = Math.max(0, maxWidth - plainVisualLength(useEllipsis));
  let out = '';
  let visible = 0;
  let i = 0;
  let sawAnsi = false;
  let openHyperlink = false;

  while (i < text.length && visible < limit) {
    if (text[i] === '\x1b' && text[i + 1] === '[') {
      const match = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(text.slice(i));
      if (!match) break;
      out += match[0];
      sawAnsi = true;
      i += match[0].length;
      continue;
    }
    if (text[i] === '\x1b' && text[i + 1] === ']') {
      // eslint-disable-next-line no-control-regex
      const match = /^\x1b\]([^\x07\x1b]*)(?:\x07|\x1b\\)/.exec(text.slice(i));
      if (!match) break;
      out += match[0];
      sawAnsi = true;
      if (match[1].startsWith('8;')) {
        // OSC 8 with a URI opens a hyperlink; an empty URI closes it.
        openHyperlink = !/^8;[^;]*;$/.test(match[1]);
      }
      i += match[0].length;
      continue;
    }
    if (text[i] === '\x1b') {
      // Skip bare 2-byte escape sequences rather than leaking raw ESC.
      i += Math.min(2, text.length - i);
      continue;
    }

    const nextEscape = text.indexOf('\x1b', i);
    const segmentEnd =
      nextEscape === -1 ? text.length : Math.max(nextEscape, i + 1);
    const segment = text.slice(i, segmentEnd);
    for (const grapheme of segmentGraphemes(segment)) {
      const width = graphemeWidth(grapheme);
      if (visible + width > limit) {
        i = text.length;
        break;
      }
      out += grapheme;
      visible += width;
      i += grapheme.length;
    }
    if (i < segmentEnd) {
      break;
    }
  }

  // Never leave the terminal inside an unterminated hyperlink.
  const truncated = out + (openHyperlink ? OSC8_CLOSE : '') + useEllipsis;
  if (!sawAnsi) return truncated;
  return truncated + RESET;
}

/** Apply the same pressure thresholds to every display of a used percentage. */
export function usagePressure(usedPercent: number): 'normal' | 'warning' | 'danger' {
  return usedPercent >= 90 ? 'danger' : usedPercent >= 75 ? 'warning' : 'normal';
}

/** Round the remaining allowance before deciding how to highlight its displayed value. */
export function quotaRemaining(usedPercent: number): number {
  return Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
}

export function getContextColor(percent: number): (text: string) => string {
  const pressure = usagePressure(percent);
  return pressure === 'danger' ? theme.contextDanger : pressure === 'warning' ? theme.contextWarning : theme.contextSafe;
}

/** Keep 1% distinct from empty and 99% distinct from full, even on a short gauge. */
export function contextBar(usedPercent: number, width = 10): string {
  if (width <= 0) return '';
  const used = Math.max(0, Math.min(100, usedPercent));
  const cells = Math.round(used * width / 100);
  const partial = (cells === 0 && used > 0) || (cells === width && used < 100);
  const filled = Math.min(cells, width - Number(partial));
  const empty = width - filled - Number(partial);
  return getContextColor(used)(progressChars.filled.repeat(filled) + (partial ? progressChars.half : '')) +
    colors.dim(progressChars.empty.repeat(empty));
}

/**
 * Format percentage with color based on threshold
 */
export function coloredPercent(percent: number): string {
  const colorFn = getContextColor(percent);
  return colorFn(`${Math.round(percent)}%`);
}

/**
 * Create a separator line
 */
export function separator(width: number): string {
  return colors.dim('─'.repeat(width));
}

// The spinner advances once per painted frame, not with the wall clock. A
// clock-driven index sampled every 0.5-3s landed on an arbitrary frame each
// paint, so the "spinner" flickered between frames instead of turning.
let spinnerTick = 0;

/** Called once per painted frame (render/index.ts). */
export function advanceSpinnerFrame(): void {
  if (process.env.CODEX_HUD_ANIMATION === '0') return;
  spinnerTick = (spinnerTick + 1) % 1_000_000;
}

/**
 * Current spinner frame; an explicit index selects a frame directly.
 */
export function getSpinnerFrame(frameIndex?: number): string {
  const frames = icons.spinner;
  if (process.env.CODEX_HUD_ANIMATION === '0') return frames[0];
  const idx =
    frameIndex === undefined
      ? spinnerTick % frames.length
      : ((frameIndex % frames.length) + frames.length) % frames.length;
  return frames[idx];
}
