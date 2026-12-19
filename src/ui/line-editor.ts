import { sanitizeTerminalText } from '../render/colors.js';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Terminals may split either paste delimiter across reads. Dispatch in input
 * order so an r immediately before a paste already owns the pasted text. */
export function createPasteReader(onKeys: (keys: string) => void, onPaste: (text: string) => void) {
  let prefix = '';
  let pasted: string | undefined;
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
        if (end >= 0) pasted = '';
      } else {
        pasted += text.slice(0, 4096 - pasted.length);
        if (end >= 0) {
          onPaste(pasted);
          pasted = undefined;
        }
      }
      input = end < 0 ? '' : input.slice(end + marker.length);
    }
  };
  const flushEscape = (): void => {
    if (pasted === undefined && prefix === '\x1b') {
      prefix = '';
      onKeys('\x1b');
    }
  };
  return { write, flushEscape };
}

/** A small end-of-line editor. Paste is text, never a HUD command. */
export class LineEditor {
  private pending = '';

  constructor(public value: string) {}

  paste(text: string): void {
    this.append(sanitizeTerminalText(text, true));
  }

  input(chunk: string): 'save' | 'cancel' | 'shutdown' | 'switch' | undefined {
    let input = this.pending + chunk;
    this.pending = '';
    while (input) {
      if (input.startsWith('\x1b[')) {
        const sequence = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(input);
        if (!sequence) { this.pending = input.slice(0, 64); return; }
        input = input.slice(sequence[0].length);
        continue;
      }
      const character = String.fromCodePoint(input.codePointAt(0)!);
      input = input.slice(character.length);
      if (character === '\x03') return 'shutdown';
      if (character === '\x14') return 'switch';
      if (character === '\x1b') return 'cancel';
      if (character === '\r' || character === '\n') return 'save';
      if (character === '\x15') this.value = '';
      else if (character === '\x7f' || character === '\b') {
        const parts = [...segmenter.segment(this.value)];
        this.value = parts.slice(0, -1).map(part => part.segment).join('');
      } else if (!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(character)) {
        this.append(character);
      }
    }
  }

  private append(text: string): void {
    this.value = Array.from(this.value + text).slice(0, 80).join('');
  }
}
