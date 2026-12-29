import * as fs from 'fs';
import * as path from 'path';
import { getCodexHome } from '../utils/codex-path.js';
import { readTextSync } from '../utils/regular-file.js';
import { tmuxServer } from '../utils/tmux-server.js';

interface PaneSnapshot {
  threadId: string;
  nonce: bigint;
  server: string | null;
}

const SHELL_SNAPSHOTS_SUBDIR = 'shell_snapshots';

function parseSnapshotFilename(filename: string): { threadId: string; nonce: bigint } | null {
  const match = filename.match(/^([a-f0-9-]+)\.(\d+)\.[^.]+$/);
  if (!match) {
    return null;
  }

  try {
    return {
      threadId: match[1],
      nonce: BigInt(match[2]),
    };
  } catch {
    return null;
  }
}

interface SnapshotOwner { pane: string; server: string | null }
export interface CachedSnapshot { version: string; owner: SnapshotOwner | null }

function snapshotVersion(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function readSnapshotOwner(file: string, version: string, cache: Map<string, CachedSnapshot>): SnapshotOwner | null {
  const cached = cache.get(file);
  if (cached?.version === version) return cached.owner;
  const body = readTextSync(file);
  if (snapshotVersion(fs.statSync(file, { bigint: true })) !== version) return null;
  const assignments = /^(?:(?:export|(?:declare|typeset)\s+-[a-zA-Z]*x[a-zA-Z]*)\s+)?(TMUX|TMUX_PANE)=(?:'([^'\n]*)'|"([^"\n]*)"|([^\n]*))/gm;
  let pane = '', serverValue: string | undefined;
  for (const match of body.matchAll(assignments)) {
    const value = (match[2] ?? match[3] ?? match[4]).trim();
    if (match[1] === 'TMUX') serverValue = value;
    else pane = value;
  }
  const server = tmuxServer(serverValue);
  const owner = pane && (serverValue === undefined || server) ? { pane, server } : null;
  cache.set(file, { version, owner });
  return owner;
}

function snapshotTimestampFromNonce(nonce: bigint): Date | null {
  const milliseconds = nonce / 1_000_000n;
  const timestamp = Number(milliseconds);
  const minReasonableTimestamp = Date.UTC(2020, 0, 1);
  const maxReasonableTimestamp = Date.UTC(2100, 0, 1);

  if (
    !Number.isSafeInteger(timestamp) ||
    timestamp < minReasonableTimestamp ||
    timestamp > maxReasonableTimestamp
  ) {
    return null;
  }

  return new Date(timestamp);
}

export function findSnapshotForPane(
  pane: string, server: string | null, since: number, cache: Map<string, CachedSnapshot>,
  acceptedLegacy: string | null, scopedHighWater: bigint | null, multipleServers: boolean
): PaneSnapshot | 'ambiguous' | null {
  const dir = path.join(getCodexHome(), SHELL_SNAPSHOTS_SUBDIR);
  let files: Set<string>;
  try { files = new Set(fs.readdirSync(dir).map(name => path.join(dir, name))); }
  catch { cache.clear(); return null; }
  for (const file of cache.keys()) if (!files.has(file)) cache.delete(file);

  let exact: PaneSnapshot | null = null, legacy: PaneSnapshot | null = null;
  let foreign = false, ambiguous = false;
  for (const file of files) {
    const parsed = parseSnapshotFilename(path.basename(file));
    if (!parsed || (scopedHighWater !== null && parsed.nonce <= scopedHighWater)) continue;
    const created = snapshotTimestampFromNonce(parsed.nonce)?.getTime();
    if (created !== undefined && created < since) continue;
    try {
      const stat = fs.statSync(file, { bigint: true });
      if (!stat.isFile() || (created === undefined && Number(stat.mtimeMs) < since)) continue;
      const owner = readSnapshotOwner(file, snapshotVersion(stat), cache);
      if (!owner || owner.pane !== pane) continue;
      const candidate = { ...parsed, server: owner.server };
      if (owner.server) {
        if (owner.server !== server) foreign = true;
        else if (!exact || candidate.nonce > exact.nonce) exact = candidate;
      } else {
        if (legacy && legacy.threadId !== candidate.threadId) ambiguous = true;
        if (!legacy || candidate.nonce > legacy.nonce) legacy = candidate;
      }
    } catch { cache.delete(file); } // The writer can retire a snapshot during discovery.
  }
  if (exact) return exact;
  if (foreign || (legacy && multipleServers)) return 'ambiguous';
  // Outside a known server, older single-pane installs can advance a binding
  // they have already witnessed. A cold reader cannot choose among threads.
  return ambiguous && (server !== null || !acceptedLegacy) ? 'ambiguous' : legacy;
}
