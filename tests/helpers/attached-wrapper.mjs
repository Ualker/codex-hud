import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { executeSql } from './sqlite.mjs';

// A live in-process client must advertise a ready prompt before it can pass
// reload verification. A later shell snapshot names that same thread.
export function recordTuiStart(home, pid, threadId = null) {
  fs.mkdirSync(home, { recursive: true });
  const now = Date.now();
  const body = 'app_server.request{rpc.method="thread/start" rpc.transport="in-process" rpc.request_id=41 ' +
    'app_server.connection_id=0 app_server.client_name="codex-tui"}:' +
    (threadId ? 'shell_snapshot: created' : 'app_server.thread_start.notify_started{}: app-server event: thread/started targeted_connections=0');
  executeSql(path.join(home, 'logs_2.sqlite'), `
    CREATE TABLE IF NOT EXISTS logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER,
      level TEXT, target TEXT, feedback_log_body TEXT, thread_id TEXT, process_uuid TEXT);
    INSERT INTO logs VALUES (NULL, ${Math.floor(now / 1000)}, ${(now % 1000) * 1e6}, 'INFO',
      '${threadId ? 'codex_core::shell_snapshot' : 'codex_app_server::outgoing_message'}',
      '${body}', ${threadId ? "'"+threadId+"'" : 'NULL'}, 'pid:${pid}:fixture');
  `);
}

/** Keep the wrapper's own stdin open to attach without a real terminal. */
export function useControlClient(bin) {
  const real = execFileSync('which', ['tmux'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh
if [ "$1" = attach-session ] || { [ "$1" = -S ] && [ "$3" = attach-session ]; }; then exec "${real}" -C "$@"; fi
exec "${real}" "$@"
`, { mode: 0o755 });
}

export const publishDiagnostics = `import ${JSON.stringify(new URL('./fixture-diagnostics.mjs', import.meta.url).href)};\n`;
