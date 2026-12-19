import type { PlanProgress, PlanStep, ToolResult } from '../types.js';
import { isRecord, stringValue } from '../protocol/tool-call.js';
import { sanitizeDisplayText } from '../utils/display-text.js';

export function parsePlanSteps(value: unknown): PlanStep[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.plan)) {
    return undefined;
  }

  const steps: PlanStep[] = [];
  for (const candidate of value.plan) {
    if (!isRecord(candidate)) {
      return undefined;
    }
    const rawStep = stringValue(candidate.step);
    const step = rawStep
      ? sanitizeDisplayText(rawStep, 512)
      : undefined;
    const status = candidate.status;
    if (
      !step ||
      (status !== 'pending' &&
        status !== 'in_progress' &&
        status !== 'completed')
    ) {
      return undefined;
    }
    steps.push({ step, status });
  }
  return steps;
}

export function createPlanProgress(
  steps: readonly PlanStep[],
  timestamp: Date
): PlanProgress {
  const copiedSteps = steps.map((step) => ({ ...step }));
  const completed = copiedSteps.filter(
    (step) => step.status === 'completed'
  ).length;
  return {
    steps: copiedSteps,
    todos: [],
    completedSteps: completed,
    totalSteps: copiedSteps.length,
    completedTodos: 0,
    totalTodos: 0,
    lastUpdate: timestamp,
  };
}

export type PlanEvent =
  | { kind: 'proposal'; call: string; steps: PlanStep[] }
  | { kind: 'poll'; call: string; cell: string }
  | { kind: 'output'; call: string; failed: boolean; result?: ToolResult };

export function planRequest(call: string, tool: string, args: unknown): PlanEvent | undefined {
  switch (tool.toLowerCase()) {
    case 'update_plan': {
      const steps = parsePlanSteps(args);
      if (steps) return { kind: 'proposal', call, steps };
      break;
    }
    case 'wait': {
      const cell = isRecord(args) ? args.cell_id : undefined;
      if (typeof cell === 'string' || typeof cell === 'number') return { kind: 'poll', call, cell: String(cell) };
      break;
    }
  }
}

/**
 * Requests are speculative until the matching tool succeeds. Keep submission
 * order even when a script yields and a later wait resumes its cell.
 */
export class PendingPlans {
  private readonly pending: { call?: string; cell?: string; steps: PlanStep[] }[];

  constructor(previous?: PendingPlans) {
    this.pending = previous?.pending.slice() ?? [];
  }

  clear(): void { this.pending.length = 0; }
  hasCall(id: string): boolean { return this.pending.some(item => item.call === id); }

  apply(event: PlanEvent): PlanStep[] | undefined {
    if (event.kind === 'proposal') {
      this.pending.push({ call: event.call, steps: event.steps });
      return;
    }
    if (event.kind === 'poll') {
      const index = this.pending.findIndex(item => item.cell === event.cell);
      if (index >= 0) this.pending[index] = { call: event.call, steps: this.pending[index].steps };
      return;
    }
    const index = this.pending.findIndex(item => item.call === event.call);
    if (index < 0) return;
    const { steps } = this.pending[index];
    if (event.failed) {
      this.pending.splice(index, 1);
    } else if (event.result?.kind === 'yielded') {
      if (event.result.cellId) this.pending[index] = { cell: event.result.cellId, steps };
      else this.pending.splice(index, 1);
    } else {
      // A later accepted request supersedes every outstanding older one.
      this.pending.splice(0, index + 1);
      return steps;
    }
  }
}
