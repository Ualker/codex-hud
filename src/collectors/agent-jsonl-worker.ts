import { parentPort } from 'node:worker_threads';
import {
  agentActionKind, asRecord, isTurnStart, parseRfc3339Ms, responseTurnId, type JsonRecord,
} from '../protocol/rollout-record.js';
import {
  InvalidJsonlRecord, jsonlLineIdentity, scanCompleteJsonl, type JsonlLineIdentity,
} from '../utils/jsonl-tail.js';

export interface AgentScanRequest {
  file: string;
  offset: number;
  size: number;
  role: 'root' | 'source' | 'child';
}

interface AgentRecord {
  record: JsonRecord | null;
  line?: JsonlLineIdentity;
}

export interface AgentScanResult {
  records: AgentRecord[];
  nextOffset: number;
  error?: { message: string; code?: string; line?: JsonlLineIdentity };
}

/** Read and validate every line here. The HUD only needs the canonical
 * header, physical turn boundaries, spawns and child activity clocks. */
async function scan({ file, offset, role, size }: AgentScanRequest): Promise<AgentScanResult> {
  const records: AgentRecord[] = [];
  let first = offset === 0;
  let activity: { turn: unknown; kind: ReturnType<typeof agentActionKind>; time: number; record: JsonRecord } | undefined;
  try {
    const nextOffset = await scanCompleteJsonl(file, offset, (value, position, bytes) => {
      const entry = asRecord(value);
      if (first) {
        // Keep an invalid first record invalid, including a non-object.
        first = false;
        const meta = entry?.type === 'session_meta' ? asRecord(entry.payload) : null;
        if (!meta) { records.push({ record: null }); return; }
        const { id, source, forked_from_id, parent_thread_id, agent_path } = meta;
        const payload = role === 'child'
          ? { id, source, parent_thread_id, agent_path } : { id, forked_from_id };
        records.push({ record: { type: 'session_meta', payload } });
        return;
      }

      const event = entry?.type === 'event_msg';
      if (!event && role !== 'child') return;
      const payload = asRecord(entry?.payload);
      const type = event ? payload?.type : undefined;
      const boundary = isTurnStart(type) || type === 'task_complete' || type === 'turn_aborted';
      if (role !== 'child' && boundary) {
        // Roots and fork sources need physical turn IDs, including terminal
        // records whose opening event was outside the inherited history.
        records.push({ record: { type: 'event_msg', payload: { type, turn_id: payload?.turn_id } } });
        return;
      }
      const item = type === 'item_completed' ? asRecord(payload?.item) : null;
      const spawn = role !== 'source' && (type === 'sub_agent_activity' || item?.type === 'SubAgentActivity');
      if (role !== 'child' && !spawn) return;
      const timestamp = entry?.timestamp;
      if (payload && (boundary || spawn)) {
        activity = undefined;
        const { turn_id, started_at, completed_at, completed_at_ms, event_id, occurred_at_ms, agent_thread_id, agent_path, kind } = payload;
        const record = { type: 'event_msg', timestamp, payload: {
          type, turn_id, started_at, completed_at, completed_at_ms, event_id, occurred_at_ms, agent_thread_id, agent_path, kind,
          item: item && { type: item.type, id: item.id, kind: item.kind, agent_thread_id: item.agent_thread_id, agent_path: item.agent_path },
        } };
        // Only child lifecycle fields and spawn identities can fail semantic checks.
        records.push({ record, line: jsonlLineIdentity(position, bytes) });
        return;
      }

      // Fold repeated clocks and like actions only within a single physical
      // turn. Tool IDs can match parallel calls, so keep these individually.
      const time = parseRfc3339Ms(timestamp);
      if (!entry || time === undefined || (event && !payload)) {
        activity = undefined;
        records.push({ record: entry && { type: entry.type, timestamp }, line: jsonlLineIdentity(position, bytes) });
        return;
      }
      const turn = entry.type === 'response_item' && payload ? responseTurnId(payload) : payload?.turn_id;
      const kind = agentActionKind(entry.type, payload);
      if (payload && (kind === 'tool-call' || kind === 'tool-result')) {
        const invocation = asRecord(payload.invocation);
        const field = (value: unknown, limit = 80) => typeof value === 'string' && value.length <= limit ? value : undefined;
        records.push({ record: { type: entry.type, timestamp, payload: {
          type: payload.type, turn_id: turn, name: field(payload.name), call_id: field(payload.call_id ?? payload.id, 512),
          invocation: invocation && { server: field(invocation.server), tool: field(invocation.tool) },
        } } });
        activity = undefined;
        return;
      }
      if (activity && activity.turn === turn && activity.kind === kind) {
        if (time > activity.time) { activity.time = time; activity.record.timestamp = timestamp; }
        return;
      }
      const record = kind
        ? { timestamp, type: entry.type, payload: { type: payload?.type, role: payload?.role === 'assistant' ? 'assistant' : undefined, turn_id: turn } }
        : { timestamp, payload: { turn_id: turn } };
      records.push({ record });
      activity = { turn, time, record, kind };
    }, undefined, size);
    return { records, nextOffset };
  } catch (error) {
    // Deliver the prefix first so an earlier semantic failure wins over a
    // later syntax error exactly as it does for a small synchronous scan.
    return { records, nextOffset: offset, error: {
      message: error instanceof Error ? error.message : String(error),
      code: (error as NodeJS.ErrnoException).code,
      line: error instanceof InvalidJsonlRecord ? error.line : undefined,
    } };
  }
}

parentPort!.once('message', async (request: AgentScanRequest) => {
  parentPort!.postMessage(await scan(request));
});
