/** Read and share evidence of connection ownership, independently of pane selection. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { getCodexDataNamespace } from '../utils/codex-path.js';
import { readSharedSnapshot, writeSharedSnapshot } from '../utils/shared-snapshot.js';
import { DaemonLedger, START_SLACK_MS, reviveLedgerSnapshot,
  type DaemonClient, type LedgerRow, type LedgerSnapshot } from './codex-daemon.js';
import { pidOfProcessUuid } from './process-probes.js';
import { invalidateInProcessTuis, logHistory, type LogHistory } from './in-process-tuis.js';
import { ledgerPredicate, ledgerPredicateForHistory, ledgerWindow } from './ledger-tail.js';
import { verifyLegacyDaemonLedger } from './legacy-daemon-ledger.js';
import { DEFAULT_LOOKBACK_DAYS } from './rollout-discovery.js';
import { querySqlite, readSqliteRevision } from './sqlite.js';
import { databaseCandidates } from './state-databases.js';

// Rows per ledger query and queries per refresh: the first refresh of a
// long-lived daemon catches up in bounded steps, later ones read only new rows.
const DAEMON_LEDGER_BATCH = 2000;
const DAEMON_LEDGER_MAX_BATCHES = 20;

// Both live and reconnect scans consume the same fields. Keep one record
// per line and only the leading span, never the unbounded log body.
const LEDGER_SELECT = `SELECT id, ts, ts_nanos, COALESCE(thread_id, ''), COALESCE(process_uuid, ''), COALESCE(target, ''),
  substr(replace(replace(replace(COALESCE(feedback_log_body, ''), char(10), ' '), char(13), ' '), char(31), ' '), 1, 1500)
FROM logs`;

function parseLedgerRows(output: string): LedgerRow[] | null {
  const rows: LedgerRow[] = [];
  for (const line of output.split('\n')) {
    if (!line) continue;
    const [idRaw, tsRaw, nanosRaw, threadId, processUuid, target, body] = line.split('\x1f');
    const id = Number(idRaw);
    const ts = Number(tsRaw);
    const nanos = Number(nanosRaw);
    // Never advance a watermark or pair a partial page on malformed evidence.
    if (!Number.isSafeInteger(id) || !Number.isFinite(ts) || body === undefined) return null;
    rows.push({ id, tsMs: ts * 1000 + (Number.isFinite(nanos) ? nanos / 1_000_000 : 0),
      threadId, processUuid, target, body });
  }
  return rows;
}

export class DatabaseLedger extends DaemonLedger {
  /** A complete, successful scan through the watermark of this exact revision. */
  revision: string | null = null;
  /** A budget-limited scan still has rows left in its original window. */
  catchingUp = false;
  /** Excludes cursor advances over unrelated writes in the same database. */
  lastEvidenceRowId = 0;
  sharedReadAt = Number.NEGATIVE_INFINITY;
  sharedWriteAt = Number.NEGATIVE_INFINITY;
  readonly sharedName: string;
  readonly databaseSharedName: string;
  readonly realPath: string;
  predecessor?: LedgerSnapshot;
  history?: LogHistory;

  historyReplaced(latest = logHistory(this.dbPath, this.dbIdentity)): boolean {
    return !!latest && !!this.history && latest !== this.history &&
      (latest.generation !== this.history.generation || conflictsWithHistory(latest, this.history.fingerprints));
  }

  constructor(
    daemonPid: string,
    readonly dbPath: string,
    readonly dbIdentity: string,
    readonly scope: string,
    readonly ownerStartedAt?: number
  ) {
    super(daemonPid);
    this.realPath = fs.realpathSync(dbPath);
    this.sharedName = `${scope}-ledger-${getCodexDataNamespace()}`;
    this.databaseSharedName = `${this.sharedName}-${path.basename(dbPath)}`;
  }
}
const daemonLedgers = new Map<string, DatabaseLedger>();

// Shared owners must be subject to exactly the same uniqueness check as
// local ones. Overwrite a withdrawn proof even if no pane can bind yet.
function reconcileReconnects(ledger: DatabaseLedger, now: number): void {
  if (ledger.scope !== 'daemon' || ledger.ownerStartedAt === undefined ||
    !ledger.revokeDuplicateReconnects(ledger.ownerStartedAt)) return;
  ledger.sharedWriteAt = -Infinity;
  shareDaemonLedger(ledger, now, new Set(ledger.connections.keys()));
}

