import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { startProbe } from '../utils/probe-latency.js';

const execute = promisify(execFile);
const inFlight = new Map<string, Promise<string | null>>();

// Binding and liveness can start on the same tick. Only share outstanding
// requests. A later check must see a newly launched TUI or a replaced daemon.
function probe(key: string, command: 'ps' | 'tmux', args: string[]): Promise<string | null> {
  const pending = inFlight.get(key);
  if (pending) return pending;
  const finish = startProbe(command);
  const request = execute(command, args, {
    encoding: 'utf8', timeout: 8000, maxBuffer: 10 * 1024 * 1024,
  }).then(({ stdout }) => stdout, () => null).finally(() => {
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
  return probe('table', 'ps', ['-axww', '-o', 'pid=,ppid=,command=']);
}
