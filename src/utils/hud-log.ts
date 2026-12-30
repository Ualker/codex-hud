/**
 * Diagnostic logging that never writes to the HUD pane.
 *
 * The HUD owns its terminal: anything printed to stdout/stderr lands inside
 * the rendered frame and corrupts it until the next repaint. Diagnostics go to
 * a file instead, named by CODEX_HUD_LOG_FILE or, when that is unset, a
 * per-user default. Dropping them by default meant an uncaught exception left
 * no trace anywhere — not on screen, not on disk. Set CODEX_HUD_LOG_FILE=off
 * to keep the old silence. User-visible failure states stay on the
 * collector-health and tracking-error lines, which render inside the frame.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ensurePrivateDirectory } from './state-dir.js';

// A repeating failure must not grow the log without bound; the file restarts
// once it reaches this size (old contents are diagnostic, not precious).
const LOG_SIZE_LIMIT_BYTES = 5 * 1024 * 1024;

const LOG_FILE_NAME = 'hud.log';
const IS_WINDOWS = process.platform === 'win32';
const safeOpenMask = (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

/**
 * Candidate log files, most preferred first. The last default uses the
 * temp dir, which is per-user on macOS and always writable — the earlier
 * candidates can be missing or owned by another user, and a diagnostics path
 * that silently fails is the problem this default exists to fix.
 */
function logFileCandidates(): string[] {
  const configured = process.env.CODEX_HUD_LOG_FILE;
  if (configured) return configured.toLowerCase() === 'off' ? [] : [configured];
  const home = os.homedir();
  const candidates: string[] = [];
  if (process.platform === 'darwin' && home) {
    candidates.push(path.join(home, 'Library', 'Logs', 'codex-hud'));
  }
  const xdgState = process.env.XDG_STATE_HOME;
  if (xdgState) {
    candidates.push(path.join(xdgState, 'codex-hud'));
  } else if (IS_WINDOWS && process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'codex-hud'));
  } else if (home) {
    candidates.push(path.join(home, '.local', 'state', 'codex-hud'));
  }
  candidates.push(path.join(os.tmpdir(), `codex-hud-${process.getuid?.() ?? os.userInfo().username}`));
  return candidates.map(dir => path.join(dir, LOG_FILE_NAME));
}

// Resolved once: the directory probe costs a few syscalls and the answer
// cannot change for the life of the process.
let resolvedTarget: string | null | undefined;

function logFilePath(): string | null {
  if (process.env.CODEX_HUD_LOG_FILE) return logFileCandidates()[0] ?? null;

  if (resolvedTarget !== undefined) {
    return resolvedTarget;
  }

  resolvedTarget = null;
  for (const file of logFileCandidates()) {
    const dir = path.dirname(file);
    try {
      ensurePrivateDirectory(dir);
      fs.accessSync(dir, fs.constants.W_OK);
      resolvedTarget = file;
      break;
    } catch {
      // Try the next candidate.
    }
  }
  return resolvedTarget;
}

/** Read history without creating or chmodding the writer's directories or files. */
export async function readHudLogTail(): Promise<{ file?: string; lines: string[] } | null> {
  const candidates = logFileCandidates();
  if (!candidates.length) return null;
  for (const file of candidates) {
    let handle: fs.promises.FileHandle | undefined;
    try {
      if (!process.env.CODEX_HUD_LOG_FILE) {
        const dir = await fs.promises.lstat(path.dirname(file));
        if (!dir.isDirectory() || (process.getuid && dir.uid !== process.getuid())) continue;
      }
      handle = await fs.promises.open(file, fs.constants.O_RDONLY | safeOpenMask);
      const stat = await handle.stat();
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) continue;
      const lines: string[] = [];
      const start = Math.max(0, stat.size - LOG_SIZE_LIMIT_BYTES);
      for await (const line of handle.readLines({ start, autoClose: false })) {
        if (lines.length === 5) lines.shift();
        lines.push(line.slice(0, 300));
      }
      return { file, lines };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      if (!process.env.CODEX_HUD_LOG_FILE && (code === 'EACCES' || code === 'EPERM')) continue;
      throw error;
    } finally {
      await handle?.close();
    }
  }
  // With no existing default log, the writer has not selected a location.
  return { file: process.env.CODEX_HUD_LOG_FILE, lines: [] };
}

export function logHudError(scope: string, error: unknown): void {
  const target = logFilePath();
  if (!target) {
    return;
  }

  const message =
    error instanceof Error ? error.stack ?? error.message : String(error);
  let fd: number | undefined;
  try {
    // Never wait for a reader if a FIFO was substituted for the log.
    fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT |
      safeOpenMask, 0o600);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) return;
    if (!IS_WINDOWS) fs.fchmodSync(fd, 0o600);
    if (stat.size >= LOG_SIZE_LIMIT_BYTES) {
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, `${new Date().toISOString()} [hud-log] previous contents truncated at ${LOG_SIZE_LIMIT_BYTES} bytes\n`);
    }
    fs.writeSync(fd, `${new Date().toISOString()} [${scope}] ${message}\n`);
  } catch {
    // Logging must never break the HUD.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