// Codex keeps the newest 1000 thread-less rows per process and 1000 rows per
// thread, so a HUD started (or reloaded) late reads a pruned history: old
// connections seem to begin hours after their TUI, and the resume row of a
// long session is gone — the pane stayed unbound, or took the thread its
// connection had left. HUDs of one Codex home therefore pass their ledgers
// on through a state file: each folds it in once it knows its daemon's
// process, and writes the union back at most every LEDGER_SHARE_INTERVAL_MS.
const LEDGER_SHARE_INTERVAL_MS = 30_000;
const LEDGER_SHARE_MAX_AGE_MS = DEFAULT_LOOKBACK_DAYS * 86_400_000;
interface SharedDaemonLedger {
  dbPath: string;
  dbIdentity: string;
  fingerprints?: LogHistory['fingerprints'];
  ledger: LedgerSnapshot;
  /** Kept across the first write by a reconnected sibling. */
  predecessor?: LedgerSnapshot;
}

function conflictsWithHistory(history: LogHistory | undefined, saved?: LogHistory['fingerprints']): boolean {
  if (!history || !saved) return false;
  return Object.entries(history.fingerprints).some(([id, hash]) => Object.hasOwn(saved, id) && saved[id] !== hash);
}

/** Retire both names before a restored database can grow past an old cursor. */
function discardSharedHistory(ledger: DatabaseLedger, nowMs: number): void {
  for (const name of [ledger.sharedName, ledger.databaseSharedName]) {
    const sharedPath = readSharedSnapshot(name, LEDGER_SHARE_MAX_AGE_MS,
      raw => (raw as Partial<SharedDaemonLedger> | null)?.dbPath ?? null, nowMs);
    if (sharedPath === ledger.dbPath) writeSharedSnapshot(name, null, nowMs);
  }
}

async function mergeSharedDaemonLedger(
  ledger: DatabaseLedger, watermark: number, nowMs: number, clients?: readonly DaemonClient[]
): Promise<void> {
  if (!ledger.processUuid || nowMs - ledger.sharedReadAt < LEDGER_SHARE_INTERVAL_MS) {
    return;
  }
  ledger.sharedReadAt = nowMs;
  try {
    // The namespace file also carries pre-upgrade evidence. A separate file
    // lets concurrent live schema versions retain their pruned connections.
    for (const name of [ledger.sharedName, ledger.databaseSharedName]) {
      const shared = readSharedSnapshot(
        name,
        LEDGER_SHARE_MAX_AGE_MS,
        (raw) => {
          const value = (raw ?? {}) as Partial<SharedDaemonLedger>;
          if (value.dbPath !== ledger.dbPath) return null;
          const legacy = !Object.hasOwn(value, 'dbIdentity');
          if (!legacy && value.dbIdentity !== ledger.dbIdentity) return null;
          if (conflictsWithHistory(ledger.history, value.fingerprints)) return null;
          const snapshot = reviveLedgerSnapshot(value.ledger,
            value.ledger?.processUuid === ledger.processUuid ? ledger.ownerStartedAt : undefined);
          if (!snapshot || snapshot.lastRowId > watermark) return null;
          const current = snapshot.processUuid === ledger.processUuid;
          const prior = current ? reviveLedgerSnapshot(value.predecessor) : snapshot;
          if (!legacy && ledger.scope === 'daemon' && prior && prior.processUuid !== ledger.processUuid &&
            prior.lastRowId <= watermark && ledger.ownerStartedAt !== undefined && prior.connections.length &&
            prior.connections.every(([, c]) => c.lastMs < ledger.ownerStartedAt!) &&
            prior.lastRowId >= (ledger.predecessor?.lastRowId ?? 0)) {
            prior.connectedAtMs = prior.connectedAtMs.filter(([, at]) => at < ledger.ownerStartedAt!);
            ledger.predecessor = prior;
          }
          return current ? { snapshot, legacy } : null;
        },
        nowMs
      );
      if (!shared) continue;
      // An in-process TUI requires a single connection even when a second
      // one has lost every request row used to check the old snapshot.
      if (shared.legacy && ledger.scope !== 'daemon' &&
        shared.snapshot.connections.filter(([, c]) => c.client === 'codex-tui').length !== 1) continue;
      const facts = shared.legacy ? await verifyLegacyDaemonLedger(ledger.dbPath, shared.snapshot,
        ledger.scope === 'daemon' ? clients : [], ledger.connectedAtMs) : shared.snapshot;
      if (!facts || (shared.legacy && readSqliteRevision(ledger.dbPath)?.identity !== ledger.dbIdentity)) continue;
      const before = ledger.snapshot();
      ledger.merge(facts);
      if (!isDeepStrictEqual(before, ledger.snapshot())) {
        ledger.revision = null;
        reconcileReconnects(ledger, nowMs);
      }
    }
  } catch {
    // Sharing is an aid; binding must never depend on it.
  }
}

