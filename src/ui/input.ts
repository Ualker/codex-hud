import { StringDecoder } from 'node:string_decoder';
import { createMouseInputParser, type MouseIntent } from '../utils/mouse-input.js';
import { enableMouseReporting, headerControlAt, revealStatusHint, displayedOverviewRowAt } from '../render/index.js';
import { createPasteReader, type LineEditor } from './line-editor.js';

interface InputHandlers {
  wake(): void;
  editor(): LineEditor | undefined;
  edited(action: ReturnType<LineEditor['input']>): void;
  key(input: string): void;
  mouse(event: MouseIntent): void;
}

/** Decode terminal framing once, before dispatching any HUD commands. */
export function setupHudInput(handlers: InputHandlers): void {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') return;
  process.stdin.setRawMode(true);
  enableMouseReporting();
  const parseInput = createMouseInputParser((column, row) =>
    headerControlAt(column, row) ?? displayedOverviewRowAt(row) ?? null);
  const decoder = new StringDecoder('utf8');
  const input = createPasteReader(chunk => {
    const { mouse, keys } = parseInput(chunk);
    revealStatusHint();
    const editor = handlers.editor();
    if (editor) {
      if (keys) handlers.edited(editor.input(keys));
      return;
    }
    if (mouse.handled) handlers.mouse(mouse);

    // A PTY can deliver the opener, UTF-8 text and Enter in the same read.
    // Reject unknown escape sequences as a unit so their suffix is never a key.
    const start = keys.search(/[rR/]/);
    const commands = start < 0 ? keys : keys.slice(0, start + 1);
    const tokens = commands.match(/\u001b\[[ABIO]|[?acdtfgjkpriACDTFGJKPRI/0-5\r\n\u0003\u0014]/g) ?? [];
    if (tokens.join('') !== commands) return;
    for (const token of tokens) handlers.key(token);
    const opened = handlers.editor();
    if (opened && commands.length < keys.length) handlers.edited(opened.input(keys.slice(commands.length)));
  }, text => {
    const editor = handlers.editor();
    if (editor) {
      editor.paste(text);
      handlers.edited(undefined);
    }
  });
  let escapeTimer: NodeJS.Timeout | undefined;
  process.stdin.on('data', (data: Buffer) => {
    handlers.wake();
    if (escapeTimer) clearTimeout(escapeTimer);
    input.write(decoder.write(data));
    escapeTimer = setTimeout(() => {
      input.flushEscape();
      if (parseInput.flush() !== '\u001b') return;
      const editor = handlers.editor();
      if (editor) handlers.edited(editor.input('\u001b'));
      else handlers.key('\u001b');
    }, 80);
  });
}
