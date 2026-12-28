import { text } from './locale.js';
import { colors, icons, sanitizeTerminalText, theme, truncate, truncateAnsi, visualLength } from './colors.js';

/** Keep room for the task or a permission badge on very narrow terminals. */
export function compactHeaderControls(width: number): string {
  if (width >= 25) return '[view] [?]';
  return width >= 14 ? '[view]' : '';
}

export function headingContentWidth(width: number, reserved = 0): number {
  const controls = compactHeaderControls(width);
  return Math.max(1, width - Math.min(reserved, controls ? controls.length + 1 : 0));
}

/** Prefer a complete short action over a clipped setting or a trailing hint. */
export function fitNotice(notice: string, width: number, short?: string): string {
  if (visualLength(notice) <= width) return notice;
  return truncateAnsi(short ?? notice.split(/ [·|] /)[0], width);
}

/** A rebuilt checkout only affects the running pane after a reload. */
export function renderBuildNotice(updated: boolean | undefined, width: number): string | null {
  if (!updated) return null;
  const message = text(`HUD updated on disk${icons.separator}codex-hud --reload`, `HUD 已更新${icons.separator}codex-hud --reload`);
  const short = text(`Updated${icons.separator}codex-hud --reload`, `已更新${icons.separator}codex-hud --reload`);
  return colors.dim(truncateAnsi(width >= visualLength(message) ? message : width >= visualLength(short) ? short : 'codex-hud --reload', width));
}

const hiddenRowsLabel = (hidden: number, width: number) =>
  width < 32 ? `+${hidden}` : `+${hidden} ${text('hidden', '已隐藏')}`;

export function hiddenRowContentWidth(hidden: number, width: number): number {
  const sepWidth = width < 44 ? 1 : 3;
  return Math.max(0, width - visualLength(hiddenRowsLabel(hidden, width)) - sepWidth);
}

export function markHiddenRows(line: string, hidden: number, width: number): string {
  const indicator = colors.dim(hiddenRowsLabel(hidden, width));
  const available = hiddenRowContentWidth(hidden, width);
  const divider = width < 44 ? ' ' : colors.dim(icons.separator);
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
    row += cells <= width ? glyph : icons.ellipsis;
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
  options: { panel?: boolean; inlineNavigation?: boolean; context?: string; focusRow?: number; shortTitle?: string } = {}
): string[] {
  const height = Math.max(1, Math.min(options.panel ? 200 : 12, Number.isFinite(maxLines) ? maxLines : 5));
  const footer = !options.panel && height >= 3 && !options.inlineNavigation;
  const pageSize = Math.max(1, height - 1 - Number(footer));
  const pages = Math.max(1, Math.ceil(content.length / pageSize));
  const firstPage = Math.floor((options.focusRow ?? 0) / pageSize);
  const page = (((firstPage + pageNumber) % pages) + pages) % pages;
  const body = content.slice(page * pageSize, (page + 1) * pageSize);
  if (height === 1) {
    const line = body[0] ?? '';
    const hint = `${icons.separator}${page + 1}/${pages} j/k`;
    if (visualLength(line) + hint.length <= width) return [line + theme.dim(hint)];
    return [visualLength(line) + 4 <= width ? line + theme.dim(' j/k') : truncateAnsi(line, width)];
  }
  // Only the heading shares its width with the permanent view/help controls.
  const headingWidth = options.panel ? width : headingContentWidth(width, compactHeaderControls(width).length + 1);
  const position = options.panel && pages === 1 ? '' : `${page + 1}/${pages}`;
  const titleRoom = headingWidth - (!footer && pages > 1 ? ' j/k'.length : 0);
  const label = options.shortTitle && visualLength(title + ' ' + position) > titleRoom ? options.shortTitle : title;
  const heading = !position ? label : visualLength(label + ' ' + position) <= titleRoom ? label + ' ' + position : position;
  const paging = !footer && pages > 1 ? text(`${icons.separator}j/k or wheel: pages`, `${icons.separator}j/k 或滚轮翻页`) : '';
  const closeAction = text('close', '关闭');
  const close = footer ? `${icons.separator}${closeKey} ${closeAction}` : `${icons.separator}${closeKey} / Esc: ${closeAction}`;
  const hints = [
    (options.context ? icons.separator + options.context : '') + paging + close,
    paging + close,
    (paging ? `${icons.separator}j/k` : '') + `${icons.separator}${closeKey} ${closeAction}`,
    paging ? ' j/k' : `${icons.separator}${closeKey}`,
  ];
  const hint = !options.panel && hints.find(text => visualLength(heading + text) <= headingWidth);
  const footerText = [
    text(`j/k or wheel: pages${icons.separator}Esc close`, `j/k 或滚轮翻页${icons.separator}Esc 关闭`),
    text(`j/k pages${icons.separator}Esc close`, `j/k 翻页${icons.separator}Esc 关闭`),
    `j/k${icons.separator}Esc`,
  ].find(line => visualLength(line) <= width) ?? 'j/k';
  const rows = [
    theme.info(truncate(heading, headingWidth)) + (hint ? theme.dim(hint) : ''),
    ...body,
    ...(footer ? [theme.dim(footerText)] : []),
  ];
  return rows.map(line => truncateAnsi(line, width));
}
