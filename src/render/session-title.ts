import { sanitizeTerminalText, segmentGraphemes, truncate, truncateStart, visualLength } from './colors.js';
import type { SessionOverviewItem } from '../types.js';

// Resolve names across the whole list so scrolling does not rename a
// checkout. Reveal at most one parent component, never an absolute path.
export function projectLabels(rows: readonly SessionOverviewItem[]): Map<string, string> {
  const paths = new Map<string, Set<string>>();
  for (const { projectName, cwd } of rows) {
    if (!projectName || !cwd) continue;
    const group = paths.get(projectName) ?? new Set<string>();
    group.add(cwd);
    paths.set(projectName, group);
  }
  const labels = new Map<string, string>();
  for (const [project, group] of paths) {
    if (group.size < 2) continue;
    const sorted = [...group].sort();
    const dirs = sorted.map(path => path.split('/').filter(Boolean).slice(0, -1));
    const depth = [1, 2].find(n => {
      const parents = dirs.map(parts => parts.at(-n));
      return parents.every(Boolean) && new Set(parents).size === dirs.length;
    });
    for (const [index, path] of sorted.entries()) {
      const name = depth && process.env.CODEX_HUD_HIDE_TITLES !== '1'
        ? dirs[index].at(-depth) + '/' + project : '#' + (index + 1) + ' ' + project;
      labels.set(path, sanitizeTerminalText(name));
    }
  }
  return labels;
}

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
  // For a clipped Chinese sentence, prefer the last complete clause over
  // dangling punctuation or a fragment of a parenthetical aside.
  if (/\p{Script=Han}/u.test(title) && /[，。；！？、（）]/u.test(body)) {
    const clause = /[，。；！？、（]\s*([^，。；！？、（）]+)[。！？）]*$/u.exec(body)?.[1];
    if (clause && visualLength(clause) >= 6 && !/[\w.-]{2}/.test(body.slice(0, body.indexOf(clause)))) {
      tail = '…' + clause;
    }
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
    // A short prefix can already distinguish "Task A" from "Task B".
    // Retain the noun before clipping both ends around a single letter.
    const heads = group.map(i => truncate(titles[i], width));
    if (new Set(heads).size === group.length) {
      for (const [j, i] of group.entries()) fitted[i] = heads[j];
      continue;
    }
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

/** Only condense recognisable requests. Keep the original, redacted prompt
 * on the session for search and inspection. */
function requestTitle(text: string): string {
  if (!/\p{Script=Han}/u.test(text)) return text;
  const task = text
    .replace(/^(?:(?:请|麻烦|劳烦|能否)?你?(?:帮我|帮忙)|(?:请|麻烦|劳烦)你?(?=全面|整体|仔细|review|审查|检查|分析|优化|修复|重构))\s*/iu, '')
    .replace(/[，,。！!\s]*(?:谢谢|感谢)你?[了啦]?[！!。]*$/u, '')
    .trim() || text;
  const action = /^(全面|整体|仔细)?\s*(review|审查|检查|分析|优化|修复|重构)\s*(?:一下|下)?\s*(?:这个|该)?\s*([\w.-]+)\s*(?:仓库|项目|文件|模块)(?:[，,。！!：:]\s*(.*))?$/iu.exec(task);
  if (!action) return task;
  const [, scope, verb, name, rest] = action;
  const heading = name + ' · ' + (scope ?? '') + (verb.toLowerCase() === 'review' ? '审查' : verb);
  if (!rest) return heading;
  // A generic follow-up adds no identifier. Keep explicit filenames,
  // error codes and constraints even when they follow a broad prompt.
  const generic = /^(?:看看|看一下|看下)?有哪些(?:能(?:够)?|可以)?(?:改进|优化)(?:的点|的地方|空间)?[！!？?。]*(?:[（(]比如[^#./\d]*[）)])?$/u;
  return generic.test(rest) ? heading : heading + ' · ' + rest;
}

/** Keep task/file identity instead of spending the heading on parent paths. */
export function compactSessionTitle(title: string | undefined, cwd?: string, label?: string): string {
  if (label) return sanitizeTerminalText(label);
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
  return requestTitle(clean.replace(/^[\s,，:：]+/, '').replace(/\s+/g, ' ').trim());
}
