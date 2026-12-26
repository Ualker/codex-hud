import { StringDecoder } from 'node:string_decoder';
import { interpretMouseInput, type MouseIntent } from '../utils/mouse-input.js';
import { enableMouseReporting, headerControlAt, isHeaderHintAt, revealStatusHint, displayedOverviewRowAt } from '../render/index.js';
import type { LineEditor, LineEditorAction } from './line-editor.js';
import { createTerminalReader } from './terminal-input.js';

interface InputHandlers {
  wake(): void;
  editor(): LineEditor | undefined;
  edited(action: Exclude<LineEditorAction, 'switch'>): void;
  key(input: string): void;
  mouse(event: MouseIntent): void;
}

function hitTest(column: number, row: number) {
  if (isHeaderHintAt(column, row)) return null;
  return headerControlAt(column, row) ?? displayedOverviewRowAt(row) ?? null;
}

/** Dispatch in stream order. A click or view change and a trailing Enter
 * must never activate an unrelated target in the newly painted view. */
export function createHudInput(handlers: InputHandlers) {
  let skipEnter = false;
  let switchedView = false;
  let wheel = 0;
  const edit = (editor: LineEditor, key: string): void => {
    const action = editor.input(key);
    if (action && action !== 'switch') skipEnter = true;
    if (action === 'switch') {
      switchedView = true;
      handlers.key('\u0014');
    } else handlers.edited(action);
  };
  const reader = createTerminalReader(token => {
    // Suppress only an Enter adjacent to Ctrl+T, including a split read.
    // Scrolling or filtering explicitly selects a new target. Extending
    // this guard on each read used to swallow Enter during fast navigation.
    const enter = token === '\r' || token === '\n';
    const trailingEnter = switchedView && enter;
    if (token !== '\x1b[I' && token !== '\x1b[O') switchedView = false;
    if (token.startsWith('\x1b[<')) {
      if (handlers.editor()) return;
      const intent = interpretMouseInput(token, hitTest);
      if (!intent || (intent.wheel !== 0 && wheel === intent.wheel)) return;
      // Only coalesce scaled wheel notches. Presses are distinct even if
      // two presses and their releases arrive in the same terminal read.
      wheel = intent.wheel;
      skipEnter = true;
      revealStatusHint();
      handlers.mouse(intent);
      return;
    }
    wheel = 0;
    if (token !== '\x1b[O') revealStatusHint();
    const editor = handlers.editor();
    if (editor) return edit(editor, token);
    if (token.startsWith('\x1b')) {
      if (token === '\x1b' || /^\x1b\[(?:[ABCDIO]|[56]~)$/.test(token)) handlers.key(token);
      else if (/^\x1bO[ABCD]$/.test(token)) handlers.key('\x1b[' + token[2]);
      return;
    }
    if (trailingEnter || (skipEnter && enter)) return;
    // The opener and its first text can share a read. Validate just the
    // command prefix. Once an editor opens it owns the remaining text.
    const opener = token.search(/[rR/]/);
    const commands = opener < 0 ? token : token.slice(0, opener + 1);
    if (!/^[?abcdfgijkmnpqrtuv/0-5 \r\n\u0003\u0014]+$/i.test(commands)) return;
    for (const key of commands) {
      handlers.key(key);
      if (key === '\u0014') switchedView = true;
      if (/^[?abfgimpuv0-5\r\n]$/i.test(key)) skipEnter = true;
    }
    const opened = handlers.editor();
    if (opened && commands.length < token.length) edit(opened, token.slice(commands.length));
  }, text => {
    const editor = handlers.editor();
    if (editor) {
      editor.paste(text);
      handlers.edited(undefined);
    }
  });
  return {
    write(chunk: string) {
      skipEnter = false;
      wheel = 0;
      reader.write(chunk);
    },
    flush() {
      reader.flush();
      switchedView = false;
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
