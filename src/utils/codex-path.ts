import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';

/** Strip Windows extended-length \\?\ prefixes so Node realpathSync and git accept the path. */
export function stripExtendedPathPrefix(input: string): string {
  if (process.platform !== 'win32' || !input.startsWith('\\\\?\\')) return input;
  return input.startsWith('\\\\?\\UNC\\') ? '\\\\' + input.slice(8) : input.slice(4);
}

function resolveExistingDirectory(candidate?: string): string | null {
  if (!candidate) {
    return null;
  }

  try {
    const cleaned = stripExtendedPathPrefix(candidate);
    if (!fs.existsSync(cleaned)) {
      return null;
    }

    const resolved = fs.realpathSync(cleaned);
    const stats = fs.statSync(resolved);
    if (stats.isDirectory()) {
      return resolved;
    }
  } catch {
    // ignore resolution errors
  }

  return null;
}

export function getCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CODEX_HOME) {
    const resolved = resolveExistingDirectory(env.CODEX_HOME);
    if (!resolved) throw new Error(`CODEX_HOME (${env.CODEX_HOME}) does not exist or is not a directory.`);
    return resolved;
  }
  const candidates = [
    path.join(env.HOME || os.homedir(), '.codex'),
    path.join(env.HOME || os.homedir(), '.codex_home'),
  ];

  for (const candidate of candidates) {
    const resolved = resolveExistingDirectory(candidate);
    if (resolved) {
      return resolved;
    }
  }

  // A fresh install has no default home yet. Keep watching its canonical
  // location while Codex creates it; explicit overrides above remain strict.
  if (!fs.existsSync(candidates[0])) return canonicalDataPath(candidates[0]);

  throw new Error(
    'Unable to resolve Codex home. Set CODEX_HOME to the real directory or create ~/.codex (symlinked or not).'
  );
}

export function getSessionsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CODEX_SESSIONS_PATH) {
    const overridePath = resolveExistingDirectory(env.CODEX_SESSIONS_PATH);
    if (!overridePath) {
      throw new Error(
        `CODEX_SESSIONS_PATH (${env.CODEX_SESSIONS_PATH}) does not exist or is not a directory.`
      );
    }
    return overridePath;
  }

  const sessionsDir = path.join(getCodexHome(env), 'sessions');
  // Codex creates this lazily. The directory watcher waits for its creation
  // and the namespace remains the same when the first session appears.
  if (!fs.existsSync(sessionsDir)) return sessionsDir;
  const resolved = resolveExistingDirectory(sessionsDir);
  if (!resolved) {
    throw new Error(
      `Codex sessions directory not found under ${sessionsDir}. Ensure the directory exists and is readable.`
    );
  }

  return resolved;
}

/** Canonicalize existing parents too, so a not-yet-created sessions dir is stable. */
function canonicalDataPath(candidate: string): string {
  try { return fs.realpathSync(candidate); }
  catch {
    const absolute = path.resolve(candidate);
    const parent = path.dirname(absolute);
    return parent === absolute ? absolute : path.join(canonicalDataPath(parent), path.basename(absolute));
  }
}

/** Diagnostics can identify missing paths. A new observer must be able to open them. */
export function getCodexDataNamespace(env: NodeJS.ProcessEnv = process.env, { strict = false } = {}): string {
  let home: string;
  try { home = getCodexHome(env); }
  catch (error) {
    if (strict) throw error;
    home = canonicalDataPath(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'));
  }
  const sessions = strict ? getSessionsDir(env) : canonicalDataPath(env.CODEX_SESSIONS_PATH || path.join(home, 'sessions'));
  return createHash('sha256').update(JSON.stringify([home, sessions])).digest('hex').slice(0, 16);
}
