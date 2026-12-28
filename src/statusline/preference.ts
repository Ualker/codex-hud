import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writePrivateState } from '../utils/state-dir.js';

export const selection = { server: 'codex-hud', tool: 'statusline' };
export const recoveryHint = 'Check codex-hud --recover-preference --dry-run before retrying.';
type Preference = null | 'default' | typeof selection;
export type Change = {
  id: string; owner: number; previous: Preference; target: Exclude<Preference, null>;
  before: string; applied?: string;
};

export function provider(value: unknown): Preference {
  if (value == null || value === 'default') return value ?? null;
  if (isDeepStrictEqual(value, selection)) return selection;
  throw new Error('Another status line provider is configured');
}

// One journal per Codex home, even across different tmux servers/checkouts.
// Never copy the user layer, command line, thread or credentials into it.
export const journalPath = (home: string) => join(home, '.codex-hud-preference.json');

export function reserve(file: string, previous: Preference, target: Change['target'], before: string): Change {
  const change = { id: randomUUID(), owner: process.pid, previous, target, before };
  try {
    writeFileSync(file, JSON.stringify(change), { flag: 'wx', mode: 0o600, flush: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Pending HUD preference change. ' + recoveryHint);
    throw new Error('Cannot record the original status line preference. No preference changed.');
  }
  return change;
}

export function readChange(file: string): Change | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077) && stat.size < 8192) {
    let c: Change;
    try { c = JSON.parse(readFileSync(file, 'utf8')) as Change; }
    catch { throw new Error('Cannot read the pending HUD preference change. Check the Codex user configuration.'); }
    if (typeof c?.id === 'string' && Number.isSafeInteger(c.owner) && c.owner > 0 &&
        typeof c.before === 'string' && c.before && (c.applied === undefined || (typeof c.applied === 'string' && c.applied)) &&
        c.previous !== undefined && provider(c.target) && provider(c.previous) !== provider(c.target)) return c;
  }
  throw new Error('Cannot verify the pending HUD preference change. Check the Codex user configuration.');
}

export function confirmChange(file: string, change: Change, version: string) {
  if (readChange(file)?.id !== change.id) throw new Error('HUD preference owner changed');
  change.applied = version;
  writePrivateState(file, JSON.stringify(change));
}

export function forgetChange(file: string, change: Change) {
  if (readChange(file)?.id !== change.id) throw new Error('HUD preference owner changed');
  unlinkSync(file);
}