export function shareDaemonLedger(
  ledger: DatabaseLedger,
  nowMs: number,
  retainedConnections: ReadonlySet<number>
): void {
  if (ledger.catchingUp || !ledger.processUuid || nowMs - ledger.sharedWriteAt < LEDGER_SHARE_INTERVAL_MS) {
    return;
  }
  ledger.sharedWriteAt = nowMs;
  try {
    ledger.prune(nowMs, retainedConnections);
    const snapshot = ledger.snapshot();
    if (snapshot) {
      const name = databaseCandidates('logs').length > 1 ? ledger.databaseSharedName : ledger.sharedName;
      writeSharedSnapshot(name,
        { dbPath: ledger.dbPath, dbIdentity: ledger.dbIdentity, ledger: snapshot,
          fingerprints: ledger.history?.fingerprints,
          ...(ledger.predecessor ? { predecessor: ledger.predecessor } : {}) } satisfies SharedDaemonLedger, nowMs);
    }
  } catch {
    // Sharing is an aid; binding must never depend on it.
  }
}

/**
 * Bring the connection ledger of a managed daemon up to date (see
 * codex-daemon.ts). Only rows after the last one seen are read. Returns null
 * when no logs database is readable.
 */
export async function refreshDaemonLedger(
  dbPath: string,
  daemonPid: string,
  sinceMs: number,
  nowMs: number,
  scope: string,
  previous?: DatabaseLedger,
  clients?: readonly DaemonClient[],
  ownerStartedAt?: number
): Promise<DatabaseLedger | null> {
  const before = readSqliteRevision(dbPath);
  if (!before || !/^\d+$/.test(daemonPid)) {
    return null;
  }

  const key = `${dbPath}\n${daemonPid}\n${scope}`;
  ownerStartedAt ??= previous?.scope === scope && previous.daemonPid === daemonPid ? previous.ownerStartedAt : undefined;
  const pinned = previous?.dbPath === dbPath && previous.scope === scope && previous.daemonPid === daemonPid
    ? previous : undefined;
  let ledger = daemonLedgers.get(key) ?? pinned;
  const history = logHistory(dbPath, before.identity);
  // A restore may reuse the inode, process UUID and a *higher* MAX(id).
  // Apply the TUI scan's proof before accepting an unchanged revision.
  if (ledger?.dbIdentity === before.identity && ledger.historyReplaced(history)) {
    discardSharedHistory(ledger, nowMs);
    ledger = undefined;
  }
  if (!ledger || ledger.dbIdentity !== before.identity || ledger.ownerStartedAt !== ownerStartedAt) {
    daemonLedgers.delete(key);
    try {
      ledger = new DatabaseLedger(daemonPid, dbPath, before.identity, scope, ownerStartedAt);
    } catch {
      return null;
    }
  }
  if (history) ledger.history = history;
  if (before.version !== null && before.version === ledger.revision) {
    await mergeSharedDaemonLedger(ledger, ledger.lastRowId, nowMs, clients);
    return ledger;
  }
  ledger.revision = null;

  const sinceSeconds = Math.max(0, Math.floor(sinceMs / 1000));
  // The time index covers whole seconds. Split a daemon's birth second at
  // the same instant as file connects and the predecessor's history scan.
  const birth = scope === 'daemon' && ownerStartedAt !== undefined && ownerStartedAt % 1000
    ? `AND ts * 1000 + COALESCE(ts_nanos, 0) / 1000000.0 >= ${ownerStartedAt}` : '';
  // Advance across unrelated rows too. Otherwise a quiet TUI rereads all
  // traffic from busy neighbours on every poll. Bound the scan to this
  // watermark so writes during the read are picked up next time.
  const window = await ledgerWindow(dbPath, before.version, ledger.lastRowId, daemonPid, scope === 'daemon');
  if (!window) return null;
  const { watermark } = window;
  if (watermark < ledger.lastRowId) {
    discardSharedHistory(ledger, nowMs);
    invalidateInProcessTuis(dbPath);
    daemonLedgers.delete(key);
    try {
      ledger = new DatabaseLedger(daemonPid, dbPath, before.identity, scope, ownerStartedAt);
    } catch {
      return null;
    }
    if (history) ledger.history = history;
  }
  const stagedPages: LedgerRow[][] = [];
  let cursor = window.skip ? Math.max(ledger.lastRowId, watermark) : ledger.lastRowId;
  let lastEvidenceRowId = ledger.lastEvidenceRowId;
  for (let batch = 0; batch < DAEMON_LEDGER_MAX_BATCHES && cursor < watermark; batch++) {
    const sql = `${LEDGER_SELECT}
WHERE id > ${cursor}
  AND id <= ${watermark}
  AND ts >= ${sinceSeconds} ${birth}
  AND ${ledgerPredicate(daemonPid, scope === 'daemon')}
ORDER BY id
LIMIT ${DAEMON_LEDGER_BATCH}
`.trim();
    const output = await querySqlite(dbPath, [sql]);
    if (output === null) {
      return null;
    }

    const rows = parseLedgerRows(output);
    if (!rows) return null;
    stagedPages.push(rows);
    if (rows.length) {
      const batchTip = rows[rows.length - 1].id;
      lastEvidenceRowId = Math.max(lastEvidenceRowId, batchTip);
      cursor = Math.max(cursor, batchTip);
    }
    if (rows.length < DAEMON_LEDGER_BATCH) {
      cursor = Math.max(cursor, watermark);
      break;
    }
  }
  // Recover shared identity before pairing; prune only after identifying
  // the connections of surviving clients, including long-idle ones.
  const after = readSqliteRevision(dbPath);
  if (!after || after.identity !== before.identity) {
    daemonLedgers.delete(key);
    return null;
  }
  for (const rows of stagedPages) ledger.ingest(rows);
  ledger.lastRowId = Math.max(ledger.lastRowId, cursor);
  ledger.lastEvidenceRowId = Math.max(ledger.lastEvidenceRowId, lastEvidenceRowId);
  // A machine-wide process table can contain many daemons belonging to
  // other accounts. Only a proven daemon or an unfinished scan uses a slot.
  if (!daemonLedgers.has(key) && (ledger.processUuid || ledger.lastRowId < watermark)) {
    if (daemonLedgers.size >= 4) daemonLedgers.delete(daemonLedgers.keys().next().value!);
    daemonLedgers.set(key, ledger);
  }
  const needsReconciliation = ledger.catchingUp || stagedPages.length > 0;
  ledger.catchingUp = ledger.lastRowId < watermark;
  if (ledger.catchingUp) return ledger;
  if (after.version === before.version) ledger.revision = after.version;
  if (needsReconciliation) reconcileReconnects(ledger, nowMs);
  await mergeSharedDaemonLedger(ledger, watermark, nowMs, clients);
  return ledger;
}

