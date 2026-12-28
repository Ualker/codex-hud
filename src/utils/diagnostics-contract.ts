// Keep the tmux protocol readable by doctor even when renderer dependencies are missing.
export const DIAGNOSTICS_OPTION = '@codex_hud_diagnostics';
export const DIAGNOSTICS_TTL_MS = 30_000;

export function recentDiagnostic(at: unknown, now = Date.now()): boolean {
  return typeof at === 'number' && at > 0 && at <= now && now - at < DIAGNOSTICS_TTL_MS;
}

type Data = Record<string, unknown>;

/** A live observer is a child of the pane's registered supervisor. */
export function observerMatches(runtime: Data, pid: string, supervisor: string): boolean {
  return runtime.role === 'observer' && /^[1-9]\d*$/.test(pid) && runtime.mainPid === Number(pid) &&
    /^[1-9]\d*$/.test(supervisor) && runtime.parentPid === Number(supervisor);
}

/** Both a deployment and a just-restarted HUD must own a verified publication. */
export function bindingIssues(
  session: { session: string; main: string; namespace: string },
  runtime: Data, bound: Data | null
): { code: string; message: string }[] {
  const issues: { code: string; message: string }[] = [];
  const issue = (code: string, message: string) => issues.push({ code, message });
  const binding = (runtime.binding ?? {}) as Data;
  if (runtime.mainPane !== session.main || binding.paneId !== session.main) issue('binding-pane', 'Binding and registration disagree on the main pane.');
  if (binding.error) issue('binding-error', 'The latest session lookup failed.');
  if (binding.publicationPending) issue('binding-publication', 'The HUD is retrying publication of its binding.');
  if (typeof binding.lastCheckAt !== 'number' || !(binding.lastCheckAt > 0)) {
    issue('binding-pending', 'The first session lookup has not completed.');
  } else if (!recentDiagnostic(binding.lastCheckAt)) {
    // A renderer may keep publishing while a binding probe is stuck.
    issue('binding-stale', 'No recent session lookup has completed.');
  } else if (binding.sessionId && !binding.error && (binding.waitingReason || binding.reliability === 'pending')) {
    issue('binding-pending', 'The last known thread is still being verified.');
  }
  const ready = !binding.waitingReason &&
    (binding.awaitingSessionId === true || binding.source === 'session-ready');
  const thread = typeof binding.sessionId === 'string' && binding.sessionId.trim();
  if (!thread && !(binding.sessionId === null && ready)) issue('unbound', 'No verified thread or ready prompt.');
  if (!bound || bound.ownerPid !== runtime.pid || bound.tmuxSession !== session.session ||
      bound.namespace !== session.namespace || bound.sessionId !== binding.sessionId ||
      (!binding.sessionId && bound.freshPrompt !== true)) {
    issue('binding-owner', 'The published binding does not match this renderer and thread.');
  }
  if (bound?.codexExited === true) issue('codex-exited', 'The bound Codex process exited.');
  return issues;
}
