// Minimal publication contract for the wrapper tests' long-lived Node stubs.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { currentBuildId } from '../../scripts/build-identity.mjs';
const { CODEX_HUD_TMUX_SESSION: session, CODEX_HUD_MAIN_PANE: mainPane } = process.env;
const namespace = execFileSync('tmux', ['show-option', '-qv', '-t', session, '@codex_hud_namespace'], { encoding: 'utf8' }).trim();
const sessionId = process.env.HUD_TEST_THREAD_ID || null;
const root = path.dirname(path.dirname(process.argv[1]));
const runtime = {
  pid: process.pid, updatedAt: new Date(), namespace, mainPane,
  build: { root, id: currentBuildId(root), mtimeMs: fs.statSync(process.argv[1]).mtimeMs, updated: false },
  binding: { paneId: mainPane, sessionId, lastCheckAt: Date.now(), error: null,
    source: sessionId ? 'session-log' : 'session-ready', awaitingSessionId: !sessionId },
};
function publish(key, data) {
  execFileSync('tmux', ['set-option', '-q', '-t', session, key, Buffer.from(JSON.stringify(data)).toString('base64')]);
}
publish('@codex_hud_bound', { ownerPid: process.pid, tmuxSession: session, namespace, sessionId, freshPrompt: !sessionId });
publish('@codex_hud_diagnostics', runtime);
