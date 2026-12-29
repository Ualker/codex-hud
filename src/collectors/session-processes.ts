import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { tmuxServer } from '../utils/tmux-server.js';
import { readProcessTable } from './process-probes.js';
import { readSqliteRevision } from './sqlite.js';
import { isCodexProcessCommand, readCodexInvocation } from './runtime-hooks.js';
import { isProcessAlive } from './codex-liveness.js';
import { isInteractiveCodexCommand, isManagedDaemonCommand } from './codex-daemon.js';

// Spawned probes (tmux/ps/sqlite3) can take multiple seconds on a loaded
// machine purely from process startup overhead; a tight timeout makes binding
// fail randomly.
const PROBE_TIMEOUT_MS = 8000;

// Probes run off the event loop; under load a spawn can take seconds and
// must never freeze the render loop (execFileSync did exactly that).
const execFileAsync = promisify(execFile);

export interface ProcessTreeSnapshot {
  processIds: string[];
  commands: string[];
  /** Pids in the tree whose command line is a Codex invocation. */
  codexPids: string[];
  /**
   * Managed app-server daemons anywhere in the process table. Their subtrees
   * are never part of `processIds`: the daemon logs every pane's threads, so
   * the pane whose Codex launched it would otherwise see all of them.
   */
  daemonPids: string[];
  multipleTmuxServers: boolean;
  /** Innermost interactive Codex processes anywhere in the process table. */
  tuiPids: string[];
  resumeIds?: Map<string, string | null>;
}

/**
 * How long a cached process tree is trusted while every Codex pid in it
 * lives. Children of Codex (tool commands) come and go without changing
 * which threads log, so only the Codex processes are checked.
 */
export const PROCESS_TREE_CACHE_MAX_MS = 5 * 60_000;

export interface CachedProcessTree {
  snapshot: ProcessTreeSnapshot;
  capturedAtMs: number;
}

export async function getProcessTreeSnapshot(
  rootPid: string
): Promise<ProcessTreeSnapshot | null> {
  if (!/^\d+$/.test(rootPid)) {
    return { processIds: [], commands: [], codexPids: [], daemonPids: [], tuiPids: [], multipleTmuxServers: false };
  }

  const output = await readProcessTable();
  if (output === null) return null;

  const childrenByParent = new Map<string, string[]>();
  const commandsByPid = new Map<string, string>();
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)(?:\s+(.*))?$/);
    if (!match) {
      continue;
    }

    const pid = match[1];
    const parentPid = match[2];
    commandsByPid.set(pid, match[3] ?? '');
    const children = childrenByParent.get(parentPid) ?? [];
    children.push(pid);
    childrenByParent.set(parentPid, children);
  }

  const daemonPids: string[] = [];
  const interactive = new Set<string>();
  const excluded = new Set<string>();
  const tmuxServers = new Set<string>();
  for (const [pid, command] of commandsByPid) {
    // tmux servers parent the shell in each pane. Clients such as attach and
    // display-message do not. BSD ps commonly shows the server's original argv.
    if (childrenByParent.has(pid) && /^(?:\S*\/)?tmux(?:\s|:\s*server\b|$)/.test(command)) tmuxServers.add(pid);
    if (!isCodexProcessCommand(command)) continue;
    if (isInteractiveCodexCommand(command)) interactive.add(pid);
    else {
      excluded.add(pid); // Nested exec/review and app-server processes have their own threads.
      if (isManagedDaemonCommand(command)) daemonPids.push(pid);
    }
  }
  // The node launcher and the native binary both look like Codex; the TUI is
  // the innermost one (the daemon it may have spawned is not interactive).
  const tuiPids = [...interactive].filter(
    (pid) => !(childrenByParent.get(pid) ?? []).some((child) => interactive.has(child))
  );
  const resumeIds = new Map<string, string | null>();
  for (const pid of tuiPids) {
    const id = readCodexInvocation(commandsByPid.get(pid)!)?.resumeId;
    if (id !== undefined) resumeIds.set(pid, id);
  }

  const result: string[] = [];
  const codexPids: string[] = [];
  const seen = new Set<string>();
  const queue = [rootPid];

  // Traverse generously so build jobs / parallel test workers under the shell
  // cannot crowd out the Codex process before BFS reaches it.
  while (queue.length > 0 && seen.size < 256) {
    const pid = queue.shift();
    if (!pid || seen.has(pid) || excluded.has(pid)) {
      continue;
    }

    seen.add(pid);
    const cmd = commandsByPid.get(pid) ?? '';
    if (isCodexProcessCommand(cmd)) {
      codexPids.push(pid);
      if (!result.includes(pid)) result.push(pid);
    } else if (result.length < 32) {
      result.push(pid);
    }
    queue.push(...(childrenByParent.get(pid) ?? []));
  }

  const currentServerPid = tmuxServer(process.env.TMUX)?.match(/,(\d+)$/)?.[1];
  return {
    processIds: result,
    commands: result
      .map((pid) => commandsByPid.get(pid))
      .filter((command): command is string => Boolean(command)),
    codexPids,
    daemonPids,
    multipleTmuxServers: !!currentServerPid && tmuxServers.has(currentServerPid) && tmuxServers.size > 1,
    tuiPids,
    resumeIds,
  };
}

interface DatabaseOwner { daemonPid: string; dbPath: string; dbIdentity: string | undefined }

async function processHoldsDatabase({ daemonPid, dbPath, dbIdentity }: DatabaseOwner): Promise<boolean | null> {
  if (!dbIdentity) return null;
  if (!isProcessAlive(daemonPid)) return false;
  if (process.platform === 'darwin') {
    // lsof matches the supplied pathname by device and inode. Consult it
    // only when two databases already claim this exact live connection.
    try {
      const { stdout } = await execFileAsync('lsof', ['-a', '-nP', '-p', daemonPid, '-Ff', dbPath],
        { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
      return /^f\d+$/m.test(stdout) && readSqliteRevision(dbPath)?.identity === dbIdentity;
    } catch (error) {
      const failure = error as { code?: number; stderr?: string };
      return failure.code === 1 && !failure.stderr?.trim() ? false : null;
    }
  }
  try {
    const dir = `/proc/${daemonPid}/fd`;
    return fs.readdirSync(dir).some(fd => {
      try {
        const file = fs.statSync(path.join(dir, fd), { bigint: true });
        return `${file.dev}:${file.ino}:${file.birthtimeNs}` === dbIdentity;
      } catch { return false; }
    });
  } catch { return null; }
}

export async function uniqueOpenDatabase(candidates: DatabaseOwner[]): Promise<number> {
  const open = await Promise.all(candidates.map(processHoldsDatabase));
  const index = open.indexOf(true);
  return !open.includes(null) && index === open.lastIndexOf(true) ? index : -1;
}
