import type { EventMsgPayload, ResponseItemPayload, RolloutLine } from '../types.js';
import { asRecord } from '../protocol/rollout-record.js';

type QuestionId = { call: string; index: number };
export type QuestionEvent =
  | { kind: 'turn' | 'abort'; turn?: string }
  | { kind: 'request'; call: string; turn?: string; count: number }
  | { kind: 'receipt'; call: string; accepted: boolean }
  | { kind: 'reply'; items: QuestionId[] };

const names = new Set(['request_user_input_async', 'functions.request_user_input_async']);
const replyTag = /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/;

function decoded(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

/** Keep only correlation IDs and question indexes. Prompt and answer text never enter the HUD cache. */
export function questionEvent(record: RolloutLine, awaitingReceipt?: (call: string) => boolean): QuestionEvent | undefined {
  if (record.type === 'event_msg') {
    const event = record.payload as EventMsgPayload;
    if (event.type === 'task_started' || event.type === 'turn_started') return { kind: 'turn', turn: event.turn_id };
    if (event.type === 'turn_aborted' && event.turn_id) return { kind: 'abort', turn: event.turn_id };
    return;
  }
  if (record.type !== 'response_item') return;
  const item = record.payload as ResponseItemPayload;
  const call = item.call_id;
  if (item.type === 'function_call' && names.has(item.name ?? '') && call) {
    const questions = asRecord(decoded(item.arguments))?.questions;
    if (!Array.isArray(questions) || !questions.length ||
        !questions.every(q => typeof q?.title === 'string' && q.title.trim())) return;
    const turn = asRecord(item.internal_chat_message_metadata_passthrough)?.turn_id;
    return { kind: 'request', call, count: questions.length, turn: typeof turn === 'string' ? turn : undefined };
  }
  if (item.type === 'function_call_output' && call) {
    const known = awaitingReceipt?.(call);
    if (known === false) return;
    // A cold scan does not know which calls appeared in the head window.
    // Only decode outputs containing the receipt field in that case.
    if (typeof item.output === 'string' && !item.output.includes('"accepted"')) {
      return known ? { kind: 'receipt', call, accepted: false } : undefined;
    }
    const receipt = asRecord(decoded(item.output));
    if (known || typeof receipt?.accepted === 'boolean') return { kind: 'receipt', call, accepted: receipt?.accepted === true };
    return;
  }
  if (item.type !== 'message' || item.role !== 'user') return;
  const items: QuestionId[] = [];
  for (const block of item.content ?? []) {
    const match = typeof block.text === 'string' && replyTag.exec(block.text);
    if (!match) continue;
    const replies = decoded(match[1]);
    if (!Array.isArray(replies)) continue;
    for (const raw of replies) {
      const reply = asRecord(raw);
      if (!reply || !('answer' in reply || ['cancelled', 'superseded'].includes(String(reply.state)))) continue;
      const id = decoded(reply.questionItemId);
      if (Array.isArray(id) && id.length === 3 && names.has(id[0]) && typeof id[1] === 'string' &&
          Number.isSafeInteger(id[2]) && id[2] >= 0) items.push({ call: id[1], index: id[2] });
    }
  }
  if (items.length) return { kind: 'reply', items };
}

interface Request { turn?: string; accepted: boolean; remaining: readonly number[] }

export class PendingQuestions {
  private requests: Map<string, Request>;
  private turn?: string;

  constructor(previous?: PendingQuestions) {
    this.requests = new Map(previous?.requests);
    this.turn = previous?.turn;
  }

  has(call: string): boolean { return this.requests.has(call); }
  count(): number {
    let count = 0;
    for (const request of this.requests.values()) if (request.accepted) count += request.remaining.length;
    return count;
  }

  apply(event: QuestionEvent): void {
    switch (event.kind) {
      case 'turn':
        this.turn = event.turn;
        return;
      case 'abort':
        for (const [call, request] of this.requests) if (request.turn === event.turn) this.requests.delete(call);
        return;
      case 'request':
        if (!this.requests.has(event.call)) this.requests.set(event.call, {
          turn: event.turn ?? this.turn, accepted: false, remaining: Array.from({ length: event.count }, (_, i) => i),
        });
        return;
      case 'receipt': {
        const request = this.requests.get(event.call);
        if (!request) return;
        if (event.accepted) this.requests.set(event.call, { ...request, accepted: true });
        else this.requests.delete(event.call);
        return;
      }
      case 'reply':
        for (const { call, index } of event.items) {
          const request = this.requests.get(call);
          if (!request?.remaining.includes(index)) continue;
          const remaining = request.remaining.filter(i => i !== index);
          if (remaining.length) this.requests.set(call, { ...request, remaining });
          else this.requests.delete(call);
        }
    }
  }
}
