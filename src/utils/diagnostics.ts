import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
export const DIAGNOSTICS_OPTION = '@codex_hud_diagnostics';
let inFlight = false;
let lastWrite = 0;
let publishedFirstCheck = false;
type DiagnosticData = { binding: { lastCheckAt: number | null }; [key: string]: unknown };
export function publishDiagnostics(session: string | undefined, data: DiagnosticData): void {
  // The provisional first frame precedes session resolution. Publish its
  // completion once without waiting for the normal ten-second interval.
  const firstCheck = !publishedFirstCheck && data.binding.lastCheckAt !== null;
  if (!session || inFlight || (!firstCheck && Date.now() - lastWrite < 10000))
    return;
  lastWrite = Date.now();
  inFlight = true;
  const payload = Buffer.from(JSON.stringify({
    schemaVersion: 1, pid: process.pid, parentPid: process.ppid,
    node: process.version, updatedAt: new Date(), ...data,
  })).toString('base64');
  void exec('tmux', ['set-option', '-q', '-t', session, DIAGNOSTICS_OPTION, payload], { timeout: 1500, maxBuffer: 16384 })
    .then(() => { if (firstCheck) publishedFirstCheck = true; })
    .catch(() => { lastWrite = 0; }).finally(() => { inFlight = false; });
}
