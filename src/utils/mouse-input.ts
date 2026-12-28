import type { PanelTab } from '../render/panel-chrome.js';
/** One complete SGR mouse report from the terminal decoder. */
export type MouseControl = 'view' | 'help' | 'close' | PanelTab | { historyIndex: number } |
  { id: string; tmuxSession?: string; tmuxPane?: string };
type HitTest = (column: number, row: number) => MouseControl | null;

export interface MouseIntent {
  /** The control or row that was actually painted at the pressed location. */
  click: MouseControl | null;
  /** 1 wheel down, -1 wheel up, 0 none. */
  wheel: 0 | 1 | -1;
}

export function interpretMouseInput(token: string, hitTest: HitTest): MouseIntent | undefined {
  const match = /^\x1b\[<(\d+);(\d+);(\d+)M$/.exec(token);
  if (!match) return;
  const button = Number(match[1]);
  if (button >= 128 || button & 32) return; // unsupported button or motion
  // Ignore Shift, Alt and Ctrl modifiers. Releases use lowercase m.
  const code = button & (64 | 3);
  if (code === 64 || code === 65) return { click: null, wheel: code === 64 ? -1 : 1 };
  if (code === 0) {
    const click = hitTest(Number(match[2]), Number(match[3]));
    if (click) return { click, wheel: 0 };
  }
}
