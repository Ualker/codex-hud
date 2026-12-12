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
  const edit = (editor: LineEditor, keys: string): void => {
    if (!keys) return;
    // A view switch cancels the draft. Trailing Enter belongs to the old
    // editor and must never activate a target in the newly painted view.
    if (/^[^\r\n\u0003\u001b]*\u0014/.test(keys)) handlers.key('\u0014');
    else handlers.edited(editor.input(keys));
  };
  const input = createPasteReader(chunk => {
    const { mouse, keys } = parseInput(chunk);
    revealStatusHint();
    const editor = handlers.editor();
    if (editor) {
      edit(editor, keys);
      return;
    }
    if (mouse.handled) handlers.mouse(mouse);

    // A PTY can deliver the opener, UTF-8 text and Enter in the same read.
    // Reject unknown escape sequences as a unit so their suffix is never a key.
    const start = keys.search(/[rR/]/);
    const commands = start < 0 ? keys : keys.slice(0, start + 1);
    const tokens = commands.match(/\u001b\[[ABIO]|[?acdtfgjkprimnuACDTFGJKPRIMNU/0-5\r\n\u0003\u0014]/g) ?? [];
    if (tokens.join('') !== commands) return;
    let switched = mouse.handled;
    for (const token of tokens) {
      if (switched && (token === '\r' || token === '\n')) continue;
      handlers.key(token);
      if (/^[?afgium0-5\u0014\r\n]$/i.test(token)) switched = true;
    }
    const opened = handlers.editor();
    if (opened) edit(opened, keys.slice(commands.length));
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
