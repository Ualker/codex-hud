import { sanitizeTerminalText, segmentGraphemes } from '../render/colors.js';

const MAX_EDITOR_GRAPHEMES = 80;
const PASTE_TIMEOUT_MS = 5000;

/** Share the same character and storage limits with saved labels. */
export function editorGraphemes(text: string): string[] {
  const parts = segmentGraphemes(text).slice(0, MAX_EDITOR_GRAPHEMES);
  let bytes = 0;
  for (let i = 0; i < parts.length; i++) {
    bytes += Buffer.byteLength(parts[i]);
    if (bytes > 4096) return parts.slice(0, i);
  }
  return parts;
}

/** Terminals may split either paste delimiter across reads. Dispatch in input
 * order so an r immediately before a paste already owns the pasted text. */
export function createPasteReader(onKeys: (keys: string) => void, onPaste: (text: string) => void) {
  let prefix = '';
  let pasted: string | undefined;
  let pasteTimer: NodeJS.Timeout | undefined;
  const clearPasteTimer = () => {
    if (pasteTimer) {
      clearTimeout(pasteTimer);
      pasteTimer = undefined;
    }
  };
  const armPasteTimer = () => {
    clearPasteTimer();
    pasteTimer = setTimeout(() => {
      pasteTimer = undefined;
      if (pasted !== undefined) {
        const recovered = pasted;
        pasted = undefined;
        prefix = '';
        if (recovered) onPaste(recovered);
      }
    }, PASTE_TIMEOUT_MS);
    pasteTimer.unref();
  };
  const write = (chunk: string): void => {
    let input = prefix + chunk;
    prefix = '';
    while (input) {
      const marker = pasted === undefined ? '\x1b[200~' : '\x1b[201~';
      const end = input.indexOf(marker);
      let text = end < 0 ? input : input.slice(0, end);
      if (end < 0) {
        const escape = text.lastIndexOf('\x1b');
        if (escape >= 0 && marker.startsWith(text.slice(escape))) {
          prefix = text.slice(escape);
          text = text.slice(0, escape);
        }
      }
      if (pasted === undefined) {
        if (text) onKeys(text);
        if (end >= 0) {
          pasted = '';
          armPasteTimer();
        }
      } else {
        // Never allow an unterminated bracketed paste to trap Ctrl+C.
        const ctrlC = text.indexOf('\x03');
        if (ctrlC >= 0) {
          clearPasteTimer();
          pasted = undefined;
          prefix = '';
          onKeys('\x03');
          return;
        }
        pasted += text.slice(0, 4096 - pasted.length);
        if (end >= 0) {
          clearPasteTimer();
          onPaste(pasted);
          pasted = undefined;
        } else {
          armPasteTimer();
        }
      }
      input = end < 0 ? '' : input.slice(end + marker.length);
    }
  };
  const flushEscape = (): void => {
    if (pasted === undefined && prefix) {
      const pending = prefix;
      prefix = '';
      onKeys(pending);
    }
  };
  return { write, flushEscape };
}

export type LineEditorAction = 'save' | 'cancel' | 'shutdown' | 'switch' | undefined;

/** Inline editor with cursor navigation, word deletion, and safe escape handling. */
export class LineEditor {
  private pending = '';
  private graphemes: string[];
  private cursorIndex: number;

  // Navigation stays in the draft. Only a terminal action such as Enter
  // consumes the rest of a read, so it cannot activate a different view.
  constructor(value: string, private readonly navigate?: (delta: -1 | 1) => void) {
    this.graphemes = editorGraphemes(value);
    this.cursorIndex = this.graphemes.length;
  }

  get value(): string {
    return this.graphemes.join('');
  }

  set value(next: string) {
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

  input(chunk: string): LineEditorAction {
    let input = this.pending + chunk;
    this.pending = '';
    while (input) {
      if (input.startsWith('\x1b[')) {
        const sequence = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(input);
        if (!sequence) { this.pending = input.slice(0, 64); return; }
        const code = sequence[0];
        input = input.slice(code.length);
        if (code === '\x1b[D') { this.cursorIndex = Math.max(0, this.cursorIndex - 1); continue; }
        if (code === '\x1b[C') { this.cursorIndex = Math.min(this.graphemes.length, this.cursorIndex + 1); continue; }
        if (code === '\x1b[A') { this.navigate?.(-1); continue; }
        if (code === '\x1b[B') { this.navigate?.(1); continue; }
        if (code === '\x1b[H' || code === '\x1b[1~') { this.cursorIndex = 0; continue; }
        if (code === '\x1b[F' || code === '\x1b[4~') { this.cursorIndex = this.graphemes.length; continue; }
        if (code === '\x1b[3~') {
          if (this.cursorIndex < this.graphemes.length) this.graphemes.splice(this.cursorIndex, 1);
          continue;
        }
        continue;
      }
      // SS3 sequences (application-mode arrows, Home/End on many terminals).
      if (input.startsWith('\x1bO')) {
        if (input.length < 3) { this.pending = input; return; }
        const key = input[2];
        input = input.slice(3);
        if (key === 'D') { this.cursorIndex = Math.max(0, this.cursorIndex - 1); continue; }
        if (key === 'C') { this.cursorIndex = Math.min(this.graphemes.length, this.cursorIndex + 1); continue; }
        if (key === 'A') { this.navigate?.(-1); continue; }
        if (key === 'B') { this.navigate?.(1); continue; }
        if (key === 'H') { this.cursorIndex = 0; continue; }
        if (key === 'F') { this.cursorIndex = this.graphemes.length; continue; }
        continue;
      }
      // Alt/Option chords (ESC + key) must never trigger Esc cancel.
      if (input[0] === '\x1b' && input.length >= 2) {
        const next = input[1];
        input = input.slice(2);
        if (next === '\x7f' || next === '\b') {
          this.deleteWordBack();
        } else if (next === 'b' || next === 'B') {
          this.moveWordLeft();
        } else if (next === 'f' || next === 'F') {
          this.moveWordRight();
        }
        continue;
      }
      const character = String.fromCodePoint(input.codePointAt(0)!);
      input = input.slice(character.length);
      if (character === '\x03') return 'shutdown';
      if (character === '\x14') return 'switch';
      if (character === '\x1b') return 'cancel';
      if (character === '\r' || character === '\n') return 'save';
      if (character === '\x01') { this.cursorIndex = 0; continue; }
      if (character === '\x05') { this.cursorIndex = this.graphemes.length; continue; }
      if (character === '\x0b') { this.graphemes.splice(this.cursorIndex); continue; }
      if (character === '\x0e') { this.navigate?.(1); continue; }
      if (character === '\x10') { this.navigate?.(-1); continue; }
      if (character === '\x17') { this.deleteWordBack(); continue; }
      if (character === '\x15') {
        this.graphemes = [];
        this.cursorIndex = 0;
      } else if (character === '\x7f' || character === '\b') {
        if (this.cursorIndex > 0) {
          this.graphemes.splice(this.cursorIndex - 1, 1);
          this.cursorIndex--;
        }
      } else if (!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(character)) {
        this.insert(character);
      }
    }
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
    const mergedBefore = segmentGraphemes(before + text);
    const mergedAll = editorGraphemes(before + text + after);
    this.graphemes = mergedAll;
    this.cursorIndex = Math.min(mergedBefore.length, this.graphemes.length);
  }
}
