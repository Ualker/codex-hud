import { createHash } from 'node:crypto';
import type { EventMsgPayload, ResponseItemPayload, RolloutLine } from '../types.js';
import { asRecord } from '../protocol/rollout-record.js';

type QuestionId = { call: string; index: number };
export type QuestionEvent =
  | { kind: 'turn' | 'abort'; turn?: string }
  | { kind: 'request'; call: string; turn?: string; askedAtMs: number; quoteKeys: string[] }
  | { kind: 'receipt'; call: string; accepted: boolean }
  | { kind: 'reply'; items: QuestionId[] }
  | { kind: 'quotedReply'; quoteKey: string; repliedAtMs: number };

const names = new Set(['request_user_input_async', 'functions.request_user_input_async']);
const replyTag = /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/;

function decoded(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

// Fleet identifies quoted titles by their exact lines, with line endings normalized.
const lineBreak = /\r\n|[\n\r\v\f\u001c-\u001e\u0085\u2028\u2029]/u;
function quoteKey(title: string): string {
  return createHash('sha256').update(title.trim().split(lineBreak).join('\n')).digest('hex');
}

function questionTimeMs(timestamp: string): number {
  // Preserve microseconds when ordering a reply and question within the same millisecond.
  const fraction = /:\d{2}\.\d{3}(\d{1,3})/.exec(timestamp)?.[1];
  return Date.parse(timestamp) + (fraction ? Number(`0.${fraction}`) : 0);
}

function quotedReply(texts: string[], timestamp: string): QuestionEvent | undefined {
  // Joining unrelated attachments or injected context would copy the full prompt.
  const first = texts.find(text => text.trimStart());
  if (!first?.trimStart().startsWith('>')) return;
  const text = texts.join(' ');
  if (text.includes('<send_user_message_question_reply>')) return;
  const lines = text.trim().split(lineBreak);
  const end = lines.findIndex(line => !line.startsWith('>'));
  if (end < 1 || lines[end].trim()) return;
  const answer = lines.slice(end + 1).find(line => line.trim());
  if (!answer || answer.trimStart().startsWith('>')) return;
  const title = lines.slice(0, end).map(line => line.replace(/^> ?/, '')).join('\n');
  return { kind: 'quotedReply', quoteKey: quoteKey(title), repliedAtMs: questionTimeMs(timestamp) };
}

function userReply(texts: string[], timestamp: string): QuestionEvent | undefined {
  const items: QuestionId[] = [];
  for (const text of texts) {
    const match = replyTag.exec(text);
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
  return quotedReply(texts, timestamp);
}

/** Retain identities, timestamps and title digests. Prompt and answer text never enter question state. */
export function questionEvent(record: RolloutLine, awaitingReceipt?: (call: string) => boolean): QuestionEvent | undefined {
  if (record.type === 'event_msg') {
    const event = record.payload as EventMsgPayload;
    if (event.type === 'task_started' || event.type === 'turn_started') return { kind: 'turn', turn: event.turn_id };
    if (event.type === 'turn_aborted' && event.turn_id) return { kind: 'abort', turn: event.turn_id };
    if (event.type === 'user_message') {
      const text = asRecord(event)?.message;
      if (typeof text === 'string') return userReply([text], record.timestamp);
    }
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
    return { kind: 'request', call, askedAtMs: questionTimeMs(record.timestamp),
      quoteKeys: questions.map(q => quoteKey(q.title)), turn: typeof turn === 'string' ? turn : undefined };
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
  return userReply((item.content ?? []).map(block => block.text ?? ''), record.timestamp);
}

interface Request {
  turn?: string;
  askedAtMs: number;
  accepted: boolean;
  remaining: readonly { index: number; quoteKey: string }[];
}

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

  settle(isClosed: (call: string, index: number, askedAtMs: number) => boolean): void {
    for (const [call, request] of this.requests) {
      if (request.accepted) this.removeMatching(call, index => isClosed(call, index, request.askedAtMs));
    }
  }

  private removeMatching(call: string, matches: (index: number) => boolean): void {
    const request = this.requests.get(call);
    if (!request) return;
    const remaining = request.remaining.filter(item => !matches(item.index));
    if (remaining.length === request.remaining.length) return;
    if (remaining.length) this.requests.set(call, { ...request, remaining });
    else this.requests.delete(call);
  }

  private matchQuote(key: string, repliedAtMs: number): QuestionId | undefined {
    let match: QuestionId | undefined;
    for (const [call, request] of this.requests) {
      if (!request.accepted || !(request.askedAtMs > 0 && request.askedAtMs <= repliedAtMs)) continue;
      for (const item of request.remaining) {
        if (item.quoteKey !== key) continue;
        if (match) return; // Multiple delivered items have this exact title.
        match = { call, index: item.index };
      }
    }
    return match;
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
          turn: event.turn ?? this.turn, askedAtMs: event.askedAtMs, accepted: false,
          remaining: event.quoteKeys.map((key, index) => ({ index, quoteKey: key })),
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
        for (const item of event.items) this.removeMatching(item.call, index => index === item.index);
        return;
      case 'quotedReply': {
        const match = this.matchQuote(event.quoteKey, event.repliedAtMs);
        if (match) this.removeMatching(match.call, index => index === match.index);
      }
    }
  }
}
