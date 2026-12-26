/** Keep return addresses scoped to an attached client and both pane IDs.
 * Titles, labels and working directories never enter the tmux option. */
export interface HistoryAddress {
  id: string;
  tmuxSession: string;
  tmuxPane: string;
  main: string;
}

export interface HistoryEntry extends HistoryAddress {
  at: number;
  origin: string;
}

type Visit = HistoryAddress & { at: number };
type Trail = { key: string; entries: Visit[] };
const HISTORY_LIMIT = 8;
const HISTORY_MAX_AGE = 24 * 60 * 60_000;
const MAX_ENCODED = 16_384;
export const historyOption = '@codex_hud_previous';

export function historyKey(namespace: string, client: string, target: HistoryAddress): string {
  return JSON.stringify([namespace, client, target.id, target.tmuxSession, target.tmuxPane, target.main]);
}

function readTrails(encoded: string, now: number): Trail[] {
  if (!encoded || encoded.length > MAX_ENCODED) return [];
  let saved: unknown;
  try { saved = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')); }
  catch { return []; }
  if (!Array.isArray(saved)) return [];
  const trails: Trail[] = [];
  for (const item of saved.slice(0, HISTORY_LIMIT)) {
    if (typeof item?.key !== 'string' || !Array.isArray(item.entries)) continue;
    const entries: Visit[] = [];
    for (const visit of item.entries.slice(0, HISTORY_LIMIT)) {
      if (typeof visit?.id !== 'string' || !visit.id || typeof visit.tmuxSession !== 'string' || !visit.tmuxSession ||
        typeof visit.tmuxPane !== 'string' || !/^%\d+$/.test(visit.tmuxPane) ||
        typeof visit.main !== 'string' || !/^%\d+$/.test(visit.main) ||
        !Number.isSafeInteger(visit.at) || visit.at > now || now - visit.at >= HISTORY_MAX_AGE) continue;
      const { id, tmuxSession, tmuxPane, main, at } = visit;
      entries.push({ id, tmuxSession, tmuxPane, main, at });
    }
    if (entries.length) trails.push({ key: item.key, entries });
  }
  return trails;
}

export function readHistory(encoded: string, origin: string, now = Date.now()): HistoryEntry[] {
  const entries = readTrails(encoded, now).find(t => t.key === origin)?.entries ?? [];
  return entries.map(entry => ({ ...entry, origin }));
}

/** Carry the active client's trail across sessions. Keep other clients'
 * trails intact and drop least recent visits first when space is scarce. */
export function recordVisit(encoded: string, key: string, destination: string,
  source: HistoryAddress | undefined, older: HistoryEntry[], now = Date.now()): string {
  const trails = readTrails(encoded, now).filter(t => t.key !== key);
  if (source) {
    const entries: Visit[] = [{ ...source, at: now }];
    for (const { id, tmuxSession, tmuxPane, main, at } of older) {
      if (tmuxSession !== destination && tmuxSession !== source.tmuxSession && entries.length < HISTORY_LIMIT)
        entries.push({ id, tmuxSession, tmuxPane, main, at });
    }
    trails.unshift({ key, entries });
    trails.length = Math.min(trails.length, HISTORY_LIMIT);
  }
  while (trails.length) {
    const value = Buffer.from(JSON.stringify(trails)).toString('base64');
    if (value.length <= MAX_ENCODED) return value;
    if (trails.length === 1 && trails[0].entries.length > 1) trails[0].entries.pop();
    else trails.pop();
  }
  return '';
}
