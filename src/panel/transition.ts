import type { SessionFinder } from '../collectors/session-finder.js';
import type { FooterFeed } from '../observer/footer.js';
import { verifiedSelection } from '../observer/session-state.js';
import type { PanelSample } from '../statusline/health.js';

type Binding = ReturnType<SessionFinder['getDiagnostics']>;
type CaptureIssue = Extract<PanelSample, { state: 'unknown' }>['reason'];
export type PendingPanel = {
  since: number;
  reason: CaptureIssue | 'switching' | 'binding';
  previous: string | null;
  switching: boolean;
};

/** One owner check for a burst of panel requests. Only real CLI frames
 * can renew provider evidence. A timer or a screen never proves ownership. */
export class PanelSessions {
  private lookup?: Promise<void>;
  private lastStart = 0;

  constructor(private readonly sample: () => Promise<PanelSample>,
    private readonly finder: Pick<SessionFinder, 'check' | 'getDiagnostics'>,
    private readonly feed: Pick<FooterFeed, 'report'>) {}

  recheck(newLease = false) {
    if (!newLease && this.lookup) return this.lookup;
    const now = Date.now();
    if (!newLease && now >= this.lastStart && now - this.lastStart < 350) return Promise.resolve();
    this.lastStart = now;
    // SessionFinder records errors in the binding. A failed lookup cannot
    // pass verifiedSelection even if it retained the previous thread.
    const lookup = this.finder.check(true).then(() => undefined).finally(() => {
      if (this.lookup === lookup) this.lookup = undefined;
    });
    this.lookup = lookup;
    return lookup;
  }

  async prepare(): Promise<PendingPanel | undefined> {
    const since = Date.now();
    const previous = this.finder.getDiagnostics().sessionId;
    // In a tiny pane even the entire Binding badge may be clipped. Always
    // refresh ownership on open. Slow checks fall through to the waiting
    // view instead of holding the popup connection open without output.
    const lookup = this.recheck(true);
    const sample = await this.sample();
    if (sample.state === 'clear') {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([lookup, new Promise<void>(resolve => { timer = setTimeout(resolve, 200); })]);
      } finally { clearTimeout(timer); }
      if (!this.lookup && verifiedSelection(this.finder.getDiagnostics())) return;
    }
    const switching = sample.state === 'switching';
    return { previous, since, switching, reason: sample.state === 'unknown' ? sample.reason : switching ? 'switching' : 'binding' };
  }

  private confirmed(wait: PendingPanel, binding: Binding) {
    if (!verifiedSelection(binding)) return false;
    if (!wait.switching || binding.sessionId !== wait.previous) return true;
    // The embedded provider does not use the observer's IPC feed. Its own
    // connection is re-read after initialization has cleared.
    return binding.source === 'in-process-connection' || (this.feed.report(binding)?.at ?? 0) >= wait.since;
  }

  // A late result belongs to this lease only. It cannot re-open a closed
  // panel or enable input for the next popup.
  wait(wait: PendingPanel, ready: () => void, changed: () => void) {
    let closed = false;
    let running = false;
    let nextInventory = 0;
    let timer: NodeJS.Timeout;
    const schedule = () => {
      const age = Date.now() - wait.since;
      timer = setTimeout(() => void check(false), age < 10_000 ? 400 : age < 30_000 ? 1200 : 4000).unref();
    };
    const check = async (manual: boolean) => {
      if (closed || running) return;
      clearTimeout(timer);
      running = true;
      const before = wait.reason;
      let sample = await this.sample();
      if (closed) return;
      if (manual || (sample.state === 'clear' && (this.lookup || before !== 'binding'))) await this.recheck();
      if (closed) return;
      let binding = this.finder.getDiagnostics();
      let confirmed = this.confirmed(wait, binding);
      if (!confirmed && sample.state === 'clear' && sample.shared && wait.switching &&
          binding.source === 'daemon-connection' && verifiedSelection(binding) && binding.sessionId === wait.previous &&
          binding.sessionId && binding.tuiPid && binding.tuiStartedAt && Date.now() >= nextInventory) {
        // Ambiguous routes never send activity to an individual observer.
        // A fresh process check and a clear screen are still required after
        // the inventory, which can itself span a switch or a closed lease.
        const { sessionId, tuiPid, tuiStartedAt } = binding;
        nextInventory = Date.now() + 4000;
        const shared = await sample.shared(sessionId, tuiPid, tuiStartedAt);
        if (closed) return;
        if (shared) {
          await this.recheck(true);
          if (closed) return;
          sample = await this.sample();
          if (closed) return;
          binding = this.finder.getDiagnostics();
          confirmed = verifiedSelection(binding) && binding.source === 'daemon-connection' &&
            binding.sessionId === sessionId && binding.tuiPid === tuiPid && binding.tuiStartedAt === tuiStartedAt;
        }
      }
      if (sample.state === 'clear' && confirmed) {
        closed = true;
        return ready();
      }
      if (sample.state === 'switching') wait.switching = true;
      wait.reason = sample.state === 'unknown' ? sample.reason : sample.state === 'switching' ? 'switching' : 'binding';
      running = false;
      if (before !== wait.reason || manual) changed();
      schedule();
    };
    schedule();
    // A slow initial lookup or a selection event can complete well ahead
    // of the next backoff tick. Sample the screen again before revealing it.
    void this.recheck().then(() => {
      if (!closed && (wait.reason === 'binding' || this.finder.getDiagnostics().sessionId !== wait.previous)) void check(false);
    });
    return { check: () => check(true), selected: () => check(false), close() { closed = true; clearTimeout(timer); } };
  }
}
