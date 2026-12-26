import { readTextSync } from '../utils/regular-file.js';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { promisify } from 'node:util';
import { startProbe } from '../utils/probe-latency.js';

const execute = promisify(execFile);
const inFlight = new Map<string, Promise<string | null>>();
const includeStarts = process.platform === 'darwin';
// Older macOS versions (< 15) lack C.UTF-8; check /usr/share/locale once without spawning.
const darwinUtf8Locale = includeStarts
  ? (fs.existsSync('/usr/share/locale/C.UTF-8') ? 'C.UTF-8' : 'en_US.UTF-8')
  : 'C.UTF-8';
let startingTable: Promise<string | null> | undefined;
let tableStarts: { births: ReadonlyMap<string, number>; startedAt: number; checkedAt: number } | undefined;

/** Codex logs identify a process as pid:<PID>:<UUID>. */
export function pidOfProcessUuid(value: unknown): string | null {
  return typeof value === 'string' ? /^pid:(\d+):/.exec(value)?.[1] ?? null : null;
}

/** Read birth times for the selected processes only. No renderer dependencies:
 * strict doctor must work even on an incomplete installation. */
export function readProcStartTimes(pids: Iterable<string>): Map<string, number> | null {
  if (process.platform === 'darwin') return null;
  let boot: number;
  try {
    const match = /^btime\s+(\d+)$/m.exec(readTextSync('/proc/stat'));
    if (!match) return null;
    boot = Number(match[1]);
  } catch { return null; }
  const starts = new Map<string, number>();
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const stat = readTextSync(`/proc/${pid}/stat`);
      const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
      if (Number.isFinite(ticks)) starts.set(pid, (boot + ticks / 100) * 1000);
    } catch { /* Exited or inaccessible between the two probes. */ }
  }
  return starts;
}

/** BSD ps can answer the binding and birth-time probes in a single walk.
 * Strip lstart before handing command lines to the existing tree matchers.
 * Only the numeric birth facts may outlive this request. */
function extractStarts(stdout: string, startedAt: number): string {
  const births = new Map<string, number>();
  const table = stdout.replace(
    /^([ \t]*(\d+)[ \t]+\d+)[ \t]+([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d\d:\d\d:\d\d \d{4})[ \t]*/gm,
    (_, columns: string, pid: string, timestamp: string) => {
      const birth = Date.parse(timestamp);
      if (Number.isFinite(birth)) births.set(pid, birth);
      return columns + ' ';
    },
  );
  tableStarts = births.size ? { births, startedAt, checkedAt: Date.now() } : undefined;
  return table;
}

export async function processTableStarts() {
  // Merge simultaneous requests. A PID first seen on a later turn might
  // not exist in an earlier, still-running walk; probe it independently.
  if (startingTable) await startingTable;
  return tableStarts;
}

// Binding and liveness can start on the same tick. Only share outstanding
// requests. A later check must see a newly launched TUI or a replaced daemon.
function probe(key: string, command: 'ps' | 'tmux', args: string[]): Promise<string | null> {
  const pending = inFlight.get(key);
  if (pending) return pending;
  const finish = startProbe(command === 'ps' ? 'psTable' : command);
  const withStarts = command === 'ps' && includeStarts;
  const startedAt = Date.now();
  if (withStarts) tableStarts = undefined;
  const request = execute(command, args, {
    encoding: 'utf8', timeout: 8000, maxBuffer: 10 * 1024 * 1024,
    // Plain C escapes non-ASCII checkout paths on BSD ps. A UTF-8 locale
    // also keeps lstart in English for the timestamp parser.
    ...(withStarts ? { env: { ...process.env, LC_ALL: darwinUtf8Locale, LANG: darwinUtf8Locale } } : {}),
  }).then(({ stdout }) => withStarts ? extractStarts(stdout, startedAt) : stdout, () => null).finally(() => {
    inFlight.delete(key);
    finish();
  });
  inFlight.set(key, request);
  if (withStarts) {
    startingTable = request;
    setImmediate(() => { if (startingTable === request) startingTable = undefined; });
  }
  return request;
}

export async function getPaneProcessId(pane: string): Promise<string | null> {
  const pid = (await probe(`pane:${pane}`, 'tmux', ['display', '-p', '-t', pane, '#{pane_pid}']))?.trim();
  return pid && /^\d+$/.test(pid) ? pid : null;
}

export function readProcessTable(): Promise<string | null> {
  // procps honours COLUMNS, even off a tty. Without -ww, narrow panes can
  // lose the --managed-daemon flag and misidentify the daemon as a client.
  const columns = includeStarts ? 'pid=,ppid=,lstart=,command=' : 'pid=,ppid=,command=';
  return probe('table', 'ps', ['-axww', '-o', columns]);
}
