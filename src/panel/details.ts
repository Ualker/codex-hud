import { constants, closeSync, fstatSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { detailsDirectory } from '../statusline/details.js';
import { validThreadId } from '../statusline/snapshot.js';
import { openInputSync, readTextSync } from '../utils/regular-file.js';
import { colors, sanitizeTerminalText, theme, visualLength } from '../render/colors.js';
import { wrapOverlayText } from '../render/viewport.js';

// Read only the MCP's formatted publication for this exact TUI and thread.
// Do not scan other threads by directory, title or modification time.
export function nativeDetails(id: string | null, tui: number | undefined, birth: number | undefined,
  width: number, dir = detailsDirectory): string[] | undefined {
  if (!id || !validThreadId(id) || !tui || !Number.isSafeInteger(tui) || tui <= 0 || !birth || !Number.isFinite(birth) || birth < 0) return;
  try {
    const parent = lstatSync(dir);
    if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o077)) return;
    const fd = openInputSync(join(dir, id.toLowerCase() + '.' + tui + '.json'),
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    let lines: unknown;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== parent.uid || stat.mode & 0o077 || stat.size > 64 * 1024 ||
          stat.mtimeMs < birth || stat.mtimeMs > Date.now() + 1000 || Date.now() - stat.mtimeMs > 120_000) return;
      lines = JSON.parse(readTextSync(fd));
    } finally { closeSync(fd); }
    if (!Array.isArray(lines) || lines.length > 80 || !lines.every(line => typeof line === 'string')) return;
    return formatDetails(lines, width);
  } catch { return; } // Not published yet, or retired while reading.
}

export function formatDetails(lines: readonly string[], width: number): string[] {
  const rows = lines.filter(line => process.env.CODEX_HUD_HIDE_TITLES !== '1' || !/^(?:Thread|会话名)  /.test(line))
    .map(line => sanitizeTerminalText(line, true));
  const column = Math.min(Math.floor(width / 2), 25, Math.max(0, ...rows.map(row => visualLength(row.split('  ')[0]))));
  return rows.flatMap(row => {
    const offset = row.indexOf('  ');
    if (offset < 1) return wrapOverlayText(row, width);
    const key = row.slice(0, offset);
    const pad = ' '.repeat(Math.max(2, column - visualLength(key) + 2));
    const label = key + pad;
    if (visualLength(label) + 8 >= width) return wrapOverlayText(row, width).map(colors.dim);
    return wrapOverlayText(row.slice(offset + 2), width - visualLength(label))
      .map((part, i) => (i === 0 ? theme.dim(label) : ' '.repeat(visualLength(label))) + part);
  });
}
