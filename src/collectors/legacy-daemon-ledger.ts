import {
  CONNECT_TOLERANCE_MS, START_SLACK_MS, STARTUP_WINDOW_MS,
  mapConnectionsToClients, parseConnectionSpan, type DaemonClient, type DaemonConnection, type LedgerSnapshot,
} from './codex-daemon.js';
import { getProcessStartTimesMs } from './process-start-times.js';
import { querySqlite } from './sqlite.js';

// Older HUDs saved the database path but no file identity. Limit this one-off
// proof to specific seconds and a bounded result even for malformed snapshots.
const MAX_CONNECTIONS = 256;
const MAX_PROOF_ROWS = 1024;

function exactOwners(
  connections: ReadonlyMap<number, DaemonConnection>, lines: ReadonlyMap<string, number>, clients: readonly DaemonClient[]
): Map<string, number> {
  // Unknown daemon birth disables the startup fallback while preserving the
  // current TUI birth check on exact connect lines.
  const owners = mapConnectionsToClients(clients, connections, lines, 0, undefined, { daemonStartedAtMs: undefined });
  for (const [pid, id] of owners) {
    const first = connections.get(id)!.firstMs;
    if ([...lines].some(([other, at]) => other !== pid && Math.abs(at - first) <= CONNECT_TOLERANCE_MS)) owners.delete(pid);
  }
  return owners;
}

export async function verifyLegacyDaemonLedger(
  dbPath: string, snapshot: LedgerSnapshot, clients?: readonly DaemonClient[], liveConnects?: ReadonlyMap<string, number>
): Promise<LedgerSnapshot | null> {
  if (!Number.isSafeInteger(snapshot.lastRowId) || snapshot.lastRowId <= 0 ||
    !snapshot.connections.length || snapshot.connections.length > MAX_CONNECTIONS ||
    snapshot.connectedAtMs.length > MAX_CONNECTIONS) return null;
  const connections = new Map(snapshot.connections);
  const connectTimes = new Map(snapshot.connectedAtMs);
  if (connections.size !== snapshot.connections.length || connectTimes.size !== snapshot.connectedAtMs.length ||
    snapshot.connections.some(([id, c]) => !Number.isSafeInteger(id) || id < 0 || c.firstMs < 0 ||
      c.firstMs > c.lastMs || !Number.isSafeInteger(Math.floor(c.lastMs)))) return null;

  const times = [...new Set(snapshot.connections.map(([, c]) => c.lastMs))];
  // At epoch-scale precision the final nanoseconds can round into the next second.
  const seconds = [...new Set(times.flatMap(ms => [Math.floor(ms / 1000), Math.floor((ms - 1) / 1000)]))];
  const uuid = snapshot.processUuid.replaceAll("'", "''");
  const output = await querySqlite(dbPath, [`
    SELECT ts, ts_nanos, substr(replace(replace(replace(feedback_log_body, char(10), ' '), char(13), ' '), char(31), ' '), 1, 1500)
    FROM logs WHERE ts IN (${seconds.join(',')}) AND process_uuid = '${uuid}' AND id <= ${snapshot.lastRowId}
      AND (SELECT COALESCE(MAX(id), 0) FROM logs) >= ${snapshot.lastRowId}
      AND ts * 1000 + COALESCE(ts_nanos, 0) / 1000000.0 IN (${times.join(',')})
      AND feedback_log_body LIKE '%app_server.connection_id=%'
    LIMIT ${MAX_PROOF_ROWS + 1}`]);
  if (!output) return null;
  const rows = output.split('\n');
  if (rows.length > MAX_PROOF_ROWS) return null;
  const proved = new Set<number>();
  for (const row of rows) {
    const [ts, nanos, body] = row.split('\x1f');
    const span = parseConnectionSpan(body ?? '');
    if (!span) continue;
    const connection = connections.get(span.connectionId);
    if (connection && Number(ts) * 1000 + Number(nanos) / 1_000_000 === connection.lastMs &&
      (!span.client || !connection.client || span.client === connection.client)) {
      proved.add(span.connectionId);
    }
  }
  if (!proved.size) return null;

  // Establish uniqueness against the whole old snapshot, including siblings
  // that lost their SQL evidence. Filtering first could invent a unique owner.
  const pids = [...connectTimes.keys()];
  const exact = exactOwners(connections, connectTimes, pids.map(pid => ({ pid, startMs: NaN })));
  const starts = clients ? new Map(clients.map(c => [c.pid, c.startMs])) :
    await getProcessStartTimesMs([...exact.keys()]);
  const connectedAtMs = snapshot.connectedAtMs.filter(([pid, at]) => {
    const id = exact.get(pid);
    const start = starts.get(pid);
    if (id === undefined || !proved.has(id) || start === undefined || !Number.isFinite(start)) return false;
    const first = connections.get(id)!.firstMs;
    return Math.min(first, at) >= start - START_SLACK_MS && Math.max(first, at) <= start + STARTUP_WINDOW_MS;
  });

  // Dropping a pruned sibling can turn two plausible startup connections
  // into one. Its neighbour may bring back its early firstMs and selection
  // only when an exact owner still wins against the complete candidate set.
  const missingStarts = snapshot.connections.filter(([id, c]) => !proved.has(id) && c.events.length > 0 &&
    (!c.client || c.client.toLowerCase().includes('tui'))).map(([, c]) => c.firstMs);
  if (missingStarts.length) {
    const currentClients = clients ?? [...starts].map(([pid, startMs]) => ({ pid, startMs }));
    const knownLines = new Map(connectedAtMs);
    for (const { pid } of currentClients) {
      const at = liveConnects?.get(pid);
      if (at !== undefined) knownLines.set(pid, Math.max(knownLines.get(pid) ?? at, at));
    }
    const confirmedIds = new Set(exactOwners(connections, knownLines, currentClients).values());
    for (const id of proved) {
      const first = connections.get(id)!.firstMs;
      if (!confirmedIds.has(id) && missingStarts.some(at => Math.abs(at - first) <= STARTUP_WINDOW_MS + START_SLACK_MS)) {
        proved.delete(id);
      }
    }
  }
  // Process-wide turns carry no connection anchor. The current database supplies them.
  return { processUuid: snapshot.processUuid, lastRowId: snapshot.lastRowId,
    connections: snapshot.connections.filter(([id]) => proved.has(id)),
    connectedAtMs: connectedAtMs.filter(([pid]) => proved.has(exact.get(pid)!)) };
}
