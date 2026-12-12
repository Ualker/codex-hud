import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startProbe } from '../utils/probe-latency.js';

const execute = promisify(execFile);
const inFlight = new Map<string, Promise<string | null>>();
const includeStarts = process.platform === 'darwin';
let tableStarts: { births: ReadonlyMap<string, number>; checkedAt: number } | undefined;

/** BSD ps can answer the binding and birth-time probes in a single walk.
 * Strip lstart before handing command lines to the existing tree matchers.
 * Only the numeric birth facts may outlive this request. */
function extractStarts(stdout: string): string {
  const births = new Map<string, number>();
  const table = stdout.replace(
    /^([ \t]*(\d+)[ \t]+\d+)[ \t]+([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d\d:\d\d:\d\d \d{4})[ \t]*/gm,
    (_, columns: string, pid: string, timestamp: string) => {
      const birth = Date.parse(timestamp);
      if (Number.isFinite(birth)) births.set(pid, birth);
      return columns + ' ';
    },
  );
  tableStarts = births.size ? { births, checkedAt: Date.now() } : undefined;
  return table;
}

export async function processTableStarts() {
  const pending = inFlight.get('table');
  if (pending) await pending;
  return tableStarts;
}

// Binding and liveness can start on the same tick. Only share outstanding
// requests. A later check must see a newly launched TUI or a replaced daemon.
function probe(key: string, command: 'ps' | 'tmux', args: string[]): Promise<string | null> {
  const pending = inFlight.get(key);
  if (pending) return pending;
  const finish = startProbe(command === 'ps' ? 'psTable' : command);
  const withStarts = command === 'ps' && includeStarts;
  if (withStarts) tableStarts = undefined;
  const request = execute(command, args, {
    encoding: 'utf8', timeout: 8000, maxBuffer: 10 * 1024 * 1024,
    ...(withStarts ? { env: { ...process.env, LC_ALL: 'C', LANG: 'C' } } : {}),
  }).then(({ stdout }) => withStarts ? extractStarts(stdout) : stdout, () => null).finally(() => {
    inFlight.delete(key);
    finish();
  });
  inFlight.set(key, request);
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
