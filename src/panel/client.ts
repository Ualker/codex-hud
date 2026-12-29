import { createConnection } from 'node:net';
import { text } from '../render/locale.js';
import { endpoint } from './endpoint.js';

const [view, pane, channel, client] = process.argv.slice(2);
const input = process.stdin, output = process.stdout;

function run() {
  if (!input.isTTY || !output.isTTY || (view !== 'overview' && view !== 'current') || !/^%\d+$/.test(pane)) {
    throw new Error('Open this panel from its managed terminal');
  }
  const socket = createConnection(endpoint(channel));
  let received = false;
  let done = false;
  const finish = (error = false) => {
    if (done) return;
    done = true;
    socket.destroy();
    input.pause();
    if (input.isRaw) input.setRawMode(false);
    output.write('\x1b[?2004l\x1b[?1004l\x1b[?1006l\x1b[?1000l\x1b[?25h\x1b[0m');
    if (error) unavailable();
  };
  const send = (...fields: unknown[]) => {
    if (!done && !socket.write(JSON.stringify(fields) + '\n')) input.pause();
  };
  socket.on('error', () => finish(true));
  socket.setTimeout(4500, () => finish(true));
  socket.on('connect', () => {
    send(view, pane, output.columns, output.rows, ...(client ? [client] : []));
    output.on('resize', () => send('resize', output.columns, output.rows));
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.on('end', () => finish());
    input.on('data', (chunk: string) => {
      // Split a large bracketed paste before framing and limit queued bytes.
      for (let start = 0; start < chunk.length; start += 8192) send('input', chunk.slice(start, start + 8192));
    });
    socket.on('drain', () => { if (!done) input.resume(); });
  });
  socket.on('data', chunk => {
    if (!received) { received = true; socket.setTimeout(0); }
    if (!output.write(chunk)) socket.pause();
  });
  output.on('drain', () => socket.resume());
  socket.on('close', () => finish(!received));
  // Keep the OS hangup action. A lost PTY can block macOS terminal I/O
  // before JavaScript handles SIGHUP, leaving the panel socket occupied.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => finish());
}

function unavailable() {
  process.stderr.write(text('HUD unavailable. Check codex-hud --doctor.', '面板暂不可用，请运行 codex-hud --doctor 检查。') + '\n');
  process.exitCode = 1;
  // Give the initiating client time to read the failure before tmux -E closes.
  setTimeout(() => process.exit(1), 1800);
}

try { run(); } catch { unavailable(); }
