// Clients for the offline fixture. Keep IPC probes outside the measured
// processes and use the same wire formats as Codex and the panel client.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { endpoint } from '../dist/panel/endpoint.js';
import { statuslineFixture } from '../tests/fixtures/statusline.mjs';

const ms = value => Number(value.toFixed(2));

export async function openPanel(item) {
  const start = performance.now();
  const socket = item.panel = createConnection(endpoint(item.channel));
  const overview = item.view === 'overview';
  socket.setEncoding('utf8');
  socket.on('error', error => { item.panelError = error; });
  socket.on('data', text => {
    item.panelBytes += Buffer.byteLength(text);
    item.panelOutput = (item.panelOutput + text).slice(-65_536);
  });
  socket.write(JSON.stringify([overview ? 'overview' : 'current', item.main, 140, 32]) + '\n');
  // The initial mouse mode sequence is not a usable first frame.
  const tab = overview ? '[Overview]' : '[Current]';
  while (!item.panelOutput.includes(tab) || !item.panelOutput.includes(item.project)) {
    if (socket.destroyed || performance.now() - start > 12_000) {
      throw item.panelError ?? new Error('No bound ' + tab + ' frame for ' + item.name + ': ' + item.panelOutput);
    }
    await once(socket, 'data', { signal: AbortSignal.timeout(12_000) });
  }
  item.panelOpenMs = ms(performance.now() - start);
}

export async function closePanel(item) {
  assert.ok(!item.panel.destroyed, 'panel closed unexpectedly: ' + item.name);
  item.panel.write(JSON.stringify(['input', 'q']) + '\n');
  await once(item.panel, 'close', { signal: AbortSignal.timeout(5000) });
  if (item.panelError) throw item.panelError;
}

// One stdio stream is shared by all simulated clients. Each model marker
// identifies the incoming native snapshot. The TTFT marker comes only from
// the matching JSONL. An old thread must never leak into a new response.
export function footerProbe(provider) {
  const { child } = provider;
  const responses = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const uri = 'ui://codex-hud/footer';
  let serial = 0;
  child.stdin.on('error', error => { provider.writeError = error; });
  const flatten = node => typeof node === 'string' ? node : node.children.map(flatten).join('');

  async function batch(items, state, onFrame) {
    const requests = items.map(item => {
      assert.equal(item.child.exitCode ?? item.child.signalCode, null, item.name + ' exited: ' + item.errors());
      const snapshot = statuslineFixture(Date.now()).state;
      const { thread } = snapshot;
      thread.id = item.id;
      thread.workspace.cwd = item.cwd;
      thread.agent.state = state;
      thread.model.display_name = item.model;
      thread.usage.total.output_tokens += serial;
      return { jsonrpc: '2.0', id: ++serial, method: 'resources/read',
        params: { uri, _meta: { 'com.openai/codex-statusline-state': snapshot } } };
    });
    const bytes = requests.map(req => JSON.stringify(req) + '\n').join('');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 15_000);
    try {
      const started = performance.now();
      child.stdin.write(bytes);
      for (const [i, item] of items.entries()) {
        const { value, done } = await responses.next();
        const received = performance.now();
        if (done || provider.writeError) throw provider.writeError ?? new Error('MCP stopped: ' + provider.errors());
        const response = JSON.parse(value);
        assert.equal(response.id, requests[i].id, 'MCP response out of order');
        assert.ok(!response.error, JSON.stringify(response.error));
        const [content] = response.result.contents;
        assert.equal(content.uri, uri);
        const text = flatten(JSON.parse(content.text));
        assert.ok(text.includes(item.model) && text.includes('CTX'), 'missing or incorrect MCP snapshot: ' + text);
        const ttft = text.match(/\bTTFT\s+(\d+(?:\.\d+)?)s\b/);
        if (ttft) assert.equal(Number(ttft[1]), item.ttftMs / 1000, 'history belongs to another thread: ' + text);
        const routed = text.includes(item.project) && text.includes('Overview');
        onFrame(item, text, received, received - started, routed, !!ttft);
      }
    } finally { clearTimeout(deadline); }
  }

  async function untilComplete(items, started, wake = false, timeoutMs = 45_000) {
    const sample = { threads: items.length, frames: 0, incompleteFrames: 0, unroutedFrames: 0 };
    const pending = new Set(items);
    const waitingForRoute = new Set(items);
    const last = new Map();
    do {
      await batch([...pending], wake ? 'thinking' : 'working', (item, text, at, _elapsed, routed, ttft) => {
        sample.firstResponseMs ??= ms(at - started);
        sample.frames++;
        // The fallback width omits the overview shortcut. A populated
        // snapshot alone does not prove the tmux route was resolved.
        if (!routed) sample.unroutedFrames++;
        else if (waitingForRoute.delete(item) && !waitingForRoute.size) sample.routedMs = ms(at - started);
        if (routed && (wake ? text.includes('Thinking') && /Plan\s+1\/2\b/.test(text) : ttft)) {
          pending.delete(item);
          sample.completeMs = ms(at - started);
        } else {
          last.set(item, text);
          sample.incompleteFrames++;
        }
      });
      if (!pending.size) {
        assert.ok(sample.completeMs <= timeoutMs, 'MCP response exceeded the requested timeout');
        return sample;
      }
      await delay(50);
    } while (performance.now() - started < timeoutMs);
    throw new Error('No complete MCP frame: ' + JSON.stringify([...pending].map(item => last.get(item))));
  }

  const timings = [];
  let incompleteFrames = 0;
  return {
    untilComplete,
    tick: items => batch(items, 'working', (_item, _text, _at, elapsed, routed, ttft) => {
      timings.push(elapsed);
      if (!routed || !ttft) incompleteFrames++;
    }),
    idle: items => batch(items, 'ready', () => {}),
    summary() {
      timings.sort((a, b) => a - b);
      const percentile = q => ms(timings[Math.ceil(timings.length * q) - 1]);
      return { frames: timings.length, incompleteFrames,
        ...(timings.length && { medianMs: percentile(.5), p95Ms: percentile(.95) }) };
    },
  };
}
