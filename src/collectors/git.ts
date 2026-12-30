/**
 * Git status collector
 * Phase 3: Extended with ahead/behind sync status and file change counts
 */

import { execFile } from 'child_process';
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { GitStatus } from '../types.js';
import { startProbe } from '../utils/probe-latency.js';
import { collectSharedSnapshot, readSharedSnapshot } from '../utils/shared-snapshot.js';
import { isRecord } from '../protocol/tool-call.js';
import { stripExtendedPathPrefix } from '../utils/codex-path.js';

const GIT_STATUS_ARGS = [
  'status',
  '--porcelain=v2',
  '--branch',
  '--untracked-files=normal',
];
const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
export const GIT_CACHE_TTL_MS = 5000;
export const BRANCH_TTL_MS = 3500;

export function emptyGitStatus(): GitStatus {
  return {
    branch: null,
    isDirty: false,
    isGitRepo: false,
    ahead: 0,
    behind: 0,
    modified: 0,
    added: 0,
    deleted: 0,
    untracked: 0,
  };
}

function gitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  };
}

function isNotRepositoryError(stderr: string): boolean {
  return (
    stderr.includes('not a git repository') ||
    stderr.includes('must be run in a work tree')
  );
}

function gitShareKey(directory: string): string {
  return 'git-' + createHash('md5').update(directory).digest('hex').slice(0, 12);
}

function isGitStatus(raw: unknown): raw is GitStatus {
  return isRecord(raw) && typeof raw.isGitRepo === 'boolean' && typeof raw.isDirty === 'boolean' &&
    (raw.branch === null || typeof raw.branch === 'string') &&
    ['ahead', 'behind', 'modified', 'added', 'deleted', 'untracked'].every(k => Number.isSafeInteger(raw[k]));
}

const reviveGitStatus = (value: unknown) => isGitStatus(value) ? value : null;
const gitExec = promisify(execFile);
const detachedLabel = (oid: string) => oid.slice(0, 7);

export function sharedGitStatus(cwd: string, directory: string): Promise<GitStatus> {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return collectGitStatusAsync(cwd);
  return collectSharedSnapshot(gitShareKey(directory), GIT_CACHE_TTL_MS, reviveGitStatus, () => collectGitStatusAsync(cwd));
}

// The native footer should never trigger a worktree scan. Use a fresh
// companion snapshot if available and share only the cheap HEAD probe otherwise.
async function readHead(cwd: string, signal?: AbortSignal): Promise<{ branch: string | null }> {
  signal?.throwIfAborted();
  const dir = stripExtendedPathPrefix(cwd);
  const options = { cwd: dir, timeout: 1200, maxBuffer: 8192, env: gitEnvironment(), signal, windowsHide: true };
  try {
    const { stdout } = await gitExec('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], options);
    return { branch: stdout.trim() };
  } catch (error) {
    const { code, stderr } = error as { code?: number; stderr?: string };
    if (isNotRepositoryError(stderr ?? '')) return { branch: null };
    if (code !== 1) throw error;
    // A detached HEAD has no symbolic name. Match the full status display
    // without reading the worktree or changing the normal one-probe path.
    signal?.throwIfAborted();
    const { stdout } = await gitExec('git', ['rev-parse', '--verify', 'HEAD'], options);
    return { branch: detachedLabel(stdout.trim()) };
  }
}

export async function footerBranch(cwd: string, managed: boolean, signal?: AbortSignal): Promise<string | undefined> {
  const dir = stripExtendedPathPrefix(cwd);
  if (!managed || process.env.GIT_DIR || process.env.GIT_WORK_TREE) return (await readHead(dir, signal)).branch ?? undefined;
  const key = gitShareKey(await realpath(dir));
  signal?.throwIfAborted();
  const full = readSharedSnapshot(key, BRANCH_TTL_MS, reviveGitStatus);
  if (full) return full.branch ?? undefined;
  const head = await collectSharedSnapshot(key + '-head', BRANCH_TTL_MS, raw =>
    isRecord(raw) && (raw.branch === null || typeof raw.branch === 'string') ? { branch: raw.branch } : null,
    () => readHead(dir, signal), signal);
  return head.branch ?? undefined;
}

/**
 * Parse the single porcelain-v2 status call used by the live HUD.
 */
export function parsePorcelainV2Status(output: string): GitStatus {
  const status = {
    ...emptyGitStatus(),
    isGitRepo: true,
  };
  let head = '';
  let oid = '';

  for (const line of output.split(/\r?\n/)) {
    if (!line) {
      continue;
    }
    if (line.startsWith('# branch.head ')) {
      head = line.slice('# branch.head '.length).trim();
      continue;
    }
    if (line.startsWith('# branch.oid ')) {
      oid = line.slice('# branch.oid '.length).trim();
      continue;
    }
    if (line.startsWith('# branch.ab ')) {
      const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(line);
      if (match) {
        status.ahead = Number(match[1]);
        status.behind = Number(match[2]);
      }
      continue;
    }

    if (line.startsWith('? ')) {
      status.untracked++;
      status.isDirty = true;
      continue;
    }
    if (line.startsWith('! ') || line.startsWith('# ')) {
      continue;
    }

    const recordKind = line[0];
    if (recordKind !== '1' && recordKind !== '2' && recordKind !== 'u') {
      continue;
    }
    const xy = line.split(' ', 3)[1] ?? '..';
    const indexStatus = xy[0] ?? '.';
    const workTreeStatus = xy[1] ?? '.';
    status.isDirty = true;

    if (
      indexStatus === 'M' ||
      workTreeStatus === 'M' ||
      indexStatus === 'T' ||
      workTreeStatus === 'T' ||
      indexStatus === 'R' ||
      indexStatus === 'C' ||
      recordKind === 'u'
    ) {
      status.modified++;
    } else if (indexStatus === 'A') {
      status.added++;
    } else if (indexStatus === 'D' || workTreeStatus === 'D') {
      status.deleted++;
    } else {
      status.modified++;
    }
  }

  status.branch =
    head && head !== '(detached)'
      ? head
      : oid && oid !== '(initial)'
        ? detachedLabel(oid)
        : null;
  return status;
}

/**
 * Non-blocking live collector. Exactly one Git process is spawned per refresh.
 */
export function collectGitStatusAsync(cwd?: string): Promise<GitStatus> {
  return new Promise((resolve, reject) => {
    const finishProbe = startProbe('git');
    execFile(
      'git',
      GIT_STATUS_ARGS,
      {
        cwd: stripExtendedPathPrefix(cwd || process.cwd()),
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        env: gitEnvironment(),
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        finishProbe();
        if (!error) {
          resolve(parsePorcelainV2Status(stdout));
          return;
        }
        if (isNotRepositoryError(stderr)) {
          resolve(emptyGitStatus());
          return;
        }
        reject(
          new Error(
            stderr.trim() ||
            error.message ||
            'Unable to collect Git status'
          )
        );
      }
    );
  });
}
