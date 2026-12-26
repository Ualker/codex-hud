import { sanitizeTerminalText, segmentGraphemes, truncate, truncateStart, visualLength } from './colors.js';

/** Preserve both the task and a distinguishing suffix, including wide glyphs. */
export function fitSessionTitle(title: string, width: number): string {
  if (width <= 0) return '';
  if (visualLength(title) <= width) return title;
  // A project or file name often sits between two boilerplate phrases.
  // Keep that identifier whole before spending the budget on both ends.
  const token = /\b[\w]+(?:[.-][\w]+)+\b/.exec(title);
  if (token && token.index > 0 && token.index + token[0].length < title.length) {
    const before = title.slice(0, token.index);
    const after = title.slice(token.index + token[0].length);
    const spare = width - token[0].length;
    if (visualLength(before) > Math.floor(width * 0.65) || spare < visualLength(before) + 4) {
      if (spare < 2) return truncate(token[0], width);
      const left = Math.min(visualLength(before), Math.ceil(spare * 0.6));
      return truncateStart(before, left) + token[0] + truncate(after, spare - left);
    }
  }
  if (width < 8) return truncate(title, width);
  let head = truncate(title, Math.floor(width * 0.65), '');
  // Keep a filename intact when finishing it still leaves a useful suffix.
  if (/[\w.-]$/.test(head)) {
    const rest = title.slice(head.length).match(/^[\w.-]+/)?.[0];
    if (rest && visualLength(head) + rest.length <= width - 4) head += rest;
  }
  const tailBudget = width - visualLength(head);
  let tail = truncateStart(title, tailBudget);
  // Avoid awkward mid-word tails like `…ontrols` when starting on a word boundary fits.
  const body = tail.startsWith('…') ? tail.slice(1) : tail;
  const wordStart = body.search(/(?<=\s)\S/);
  if (wordStart > 0 && wordStart <= Math.floor(body.length * 0.45)) {
    const aligned = '…' + body.slice(wordStart);
    if (visualLength(aligned) >= 4) tail = aligned;
  }
  return head + tail;
}

/** Only compare titles that actually collide after clipping. An ellipsis
 * stands for the shared introduction, never for the distinguishing word. */
export function fitOverviewTitles(titles: string[], width: number): string[] {
  const fitted = titles.map(title => fitSessionTitle(title, width));
  const groups = new Map<string, number[]>();
  fitted.forEach((label, i) => {
    if (!label.includes('…')) return;
    const group = groups.get(label) ?? [];
    group.push(i);
    groups.set(label, group);
  });
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const parts = group.map(i => segmentGraphemes(titles[i]));
    let common = 0;
    while (parts[0][common] && parts.every(row => row[common] === parts[0][common])) common++;
    if (!common || parts.every(row => row.length === common)) continue;
    const prefix = width >= 4 ? '…' : '';
    for (const [j, i] of group.entries()) {
      const rest = parts[j].slice(common).join('');
      if (rest) fitted[i] = prefix + truncate(rest, width - prefix.length);
    }
  }
  return fitted;
}

/** Keep task/file identity instead of spending the heading on parent paths. */
export function compactSessionTitle(title: string | undefined, cwd?: string): string {
  if (!title) return '';
  const directory = sanitizeTerminalText(cwd ?? '').replace(/\/+$/, '');
  let clean = sanitizeTerminalText(title);

  // Handle a quoted path (including spaces), then ordinary Unix paths.
  // A slash following ':' or '/' belongs to a URL and is left alone.
  const shorten = (value: string): string => {
    const normalized = value.replace(/\/+$/, '');
    if (directory && normalized === directory) return '';
    return normalized.slice(normalized.lastIndexOf('/') + 1);
  };
  clean = clean.replace(/(["'])(\/[^"'\n]+|~\/[^"'\n]+)\1/g,
    (_match, _quote: string, value: string) => shorten(value));
  clean = clean.replace(/(?<![\w/:])(?:~\/|\/)[^\s"'`<>，。；：！？、,;:!?()[\]{}]+/gu,
    (value) => shorten(value));
  return clean.replace(/^[\s,，:：]+/, '').replace(/\s+/g, ' ').trim();
}