interface ReconnectHistory {
  previous: Map<string, DaemonLedger>;
  transcripts: Map<string, Set<string>>;
}

interface ReconnectScan extends ReconnectHistory {
  key: string;
  atMs: number;
  cursor: number;
  watermark: number;
  connects: Map<string, number>;
}

// Keep only compacted history between polls. A live daemon may log initialize
// and its first resume on separate polls, so never cache the resulting pairs.
const reconnectCache = new WeakMap<DatabaseLedger, ReconnectScan>();
const RECONNECT_PAGES_PER_REFRESH = 5;

function ingestReconnectPage(
  scan: ReconnectScan, rows: LedgerRow[], starts: ReadonlyMap<string, number>, daemonStartedAtMs: number
): void {
  const byProcess = new Map<DaemonLedger, LedgerRow[]>();
  for (const row of rows) {
    const pid = pidOfProcessUuid(row.processUuid);
    if (!pid || row.tsMs >= daemonStartedAtMs) continue;
    if (row.body.startsWith('connected app-server')) {
      scan.connects.set(pid, Math.max(scan.connects.get(pid) ?? 0, row.tsMs));
    } else if (row.body.startsWith('app_server.request{') ||
      row.body.startsWith('composing running thread resume response thread_id=')) {
      let book = scan.previous.get(row.processUuid);
      if (!book) {
        book = new DaemonLedger(pid);
        scan.previous.set(row.processUuid, book);
      }
      const page = byProcess.get(book);
      if (page) page.push(row);
      else byProcess.set(book, [row]);
    } else if (row.threadId && row.tsMs >= (starts.get(pid) ?? Infinity)) {
      const tokens = row.body.split(/\s+/);
      const recap = row.target === 'codex_tui::app::recap' && row.body.startsWith('failed to generate thread recap ');
      const transcript = row.target === 'codex_tui::app::history_pagination' &&
        row.body.startsWith('loading older transcript history page ') && tokens.includes('overlay=false');
      if ((recap || transcript) && tokens.includes(`thread_id=${row.threadId}`)) {
        const ids = scan.transcripts.get(pid) ?? new Set<string>();
        ids.add(row.threadId);
        scan.transcripts.set(pid, ids);
      }
    }
  }
  for (const [book, page] of byProcess) book.ingest(page);
}

