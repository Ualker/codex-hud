import { footerSymbols } from '../utils/terminal-style.js';

// The native footer and the guarded 0.180 screen reader share this narrow
// vocabulary. Never infer a usable input prompt from the label alone.
export const contextLabel = 'CTX ';
export const usedLabel = contextLabel + '已用 ';
export const unknownPercent = (ascii: boolean) => ascii ? '-' : '—';
const plain = footerSymbols(true, false);
const rich = footerSymbols(false, true);
const track = new RegExp('^[' + rich.full + plain.full + plain.empty + ']+$');
const marks = [rich.model.trim(), rich.end, rich.divider];
const percentPattern = String.raw`(?:100|\d{1,2})%`;
const percentage = new RegExp('^' + percentPattern + '$');
// In a narrow split the renderer can fit just C38%, or put an exhausted
// allowance first. Only accept a complete row of one to three labeled values.
const metric = '(?:C(?:' + percentPattern + '|—|-)|(?:5h|7d) ' + percentPattern + ')';
const narrowUsage = new RegExp('^' + metric + '(?: ' + metric + '){0,2}$');

export function nativeUsageRow(row: string) {
  const value = row.trim();
  if (!value.startsWith(contextLabel)) return narrowUsage.test(value);
  const label = value.startsWith(usedLabel) ? usedLabel : contextLabel;
  const [first, next] = value.slice(label.length).split(/\s+/, 2);
  const percent = next && first.length > 1 && track.test(first) ? next : first;
  return percent === unknownPercent(true) || percent === unknownPercent(false) || percentage.test(percent);
}

export function hasRibbon(row: string) {
  return marks.some(mark => row.includes(mark));
}
