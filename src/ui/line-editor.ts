import { sanitizeTerminalText, segmentGraphemes } from '../render/colors.js';

const MAX_EDITOR_GRAPHEMES = 80;
const MAX_EDITOR_BYTES = 4096;

/** Share the same character and storage limits with saved labels. */
export function editorGraphemes(text: string): string[] {
  const parts = segmentGraphemes(text).slice(0, MAX_EDITOR_GRAPHEMES);
  let bytes = 0;
  for (let i = 0; i < parts.length; i++) {
    bytes += Buffer.byteLength(parts[i]);
    if (bytes > MAX_EDITOR_BYTES) return parts.slice(0, i);
  }
  return parts;
}

export type LineEditorAction = 'save' | 'cancel' | 'shutdown' | 'switch' | undefined;

/** Inline editor with cursor navigation, word deletion, and safe escape handling. */
export class LineEditor {
  private graphemes: string[];
  private cursorIndex: number;
  limited = false;

  constructor(value: string, private readonly navigate?: (delta: -1 | 1) => void) {
    this.graphemes = editorGraphemes(value);
    this.cursorIndex = this.graphemes.length;
  }

  get value(): string {
    return this.graphemes.join('');
  }

  set value(next: string) {
    this.limited = false;
    this.graphemes = editorGraphemes(next);
    this.cursorIndex = this.graphemes.length;
  }

  /** Cursor offset in grapheme units (0..graphemes.length). */
  get cursor(): number {
    return this.cursorIndex;
  }

  paste(text: string): void {
    this.insert(sanitizeTerminalText(text, true));
  }

  /** Receive one decoded key or a contiguous run of printable text. */
  input(key: string): LineEditorAction {
    this.limited = false;
    switch (key) {
      case '\x03': return 'shutdown';
      case '\x14': return 'switch';
      case '\x1b': return 'cancel';
      case '\r': case '\n': return 'save';
      case '\x1b[D': case '\x1bOD': this.cursorIndex = Math.max(0, this.cursorIndex - 1); return;
      case '\x1b[C': case '\x1bOC': this.cursorIndex = Math.min(this.graphemes.length, this.cursorIndex + 1); return;
      case '\x1b[A': case '\x1bOA': case '\x10': this.navigate?.(-1); return;
      case '\x1b[B': case '\x1bOB': case '\x0e': this.navigate?.(1); return;
      case '\x1b[H': case '\x1bOH': case '\x1b[1~': case '\x01': this.cursorIndex = 0; return;
      case '\x1b[F': case '\x1bOF': case '\x1b[4~': case '\x05': this.cursorIndex = this.graphemes.length; return;
      case '\x1b[3~': this.graphemes.splice(this.cursorIndex, 1); return;
      case '\x1b\x7f': case '\x1b\b': case '\x17': this.deleteWordBack(); return;
      case '\x1bb': case '\x1bB': this.moveWordLeft(); return;
      case '\x1bf': case '\x1bF': this.moveWordRight(); return;
      case '\x0b': this.graphemes.splice(this.cursorIndex); return;
      case '\x15': this.graphemes = []; this.cursorIndex = 0; return;
      case '\x7f': case '\b':
        if (this.cursorIndex > 0) this.graphemes.splice(--this.cursorIndex, 1);
        return;
    }
    if (!key.startsWith('\x1b')) this.insert(key.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ''));
  }

  private deleteWordBack(): void {
    let i = this.cursorIndex;
    while (i > 0 && /^\s$/.test(this.graphemes[i - 1])) i--;
    while (i > 0 && !/^\s$/.test(this.graphemes[i - 1])) i--;
    this.graphemes.splice(i, this.cursorIndex - i);
    this.cursorIndex = i;
  }

  private moveWordLeft(): void {
    let i = this.cursorIndex;
    while (i > 0 && /^\s$/.test(this.graphemes[i - 1])) i--;
    while (i > 0 && !/^\s$/.test(this.graphemes[i - 1])) i--;
    this.cursorIndex = i;
  }

  private moveWordRight(): void {
    let i = this.cursorIndex;
    while (i < this.graphemes.length && /^\s$/.test(this.graphemes[i])) i++;
    while (i < this.graphemes.length && !/^\s$/.test(this.graphemes[i])) i++;
    this.cursorIndex = i;
  }

  private insert(text: string): void {
    if (!text) return;
    const before = this.graphemes.slice(0, this.cursorIndex).join('');
    const after = this.graphemes.slice(this.cursorIndex).join('');
    // Bound only the inserted text. Truncating the merged value destroys
    // the original suffix when pasting at Home or editing in the middle.
    const budget = MAX_EDITOR_BYTES - Buffer.byteLength(before + after);
    let inserted = '';
    for (const part of segmentGraphemes(text)) {
      const next = inserted + part;
      if (Buffer.byteLength(next) > budget ||
          segmentGraphemes(before + next + after).length > MAX_EDITOR_GRAPHEMES) break;
      inserted = next;
    }
    this.limited = inserted !== text;
    if (!inserted) return;
    this.graphemes = segmentGraphemes(before + inserted + after);
    this.cursorIndex = Math.min(segmentGraphemes(before + inserted).length, this.graphemes.length);
  }
}
