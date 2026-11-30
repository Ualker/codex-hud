import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hud-quote-'"));
try {
  const wrapper = fs.readFileSync(fileURLToPath(new URL('../../bin/codex-hud', import.meta.url)), 'utf8');
  const start = wrapper.indexOf('build_hud_pane_command() {');
  const end = wrapper.indexOf('\n}\n', start) + 3;
  const checkout = path.join(root, "user's checkout $literal");
  fs.mkdirSync(path.join(checkout, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'bin/codex-hud-renderer'), '#!/bin/bash\nprintf "RENDERER_RAN\\n"\n');
  // An isolated synthetic environment ensures a broken env invocation cannot
  // print any credential belonging to the developer or the agent runtime.
  const env = { PATH: process.env.PATH, HUD_DIR: checkout, SYNTHETIC_SECRET: 'DO_NOT_PRINT' };
  const booleanStart = wrapper.indexOf('parse_boolean_setting() {');
  const booleanEnd = wrapper.indexOf('\n}\n', booleanStart) + 3;
  const script = `${wrapper.slice(booleanStart, booleanEnd)}\nHUD_PASSTHROUGH_ENV_VARS=()\ntmux() { return 0; }\n${wrapper.slice(start, end)}\nbuild_hud_pane_command "$HUD_DIR" '%1' 'codex-hud-fixture' '123' 'Prefix+H' '5' '120'`;
  const built = spawnSync('bash', ['-c', script], { env, encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const ran = spawnSync('bash', ['-c', built.stdout], { env, encoding: 'utf8' });
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(ran.stdout, 'RENDERER_RAN\n');
  assert.doesNotMatch(ran.stdout, /DO_NOT_PRINT|SYNTHETIC_SECRET/);
  const installer = fs.readFileSync(fileURLToPath(new URL('../../install.sh', import.meta.url)), 'utf8');
  const aliasFunctions = installer.slice(installer.indexOf('alias_literal() {'), installer.indexOf('strip_managed_aliases() {'));
  const marker = path.join(checkout, 'bin', 'codex-hud');
  fs.writeFileSync(marker, '#!/bin/sh\nprintf "<%s>\\n" "$@"\n', { mode: 0o755 });
  for (const shell of ['bash', 'zsh', 'fish']) {
    if (spawnSync(shell, ['--version']).error?.code === 'ENOENT') continue;
    const rc = path.join(root, shell + '.rc');
    const env = { PATH: process.env.PATH, HOME: root, WRAPPER_PATH: marker, MARKER: '# codex-hud alias',
      INSTALL_CMD_PATH: marker, SYNC_CMD_PATH: marker, UPGRADE_CMD_PATH: marker, UNINSTALL_CMD_PATH: marker, HUD_TEST_RC: rc };
    const write = spawnSync('bash', ['-c', aliasFunctions + '\nwrite_aliases "$1" "$2"', 'fixture', rc, shell], { env, encoding: 'utf8' });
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
