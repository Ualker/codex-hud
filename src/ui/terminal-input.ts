const ESC = '\x1b';
const PASTE_END = '\x1b[201~';
const PASTE_TIMEOUT_MS = 5000;
const MAX_ESCAPE = 64;
const MAX_TEXT = 4096;

/** One stream decoder for command keys, editor keys, SGR mouse and bracketed
 * paste. It owns all partial input. The receiving view can change after
 * every token, including in the middle of one terminal read. */
export function createTerminalReader(onKey: (key: string) => void, onPaste: (text: string) => void) {
  let escape = '';
  let oversized = false;
  let stringControl = false;
  let lastCR = false;
  let pasted: string | undefined;
  let delimiter = '';
  let pasteTimer: NodeJS.Timeout | undefined;

  function endPaste(cancel = false): void {
    if (pasteTimer) clearTimeout(pasteTimer);
    pasteTimer = undefined;
    const text = pasted;
    pasted = undefined;
    delimiter = '';
    if (!cancel && text) onPaste(text);
  }

  function flush(): void {
    const single = escape === ESC && !stringControl;
    escape = '';
    oversized = stringControl = false;
    if (single) onKey(ESC);
  }

  function write(chunk: string): void {
    let text = '';
    const emitText = () => {
      if (text) onKey(text);
      text = '';
    };
    for (const c of chunk) {
      if (pasted !== undefined) {
        // Ctrl+C must escape even an unterminated bracketed paste.
        if (c === '\x03') { endPaste(true); onKey(c); return; }
        if (c === PASTE_END[delimiter.length]) {
          delimiter += c;
          if (delimiter === PASTE_END) endPaste();
          continue;
        }
        if (pasted.length < MAX_TEXT) pasted += delimiter.slice(0, MAX_TEXT - pasted.length);
        delimiter = c === ESC ? c : '';
        if (!delimiter && pasted.length + c.length <= MAX_TEXT) pasted += c;
        continue;
      }
      const crlf = lastCR && c === '\n';
      lastCR = c === '\r';
      if (crlf) continue;
      if (stringControl && c !== '\x03' && c !== '\x14') {
        // OSC, DCS, APC and PM payloads cannot become HUD commands.
        if (c === '\x07' || (escape === ESC && c === '\\')) stringControl = false;
        escape = c === ESC ? ESC : '';
        continue;
      }
      const altBackspace = escape === ESC && (c === '\b' || c === '\x7f');
      if ((c < ' ' || c === '\x7f') && !altBackspace) {
        emitText();
        // A control byte interrupts a malformed CSI. In particular Ctrl+C,
        // Ctrl+T or a new Escape must never get trapped behind its prefix.
        escape = c === ESC ? ESC : '';
        oversized = stringControl = false;
        if (c !== ESC) onKey(c);
        continue;
      }
      if (!escape) {
        if (text.length + c.length > MAX_TEXT) emitText();
        text += c;
        continue;
      }
      if (escape === ESC) {
        if (c === '[' || c === 'O') { escape += c; continue; }
        escape = '';
        if (']P^_X'.includes(c)) stringControl = true;
        else onKey(ESC + c);
        continue;
      }
      // CSI/SS3 parameter and intermediate bytes end at the first final
      // byte. Keep discarding a long sequence without growing the buffer.
      if (c >= ' ' && c <= '?') {
        if (escape.length < MAX_ESCAPE) escape += c;
        else oversized = true;
        continue;
      }
      const token = escape + c;
      const valid = !oversized && c >= '@' && c <= '~';
      escape = '';
      oversized = false;
      if (!valid) continue;
      if (token === '\x1b[200~') pasted = '';
      else onKey(token);
    }
    emitText();
    if (pasted !== undefined) {
      if (pasteTimer) clearTimeout(pasteTimer);
      pasteTimer = setTimeout(endPaste, PASTE_TIMEOUT_MS);
      pasteTimer.unref();
    }
  }

  return { write, flush, dispose: () => endPaste(true) };
}
