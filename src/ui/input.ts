import { StringDecoder } from 'node:string_decoder';
import { interpretMouseInput, type MouseIntent } from '../utils/mouse-input.js';
import { enableMouseReporting, headerControlAt, isHeaderHintAt, revealStatusHint, displayedOverviewRowAt } from '../render/index.js';
import type { LineEditor, LineEditorAction } from './line-editor.js';
import { createTerminalReader } from './terminal-input.js';

export interface InputHandlers {
  wake(): void;
  editor(): LineEditor | undefined;
  edited(action: Exclude<LineEditorAction, 'switch'>): void;
  /** Return true when this key changes the target of Enter. */
  key(input: string): boolean;
  mouse(event: MouseIntent): void;
}

function hitTest(column: number, row: number) {
  if (isHeaderHintAt(column, row)) return null;
  return headerControlAt(column, row) ?? displayedOverviewRowAt(row) ?? null;
}

/** Dispatch in stream order. A click or view change and a trailing Enter
 * must never activate an unrelated target in the newly painted view. */
export function createHudInput(handlers: InputHandlers) {
  let guardEnter = false;
  let wheel = 0;
  const dispatch = (key: string) => {
    const switched = handlers.key(key) === true;
    if (key !== '\x1b[I' && key !== '\x1b[O') guardEnter = switched || key === '\u0014';
  };
  const edit = (editor: LineEditor, key: string): void => {
    const action = editor.input(key);
    if (action === 'switch') {
      dispatch('\u0014');
    } else handlers.edited(action);
  };
  const reader = createTerminalReader(token => {
    // Guard an adjacent Enter after a click or view switch. Read boundaries
    // are irrelevant. CRLF was folded by the reader, two CRs are two keys.
    if (token.startsWith('\x1b[<')) {
      if (handlers.editor()) return;
      const intent = interpretMouseInput(token, hitTest);
      if (!intent || (intent.wheel !== 0 && wheel === intent.wheel)) return;
      // Only coalesce scaled wheel notches. Presses are distinct even if
      // two presses and their releases arrive in the same terminal read.
      wheel = intent.wheel;
      guardEnter = !!intent.click;
      revealStatusHint();
      handlers.mouse(intent);
      return;
    }
    wheel = 0;
    const trailingEnter = guardEnter && (token === '\r' || token === '\n');
    if (token !== '\x1b[I' && token !== '\x1b[O') guardEnter = false;
    if (token !== '\x1b[O') revealStatusHint();
    const editor = handlers.editor();
    if (editor) return edit(editor, token);
    if (token.startsWith('\x1b')) {
      if (token === '\x1b' || /^\x1b\[(?:[ABCDIOZ]|[56]~)$/.test(token)) dispatch(token);
      else if (/^\x1bO[ABCD]$/.test(token)) dispatch('\x1b[' + token[2]);
      return;
    }
    if (trailingEnter) return;
    // The opener and its first text can share a read. Validate just the
    // command prefix. Once an editor opens it owns the remaining text.
    // r refreshes Inspect but edits a label in Overview. Only consume
    // the rest as text if dispatch actually created an editor.
    let start = 0;
    for (const match of token.matchAll(/[rR/]|$/g)) {
      const end = match.index + match[0].length;
      if (end === start) break;
      const commands = token.slice(start, end);
      if (!/^[?abcdfghijkmnopqrstuvz/0-5 \r\n\t\u0003\u0014]+$/i.test(commands)) return;
      for (const key of commands) dispatch(key);
      const opened = handlers.editor();
      if (opened && end < token.length) return edit(opened, token.slice(end));
      start = end;
    }
  }, text => {
    const editor = handlers.editor();
    if (editor) {
      editor.paste(text);
      handlers.edited(undefined);
    }
  });
  return {
    write(chunk: string) {
      wheel = 0;
      reader.write(chunk);
    },
    dispose: reader.dispose,
    flush() {
      reader.flush();
      guardEnter = false;
    },
  };
}

export function connectHudInput(handlers: InputHandlers) {
  const input = createHudInput(handlers);
  let escapeTimer: NodeJS.Timeout | undefined;
  return {
    write(data: string) {
      handlers.wake();
      if (escapeTimer) clearTimeout(escapeTimer);
      input.write(data);
      escapeTimer = setTimeout(input.flush, 80);
    },
    close() {
      clearTimeout(escapeTimer);
      input.dispose();
    },
  };
}

export function setupHudInput(handlers: InputHandlers): void {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') return;
  process.stdin.setRawMode(true);
  enableMouseReporting();
  const decoder = new StringDecoder('utf8');
  const input = connectHudInput(handlers);
  process.stdin.on('data', (data: Buffer) => input.write(decoder.write(data)));
}