export async function readReconnectHistory(
  ledger: DatabaseLedger,
  clients: readonly DaemonClient[],
  now: number,
  fileConnects: ReadonlyMap<string, number>
): Promise<ReconnectHistory | 'catching-up' | null> {
  const { dbPath, processUuid, ownerStartedAt: daemonStartedAtMs, predecessor } = ledger;
  if (daemonStartedAtMs === undefined || !processUuid) return null;
  const oldClients = clients.filter(c => c.startMs < daemonStartedAtMs - START_SLACK_MS)
    .sort((a, b) => Number(a.pid) - Number(b.pid));
  if (oldClients.length === 0) return null;
  const key = JSON.stringify([ledger.processUuid, predecessor?.processUuid, predecessor?.lastRowId,
    oldClients.map(c => [c.pid, c.startMs, c.resumeId, fileConnects.get(c.pid)])]);
  let scan = reconnectCache.get(ledger);
  if (!scan || scan.key !== key || now < scan.atMs || now - scan.atMs >= 60_000) {
    // Fix the upper bound once. Activity on the new daemon cannot keep this
    // scan chasing a moving tip. A replaced ledger gets a fresh scan.
    scan = { key, atMs: now, cursor: 0, watermark: ledger.lastRowId,
      previous: new Map(), transcripts: new Map(), connects: new Map() };
    if (predecessor) {
      const book = new DaemonLedger(pidOfProcessUuid(predecessor.processUuid)!);
      book.processUuid = predecessor.processUuid;
      book.merge(predecessor);
      scan.previous.set(predecessor.processUuid, book);
    }
    reconnectCache.set(ledger, scan);
  } else if (scan.cursor >= scan.watermark) return scan;

  const starts = new Map(oldClients.map(client => [client.pid, client.startMs]));
  const since = Math.floor((Math.min(...starts.values()) - START_SLACK_MS) / 1000);
  for (let page = 0; page < RECONNECT_PAGES_PER_REFRESH && scan.cursor < scan.watermark; page++) {
    const output = await querySqlite(dbPath, [`${LEDGER_SELECT}
      WHERE id > ${scan.cursor} AND id <= ${scan.watermark}
        AND ts >= ${since} AND ts <= ${Math.floor(daemonStartedAtMs / 1000)}
        AND process_uuid <> '${processUuid.replaceAll("'", "''")}'
        AND (${ledgerPredicateForHistory}
          OR (thread_id IS NOT NULL AND target IN ('codex_tui::app::recap', 'codex_tui::app::history_pagination')))
      ORDER BY id LIMIT ${DAEMON_LEDGER_BATCH}`]);
    const rows = output === null ? null : parseLedgerRows(output);
    if (!rows || readSqliteRevision(dbPath)?.identity !== ledger.dbIdentity) return null;
    ingestReconnectPage(scan, rows, starts, daemonStartedAtMs);
    scan.cursor = rows.length < DAEMON_LEDGER_BATCH ? scan.watermark : rows[rows.length - 1].id;
    scan.atMs = now;
  }
  if (scan.cursor < scan.watermark) return 'catching-up';

  for (const [pid, at] of fileConnects) {
    if (at < daemonStartedAtMs && starts.has(pid)) scan.connects.set(pid, Math.max(scan.connects.get(pid) ?? 0, at));
  }
  for (const book of scan.previous.values()) {
    for (const [pid, at] of scan.connects) book.recordConnect(pid, at);
  }
  return scan;
}
