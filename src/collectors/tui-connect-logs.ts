import { openInputSync, readInputSync, readTextSync } from '../utils/regular-file.js';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { getCodexHome } from '../utils/codex-path.js';
import { getProcessStartTimesMs } from './process-start-times.js';
import { CONNECT_TOLERANCE_MS, START_SLACK_MS, STARTUP_WINDOW_MS, type DaemonClient } from './codex-daemon.js';

const execute = promisify(execFile);
const logName = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.[1-9]\d*\.log$/;
const connectLine = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.(\d{3,9})Z +DEBUG connected app-server platform has_platform_family=(?:true|false) has_platform_os=(?:true|false)(?:\s.*)?\r?$/m;
const firstFrameLine = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.(\d{3,9})Z +INFO tui startup initial frame scheduled duration_ms=(\d+) bootstrap_ms=(\d+) thread_and_widget_ms=\d+ initial_session_ms=\d+ event_stream_ms=\d+\r?$/m;
const HEADER_BYTES = 64 * 1024;

interface Writer { file: string; dev: bigint; ino: bigint }

// Codex 0.180 gives each TUI a random log name. Only its open writer
// identifies the file. Never assign logs by mtime or by directory order.
async function writers(dir: string, pids: string[]): Promise<Map<string, Writer | null>> {
  const found = new Map<string, Writer | null>();
  function record(pid: string, writer: Writer) {
    const prior = found.get(pid);
    if (prior === undefined) found.set(pid, writer);
    else if (!prior || prior.dev !== writer.dev || prior.ino !== writer.ino) found.set(pid, null);
  }
  const belongs = (file: string) => path.dirname(file) === dir && logName.test(path.basename(file));
  if (process.platform === 'darwin') {
    // One lsof for all uncached clients. NUL-delimited fields also handle
    // spaces in CODEX_HOME. Compare the inode again after opening the file.
    const { stdout } = await execute('lsof', ['-nP', '-a', '-p', pids.join(','), '-F0pfaDin'],
      { timeout: 8000, maxBuffer: 4 * 1024 * 1024 });
    let pid = '';
    for (const row of stdout.split('\0\n')) {
      if (row.startsWith('p')) { pid = row.slice(1); continue; }
      if (!row.startsWith('f') || !pid) continue;
      const fields = new Map(row.split('\0').map(part => [part[0], part.slice(1)]));
      const file = fields.get('n');
      const access = fields.get('a');
      const dev = fields.get('D'), ino = fields.get('i');
      if (file && belongs(file) && (access === 'w' || access === 'u') && dev && ino) {
        record(pid, { file, dev: BigInt(dev), ino: BigInt(ino) });
      }
    }
  } else if (process.platform === 'linux') {
    for (const pid of pids) {
      const proc = '/proc/' + pid;
      let fds: string[];
      try { fds = fs.readdirSync(proc + '/fd'); } catch { continue; }
      for (const fd of fds) {
        const link = proc + '/fd/' + fd;
        try {
          const file = fs.readlinkSync(link);
          if (!belongs(file)) continue;
          const flags = /^flags:\s+([0-7]+)$/m.exec(readTextSync(proc + '/fdinfo/' + fd));
          if (!flags || !(parseInt(flags[1], 8) & 3)) continue;
          const { dev, ino } = fs.statSync(link, { bigint: true });
          record(pid, { file, dev, ino });
        } catch { /* Descriptors can close between enumeration and inspection. */ }
      }
    }
  }
  return found;
}

type ResumeFrame = NonNullable<DaemonClient['resumeFrame']>;
type Stamp = { at: number; frame?: ResumeFrame };
const utcMs = (match: RegExpExecArray) => Date.parse(match[1] + 'Z') + Number('0.' + match[2]) * 1000;

