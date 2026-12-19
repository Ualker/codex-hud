import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Keep the wrapper's own stdin open to attach without a real terminal. */
export function useControlClient(bin) {
  const real = execFileSync('which', ['tmux'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh
if [ "$1" = attach-session ] || { [ "$1" = -S ] && [ "$3" = attach-session ]; }; then exec "${real}" -C "$@"; fi
exec "${real}" "$@"
`, { mode: 0o755 });
}

export const publishDiagnostics = `import ${JSON.stringify(new URL('./fixture-diagnostics.mjs', import.meta.url).href)};\n`;
