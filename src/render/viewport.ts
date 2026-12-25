import { colors, sanitizeTerminalText, theme, truncate, truncateAnsi, visualLength } from './colors.js';

/** Keep room for the task or a permission badge on very narrow terminals. */
export function compactHeaderControls(width: number): string {
  if (width >= 25) return '[view] [?]';
  return width >= 14 ? '[view]' : '';
}

export function headingContentWidth(width: number, reserved = 0): number {
  const controls = compactHeaderControls(width);
  return Math.max(1, width - Math.min(reserved, controls ? controls.length + 1 : 0));
}

/** A rebuilt checkout only affects the running pane after a reload. */
export function renderBuildNotice(updated: boolean | undefined, width: number): string | null {
  if (!updated) return null;
  const message = 'HUD updated on disk · codex-hud --reload';
  const short = 'Updated · codex-hud --reload';
  return colors.dim(truncateAnsi(width >= message.length ? message : width >= short.length ? short : 'codex-hud --reload', width));
}

const hiddenRowsLabel = (hidden: number, width: number) =>
  width < 32 ? `+${hidden}` : `+${hidden} hidden`;

export function hiddenRowContentWidth(hidden: number, width: number): number {
  const sepWidth = width < 44 ? 1 : 3;
  return Math.max(0, width - hiddenRowsLabel(hidden, width).length - sepWidth);
}

export function markHiddenRows(line: string, hidden: number, width: number): string {
  const indicator = colors.dim(hiddenRowsLabel(hidden, width));
  const available = hiddenRowContentWidth(hidden, width);
  const divider = width < 44 ? ' ' : colors.dim(' · ');
  return available > 0
    ? `${truncateAnsi(line, available)}${divider}${indicator}`
    : truncateAnsi(indicator, width);
}

const graphemes = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/** Split unstyled text in one pass, preferring word boundaries without dropping whitespace. */
export function wrapOverlayText(text: string, width: number): string[] {
  const safe = sanitizeTerminalText(text, true);
  if (!safe || width < 1) return [];
  if (safe.length <= width && visualLength(safe) <= width) return [safe];
  const rows: string[] = [];
  let row = '';
  let used = 0;
  let breakIndex = -1;
  let breakWidth = 0;
  for (const part of graphemes?.segment(safe) ?? safe) {
    const glyph = typeof part === 'string' ? part : part.segment;
    const cells = visualLength(glyph);
    if (row && used + cells > width) {
      if (breakIndex > 0 && breakWidth >= Math.floor(width * 0.4)) {
        rows.push(row.slice(0, breakIndex));
        const rest = row.slice(breakIndex);
        row = rest;
        used = visualLength(rest);
        breakIndex = -1;
        breakWidth = 0;
      } else {
        rows.push(row);
        row = '';
        used = 0;
        breakIndex = -1;
        breakWidth = 0;
      }
    }
    row += cells <= width ? glyph : '…';
    used += Math.min(width, cells);
    if (glyph === ' ') {
      breakIndex = row.length;
      breakWidth = used;
    }
  }
  if (row) rows.push(row);
  return rows;
}

/** At one or two rows the body has priority over the heading and footer. */
export function renderPagedRows(
  title: string, closeKey: string, content: string[], pageNumber: number, width: number, maxLines: number,
  options: { inlineNavigation?: boolean; context?: string } = {}
): string[] {
  const height = Math.max(1, Math.min(12, Number.isFinite(maxLines) ? maxLines : 5));
  const footer = height >= 3 && !options.inlineNavigation;
  const pageSize = Math.max(1, height - 1 - Number(footer));
  const pages = Math.max(1, Math.ceil(content.length / pageSize));
  const page = ((pageNumber % pages) + pages) % pages;
  const body = content.slice(page * pageSize, (page + 1) * pageSize);
  if (height === 1) {
    const line = body[0] ?? '';
    const hint = ` · ${page + 1}/${pages} j/k`;
    if (visualLength(line) + hint.length <= width) return [line + theme.dim(hint)];
    return [visualLength(line) + 4 <= width ? line + theme.dim(' j/k') : truncateAnsi(line, width)];
  }
  // Only the heading shares its width with the permanent view/help controls.
  const headingWidth = headingContentWidth(width, compactHeaderControls(width).length + 1);
  const heading = `${title} ${page + 1}/${pages}`;
  const paging = !footer && pages > 1 ? ' · j/k or wheel: pages' : '';
  const close = footer ? ` · ${closeKey} close` : ` · ${closeKey} / Esc: close`;
  const hints = [
    (options.context ? ' · ' + options.context : '') + paging + close,
    paging + close,
    (paging ? ' · j/k' : '') + ` · ${closeKey} close`,
    paging ? ' j/k' : ` · ${closeKey}`,
  ];
  const hint = hints.find(text => visualLength(heading + text) <= headingWidth);
  const rows = [
    theme.info(truncate(heading, headingWidth)) + (hint ? theme.dim(hint) : ''),
    ...body,
    ...(footer ? [theme.dim('j/k or wheel: pages · Esc close')] : []),
  ];
  return rows.map(line => truncateAnsi(line, width));
}
