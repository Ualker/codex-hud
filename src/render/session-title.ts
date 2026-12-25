import { sanitizeTerminalText, truncate, truncateStart, visualLength } from './colors.js';

/** Preserve both the task and a distinguishing suffix, including wide glyphs. */
export function fitSessionTitle(title: string, width: number): string {
  if (width <= 0) return '';
  if (visualLength(title) <= width) return title;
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
