import { StringDecoder } from 'node:string_decoder';
import { createMouseInputParser, type MouseIntent } from '../utils/mouse-input.js';
import { enableMouseReporting, headerControlAt, isHeaderHintAt, revealStatusHint, displayedOverviewRowAt } from '../render/index.js';
import { createPasteReader, type LineEditor, type LineEditorAction } from './line-editor.js';

interface InputHandlers {
  wake(): void;
  editor(): LineEditor | undefined;
  edited(action: Exclude<LineEditorAction, 'switch'>): void;
  key(input: string): void;
  mouse(event: MouseIntent): void;
}

/** Decode terminal framing once, before dispatching any HUD commands. */
export function createHudInput(handlers: InputHandlers) {
  const parseInput = createMouseInputParser((column, row) => {
    if (isHeaderHintAt(column, row)) return null;
    return headerControlAt(column, row) ?? displayedOverviewRowAt(row) ?? null;
  });
  let cancelledEditor = false;
  const edit = (editor: LineEditor, keys: string): void => {
    if (!keys) return;
    // A view switch cancels the draft. Trailing Enter belongs to the old
    // editor and must never activate a target in the newly painted view.
    const action = editor.input(keys);
    if (action === 'switch') {
      cancelledEditor = true;
      handlers.key('\u0014');
    } else handlers.edited(action);
  };
  const input = createPasteReader(chunk => {
    const { mouse, keys } = parseInput(chunk);
    const hasMouseAction = Boolean(mouse.click || mouse.wheel);
    const isFocusOutOnly = !hasMouseAction && keys === '\u001b[O';
    if (!isFocusOutOnly && (hasMouseAction || keys.length > 0)) {
      revealStatusHint();
    }
    const editor = handlers.editor();
    if (editor) {
      edit(editor, keys);
      return;
    }
    if (hasMouseAction) handlers.mouse(mouse);

    // A PTY can deliver the opener, UTF-8 text and Enter in the same read.
    // Reject unknown escape sequences as a unit so their suffix is never a key.
    const start = keys.search(/[rR/]/);
    const commands = start < 0 ? keys : keys.slice(0, start + 1);
    const tokens = commands.match(/\u001b\[(?:[ABCDIO]|[56]~)|\u001b(?![\[O])|[?acdfgijkmnpqrtuACDFGIJKMNPQRTU/0-5 \r\n\u0003\u0014]/g) ?? [];
    if (tokens.join('') !== commands) return;
    let switched = hasMouseAction || cancelledEditor;
    for (const token of tokens) {
      if (switched && (token === '\r' || token === '\n')) continue;
      handlers.key(token);
      if (/^[?afgiump0-5\u0014\r\n]$/i.test(token)) switched = true;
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
  return {
    write: input.write,
    flush() {
      cancelledEditor = false;
      input.flushEscape();
      const tail = parseInput.flush();
      if (tail !== '\u001b') return;
      const editor = handlers.editor();
      if (editor) edit(editor, '\u001b');
      else handlers.key('\u001b');
    },
  };
}

export function setupHudInput(handlers: InputHandlers): void {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') return;
  process.stdin.setRawMode(true);
  enableMouseReporting();
  const decoder = new StringDecoder('utf8');
  const input = createHudInput(handlers);
  let escapeTimer: NodeJS.Timeout | undefined;
  process.stdin.on('data', (data: Buffer) => {
    handlers.wake();
    if (escapeTimer) clearTimeout(escapeTimer);
    input.write(decoder.write(data));
    escapeTimer = setTimeout(input.flush, 80);
  });
}
