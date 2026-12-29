import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-quote-'"));
try {
  const wrapper = fs.readFileSync(fileURLToPath(new URL('../../bin/codex-hud', import.meta.url)), 'utf8');
  const library = fs.readFileSync(fileURLToPath(new URL('../../bin/lib/tmux-session.sh', import.meta.url)), 'utf8');
  const quote = library.match(/^posix_shell_quote\(\) \{[\s\S]*?^\}/m)[0];
  assert.match(wrapper, /observer=\$\(posix_shell_quote /);
  const checkout = path.join(root, "user's checkout $literal");
  fs.mkdirSync(path.join(checkout, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'bin/codex-hud-observer'), '#!/bin/bash\nprintf "OBSERVER_RAN\\n"\n');
  // An isolated synthetic environment ensures a broken env invocation cannot
  // print any credential belonging to the developer or the agent runtime.
  const env = { PATH: process.env.PATH, HUD_DIR: checkout, SYNTHETIC_SECRET: 'DO_NOT_PRINT' };
  const script = quote + '\nprintf "exec bash %s" "$(posix_shell_quote "$HUD_DIR/bin/codex-hud-observer")"';
  const built = spawnSync('bash', ['-c', script], { env, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const ran = spawnSync('bash', ['-c', built.stdout], { env, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, 'OBSERVER_RAN\n');
  assert.doesNotMatch(ran.stdout, /DO_NOT_PRINT|SYNTHETIC_SECRET/);
  const aliasFunctions = fs.readFileSync(fileURLToPath(new URL('../../scripts/shell-rc.sh', import.meta.url)), 'utf8');
  const marker = path.join(checkout, 'bin', 'codex-hud');
  fs.writeFileSync(marker, '#!/bin/sh\nprintf "<%s>\\n" "$@"\n', { mode: 0o755 });
  for (const shell of ['bash', 'zsh', 'fish']) {
    if (spawnSync(shell, ['--version']).error?.code === 'ENOENT') continue;
    const rc = path.join(root, shell + '.rc');
    const env = { PATH: process.env.PATH, HOME: root, WRAPPER_PATH: marker, MARKER: '# codex-hud alias',
      INSTALL_CMD_PATH: marker, SYNC_CMD_PATH: marker, UPGRADE_CMD_PATH: marker, UNINSTALL_CMD_PATH: marker, HUD_TEST_RC: rc };
    const write = spawnSync('bash', ['-c', aliasFunctions + '\nwrite_aliases "$2" > "$1"', 'fixture', rc, shell], { env, encoding: 'utf8' });
    assert.equal(write.status, 0, write.stderr);
    const flags = shell === 'bash' ? ['-O', 'expand_aliases'] : shell === 'fish' ? ['--no-config'] : ['-f'];
    const invoke = spawnSync(shell, [...flags, '-c', `source "$HUD_TEST_RC"\neval 'codex-resume "two words"'`], { env, encoding: 'utf8' });
    assert.equal(invoke.status, 0, shell + ': ' + invoke.stderr);
    assert.equal(invoke.stdout, '<resume>\n<two words>\n', shell + ' preserves executable path and arguments');
  }
  console.log('test-wrapper-quoted-checkout: PASS');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
