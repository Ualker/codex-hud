import { visualLength, type TerminalStyle } from '../render/colors.js';
import { isChinese } from '../render/locale.js';
import { footerSymbols } from '../utils/terminal-style.js';

export const ribbon = { ink: '#111522', model: '#C6ACFF', project: '#8BC9FF', branch: '#64E4E0',
  active: '#94F1B0', ready: '#B5E6D8', waiting: '#FFC581' };
const dark = { muted: '#A2AEC3', track: '#464F63', ctx: '#64E4E0', short: '#94F1B0', week: '#C6ACFF',
  accent: '#8BC9FF', warn: '#FFC581', danger: '#FF8C91' };
const light = { muted: '#526078', track: '#8191A4', ctx: '#006D73', short: '#12693E', week: '#6844A6',
  accent: '#235BA3', warn: '#965200', danger: '#B52037' };

export interface Cell { value: string; color?: string; background?: string; bold?: boolean }
export type Line = Cell[];
export const cell = (value: string, color?: string, bold = false): Cell => ({ value, color, bold });
export const width = (line: Line) => line.reduce((n, c) => n + visualLength(c.value), 0);

export function appearance(style: TerminalStyle) {
  const palette = style.light ? light : dark;
  const custom = style.color && !style.highContrast ? style.colors : undefined;
  const ascii = style.ascii || !style.color;
  const nerd = !ascii && style.nerd === true;
  return { ...palette, color: style.color, ascii, nerd, symbols: footerSymbols(ascii, nerd, style.highContrast || style.light),
    accent: custom?.accent ?? palette.accent, ctx: custom?.ctx ?? palette.ctx,
    short: custom?.['5h'] ?? palette.short, week: custom?.['7d'] ?? palette.week,
    track: style.highContrast ? palette.muted : palette.track,
    muted: style.highContrast ? undefined : palette.muted, zh: style.chinese ?? isChinese };
}
export type Style = ReturnType<typeof appearance>;

export class Row {
  room: number;
  constructor(readonly cells: Line, columns: number) { this.room = columns - width(cells); }

  append(cells: Line, align: 'left' | 'right' = 'left', minGap = 2): boolean {
    const length = width(cells);
    const gap = this.cells.length ? minGap : 0;
    if (!cells.length || length + gap > this.room) return false;
    const space = align === 'right' ? this.room - length : gap;
    if (space) this.cells.push(cell(' '.repeat(space)));
    this.cells.push(...cells);
    this.room -= length + space;
    return true;
  }
}