function startupTime(writer: Writer, startMs: number): Stamp | undefined {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const current = openInputSync(writer.file, flags);
  try {
    const stat = fs.fstatSync(current, { bigint: true });
    if (!stat.isFile() || stat.ino !== writer.ino || stat.dev !== writer.dev) return;
    // Rotation keeps the per-process UUID. Only the first segment can
    // supply startup evidence, even when the writer is now on a later one.
    const first = writer.file.replace(/\.\d+\.log$/, '.1.log');
    const fd = first === writer.file ? current : openInputSync(first, flags);
    try {
      const header = fs.fstatSync(fd, { bigint: true });
      if (!header.isFile() || header.uid !== stat.uid) return;
      const bytes = Buffer.allocUnsafe(Math.min(HEADER_BYTES, Number(header.size)));
      const n = readInputSync(fd, bytes, 0);
      const text = bytes.toString('utf8', 0, n);
      const lines = text.slice(0, text.lastIndexOf('\n') + 1);
      const match = connectLine.exec(lines);
      if (!match) return;
      const at = utcMs(match);
      if (!(at >= startMs && at <= startMs + STARTUP_WINDOW_MS)) return;
      const frame = firstFrameLine.exec(lines);
      if (frame && frame.index > match.index) {
        const frameAt = utcMs(frame);
        const startedAt = frameAt - Number(frame[3]);
        if (frameAt >= at && frameAt <= startMs + STARTUP_WINDOW_MS &&
            startedAt >= startMs - START_SLACK_MS && startedAt <= at &&
            Math.abs(startedAt + Number(frame[4]) - at) <= CONNECT_TOLERANCE_MS) {
          return { at, frame: { startedAt, connectedAt: at, frameAt } };
        }
      }
      return { at };
    } finally {
      if (fd !== current) fs.closeSync(fd);
    }
  } finally {
    fs.closeSync(current);
  }
}

// A startup stamp belongs to one process generation. Retain it across
// rotation and daemon replacement. Retry missing or partial headers.
const cache = new Map<string, { startMs: number; stamp?: Stamp; retryAt: number }>();

export async function readTuiConnectTimes(
  clients: readonly DaemonClient[] | string, frames?: Map<string, ResumeFrame>
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  let dir: string;
  try { dir = fs.realpathSync(path.join(getCodexHome(), 'log', 'tui')); }
  catch { return result; }
  // A cold lookup without a logs database has only the pane's TUI PID.
  // Older installs lack this directory and never need an extra ps probe.
  if (typeof clients === 'string') {
    const startMs = (await getProcessStartTimesMs([clients])).get(clients);
    if (startMs === undefined) return result;
    clients = [{ pid: clients, startMs }];
  }
  const now = Date.now();
  const accept = (pid: string, stamp: Stamp) => {
    result.set(pid, stamp.at);
    if (stamp.frame) frames?.set(pid, stamp.frame);
  };
  const missing = clients.filter(({ pid, startMs, resumeId }) => {
    if (!/^\d+$/.test(pid) || !Number.isFinite(startMs)) return false;
    const saved = cache.get(path.join(dir, pid));
    if (saved?.startMs !== startMs) return true;
    if (saved.stamp) accept(pid, saved.stamp);
    // The first frame can be logged seconds after the connect line.
    const pendingFrame = frames && resumeId === null && !saved.stamp?.frame && now <= startMs + STARTUP_WINDOW_MS;
    return (!saved.stamp || !!pendingFrame) && now >= saved.retryAt;
  });
  if (!missing.length) return result;
  const open = await writers(dir, missing.map(c => c.pid)).catch(() => null);
  if (open === null) return result;
  for (const { pid, startMs } of missing) {
    const writer = open.get(pid);
    let stamp: Stamp | undefined;
    if (writer) {
      try { stamp = startupTime(writer, startMs); }
      catch { /* File disappeared or rotated during the probe. */ }
    }
    const key = path.join(dir, pid);
    const saved = cache.get(key);
    if (saved?.startMs === startMs && saved.stamp && stamp?.at !== saved.stamp.at) stamp = saved.stamp;
    if (stamp) accept(pid, stamp);
    if (!cache.has(key) && cache.size >= 256) cache.delete(cache.keys().next().value!);
    cache.set(key, { startMs, stamp, retryAt: now + 3000 });
  }
  return result;
}
