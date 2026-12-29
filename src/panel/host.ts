import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { text } from '../render/locale.js';
import { endpoint } from './endpoint.js';
import type { Activity } from '../statusline/activity.js';
import type { PendingPanel } from './transition.js';

export type StartView = 'overview' | 'current';
export interface Terminal {
  columns: number;
  rows: number;
  client?: string;
  write(output: string): void;
}

interface Events {
  privacy?(): { hideTitles: boolean; hideTools: boolean };
  prepare?(): Promise<PendingPanel | undefined>;
  footer?(request: unknown): Activity | 'failed' | null | undefined;
  open(view: StartView, terminal: Terminal, waiting?: PendingPanel): void;
  input(chunk: string): void;
  resize(): void;
  close(): void;
  stop(reload: boolean): void;
}

function size(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 4096;
}

function validSize(width: unknown, height: unknown) {
  return size(width) && size(height) && width * height <= 512 * 1024;
}

/** The observer is the only owner of session state. A popup leases its view
 * until the PTY goes away. No input is forwarded to Codex or written to disk. */
export class PanelHost {
  readonly channel = randomUUID().replaceAll('-', '');
  private readonly server = createServer(socket => this.accept(socket));
  private current?: Socket;
  private stopping = false;

  constructor(private readonly pane: string, private readonly events: Events) {}

  async listen() {
    const path = endpoint(this.channel, true);
    this.server.listen(path);
    await once(this.server, 'listening');
    chmodSync(path, 0o600);
  }

  dismiss() {
    const socket = this.current;
    if (!socket) return;
    this.current = undefined;
    this.events.close();
    socket.end();
  }

  close() {
    this.stopping = true;
    this.dismiss();
    this.server.close();
  }

  private accept(socket: Socket) {
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      if (this.current === socket) this.dismiss();
    });
    socket.setTimeout(2500, () => socket.destroy());
    socket.setEncoding('utf8');
    let pending = '';
    let first = true;
    let loading = false;
    const terminal: Terminal = {
      columns: 0, rows: 0,
      write: output => {
        if (this.current !== socket || socket.destroyed) return;
        // A stalled PTY must never grow an unbounded queue or stall collection.
        if (socket.writableLength > 512 * 1024) socket.destroy();
        else socket.write(output);
      },
    };
    const receive = (msg: unknown) => {
      if (!Array.isArray(msg) || this.stopping) return socket.destroy();
      const [op, a, b, c] = msg;
      if (first) {
        first = false;
        if (a !== this.pane) return socket.destroy();
        if (op === 'privacy') {
          if (b !== process.pid || msg.length !== 5 || typeof c !== 'boolean' ||
              typeof msg[4] !== 'boolean' || !this.events.privacy) return socket.destroy();
          const { hideTitles, hideTools } = this.events.privacy();
          socket.end(c && !hideTitles ? 'titles\n' : msg[4] && !hideTools ? 'tools\n' : 'ok\n');
          return;
        }
        if (op === 'footer') {
          if (b !== process.pid || msg.length !== 4) return socket.destroy();
          const activity = this.events.footer?.(c);
          // Refusing an unverified thread conveys no private data. Keep
          // this distinct from a missing listener or timed-out exchange.
          socket.end(JSON.stringify(activity === undefined ? 'binding' : activity) + '\n');
          return;
        }
        if (op === 'check' || op === 'reload' || op === 'stop') {
          if (b !== process.pid || msg.length !== 3) return socket.destroy();
          if (op !== 'check') this.stopping = true;
          socket.end('ok\n', () => { if (op !== 'check') this.events.stop(op === 'reload'); });
          return;
        }
        if (msg.length === 5) {
          if (typeof msg[4] !== 'string' || !/^[1-9]\d{0,14}:[1-9]\d{0,14}$/.test(msg[4])) return socket.destroy();
          terminal.client = msg[4];
        } else if (msg.length !== 4) return socket.destroy();
        if ((op !== 'overview' && op !== 'current') || !validSize(b, c)) return socket.destroy();
        if (this.current) {
          // A popup with -E disappears on EOF. Give the second client time
          // to read the notice without acquiring the first client's view.
          socket.write(text('This HUD panel is open in another terminal.', '另一个终端正在使用此面板。') + '\r\n');
          setTimeout(() => socket.end(), 1600).unref();
          return;
        }
        socket.setTimeout(0);
        this.current = socket;
        terminal.columns = b;
        terminal.rows = c;
        if (!this.events.prepare) return this.events.open(op, terminal);
        // The first lease loads the renderer. Keep already buffered input
        // in order and never open a view for a client that has gone away.
        socket.pause();
        loading = true;
        void this.events.prepare().then(waiting => {
          if (this.current !== socket || socket.destroyed) return;
          this.events.open(op, terminal, waiting);
          loading = false;
          drain();
          socket.resume();
        }).catch(() => {
          if (this.current !== socket || socket.destroyed) return;
          socket.end(text('Cannot load HUD panel. Check codex-hud --doctor.', '面板加载失败，请运行 codex-hud --doctor。') + '\r\n');
          this.dismiss();
          socket.resume();
        });
      } else if (this.current === socket) {
        if (op === 'input' && msg.length === 2 && typeof a === 'string') this.events.input(a);
        else if (op === 'resize' && msg.length === 3 && validSize(a, b)) {
          terminal.columns = a;
          terminal.rows = b;
          this.events.resize();
        } else socket.destroy();
      }
    };
    const drain = () => {
      let newline;
      while ((newline = pending.indexOf('\n')) !== -1) {
        if (newline > 64 * 1024) return socket.destroy();
        let value: unknown;
        try { value = JSON.parse(pending.slice(0, newline)); }
        catch { return socket.destroy(); }
        pending = pending.slice(newline + 1);
        receive(value);
        if (socket.destroyed || socket.writableEnded || loading) return;
      }
      if (pending.length > 64 * 1024) socket.destroy();
    };
    socket.on('data', chunk => {
      pending += chunk;
      if (!loading) drain();
    });
  }
}
