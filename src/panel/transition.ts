import { panelTransition } from '../statusline/health.js';
import type { startObserver } from '../observer/settings.js';

// A lease waiting for /resume may outlive its socket. A late probe must
// neither reopen a closed panel nor release the next lease's input.
export function waitForThread(owner: ReturnType<typeof startObserver>, channel: string,
  verified: () => boolean, ready: () => void) {
  const started = Date.now();
  let closed = false;
  let running = false;
  let timer: NodeJS.Timeout;
  const schedule = () => {
    const age = Date.now() - started;
    timer = setTimeout(check, age < 10_000 ? 400 : age < 30_000 ? 1200 : 4000).unref();
  };
  async function check() {
    if (closed || running) return;
    clearTimeout(timer);
    running = true;
    const visible = await panelTransition(owner, channel);
    running = false;
    if (closed) return;
    if (visible === false && verified()) {
      closed = true;
      ready();
    } else schedule();
  }
  schedule();
  return { check, close() { closed = true; clearTimeout(timer); } };
}
