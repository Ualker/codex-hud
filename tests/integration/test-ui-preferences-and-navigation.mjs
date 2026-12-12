import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPreferences,savePreferences,focusSession } from '../../dist/ui/state.js';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hud-ui-'));
const env={...process.env};
try{
 const state=path.join(dir,'state'),log=path.join(dir,'actions');
 process.env.PATH=dir+path.delimiter+process.env.PATH;
 process.env.HUD_TEST_UI=state;process.env.HUD_TEST_ACTIONS=log;
 for(const key of Object.keys(process.env))if(key.startsWith('CODEX_HUD_')||key.startsWith('CMUX_'))delete process.env[key];
 process.env.HUD_TEST_BOUND=Buffer.from(JSON.stringify({namespace:getCodexDataNamespace(),sessionId:'thread',tmuxSession:'target'})).toString('base64');
 fs.writeFileSync(path.join(dir,'tmux'),`#!/bin/sh
[ "$1" != -u ] || shift
case "$1" in
 show-option) case "$5" in
  @codex_hud_ui) cat "$HUD_TEST_UI";;
  @codex_hud_main_pane) echo %11;;
  @codex_hud_bound) echo "$HUD_TEST_BOUND";;
 esac;;
 set-option) printf '%s' "$6" > "$HUD_TEST_UI";;
 display-message) printf 'target\\t$23\\t%%11\\t0\\t1\\t%s\\t%s\\t%s\\n' "$HUD_TEST_TARGET_WORKSPACE" "$HUD_TEST_TARGET_SURFACE" "$HUD_TEST_BOUND";;
 list-clients) case "$3" in
  %11) printf '%s' "$HUD_TEST_CLIENTS";;
  *) printf 'source-client\\t%s\\n' "$HUD_TEST_SOURCE_SURFACE";;
 esac;;
 if-shell) printf '%s\\n' "$6" >> "$HUD_TEST_ACTIONS";;
esac
`,{mode:0o755});
 const prefs={mode:'overview',details:'full',tools:'off',layout:'coexist',label:'Review job',filter:'attention'};
 await savePreferences('target',prefs);
 assert.deepEqual(await loadPreferences('target'),{ ...prefs, pinned: [] }, 'existing preferences load without pins');
 const pinned = { ...prefs, pinned: ['thread', 'other-task'], filter: 'waiting' };
 await savePreferences('target',pinned);
 assert.deepEqual(await loadPreferences('target'),pinned, 'pins and status filter survive reload');
 process.env.CODEX_HUD_LAYOUT='standard';assert.equal((await loadPreferences('target')).layout,'standard');
 delete process.env.CODEX_HUD_LAYOUT;
 assert.equal(await focusSession('target','stale-thread'),false);assert.equal(fs.existsSync(log),false,'stale binding causes no navigation');
 assert.equal(await focusSession('target','thread'),true);
 assert.match(fs.readFileSync(log,'utf8'),/switch-client -c 'source-client' -t %11 ; select-pane -t %11/);
 process.env.HUD_TEST_BOUND=Buffer.from(JSON.stringify({namespace:getCodexDataNamespace(),sessionId:null,tmuxSession:'target',freshPrompt:true})).toString('base64');
 assert.equal(await focusSession('target','hud:target'),true,'a confirmed pending row navigates by pane identity');
 assert.equal(await focusSession('target','thread'),false,'the previous session cannot navigate after clear');
 process.env.HUD_TEST_BOUND=Buffer.from(JSON.stringify({namespace:getCodexDataNamespace(),sessionId:'replacement',tmuxSession:'target'})).toString('base64');
 assert.equal(await focusSession('target','hud:target'),false,'a pending row expires when its real thread arrives');

 const workspace = '11111111-1111-4111-8111-111111111111';
 const surface = '22222222-2222-4222-8222-222222222222';
 process.env.CODEX_HUD_TMUX_SESSION = 'source';
 process.env.CMUX_SURFACE_ID = '33333333-3333-4333-8333-333333333333';
 process.env.HUD_TEST_TARGET_WORKSPACE = workspace;
 process.env.HUD_TEST_TARGET_SURFACE = surface;
 process.env.HUD_TEST_CLIENTS = '123\t/dev/ttys007\t' + surface + '\n';
 process.env.HUD_TEST_FOCUS_EXIT = '0';
 const terminal = {tty: 'ttys007', workspace_id: workspace, surface_id: surface, runtime_surface_ready: true};
 process.env.HUD_TEST_TERMINALS = JSON.stringify({terminals: [terminal]});
 fs.writeFileSync(path.join(dir, 'cmux'), `#!/bin/sh
case "$1" in
 rpc) printf '%s' "$HUD_TEST_TERMINALS";;
 focus-panel) printf '%s\\n' "$*" >> "$HUD_TEST_ACTIONS"; exit "$HUD_TEST_FOCUS_EXIT";;
 *) exit 1;;
esac
`, {mode: 0o755});
 fs.writeFileSync(log, '');
 assert.equal(await focusSession('target', 'replacement'), true);
 assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [
   'focus-panel --panel ' + surface + ' --workspace ' + workspace, 'select-pane -t %11'
 ], 'Enter focuses the target cmux tab and its main pane without moving either tmux client');

 const nativeCli = path.join(dir, 'bundled-cmux');
 fs.renameSync(path.join(dir, 'cmux'), nativeCli);
 fs.writeFileSync(path.join(dir, 'cmux'), '#!/bin/sh\nexit 1\n', {mode: 0o755});
 process.env.CMUX_LIVE_TMUX_CONTEXT_REAL_CLI = nativeCli;
 fs.writeFileSync(log, '');
 const windowId = '44444444-4444-4444-8444-444444444444';
 const movedWorkspace = '55555555-5555-4555-8555-555555555555';
 process.env.HUD_TEST_TERMINALS = JSON.stringify({terminals: [{...terminal, window_id: windowId, workspace_id: movedWorkspace}]});
 assert.equal(await focusSession('target', 'replacement'), true, 'use the bundled cmux when PATH contains a hook router');
 assert.ok(fs.readFileSync(log, 'utf8').includes('--workspace ' + movedWorkspace + ' --window ' + windowId),
   'a moved tab uses its current workspace and window');

 async function refused(message) {
   fs.writeFileSync(log, '');
   assert.equal(await focusSession('target', 'replacement'), false, message);
   assert.equal(fs.readFileSync(log, 'utf8'), '', message);
 }
 process.env.HUD_TEST_CLIENTS += 'client-two\t/dev/ttys008\n';
 await refused('two clients on the target are ambiguous');
 process.env.HUD_TEST_CLIENTS = '';
 await refused('a detached target cannot take over the source tab');
 delete process.env.CMUX_SURFACE_ID;
 delete process.env.HUD_TEST_TARGET_SURFACE;
 delete process.env.HUD_TEST_TARGET_WORKSPACE;
 process.env.HUD_TEST_SOURCE_SURFACE = '33333333-3333-4333-8333-333333333333';
 await refused('a plain tmux session later attached from cmux must preserve its tab');
 process.env.HUD_TEST_TARGET_SURFACE = surface;
 process.env.HUD_TEST_TARGET_WORKSPACE = workspace;
 process.env.HUD_TEST_CLIENTS = '123\t/dev/ttys007\t' + surface + '\n';
 process.env.HUD_TEST_TERMINALS = JSON.stringify({terminals: [{...terminal, surface_id: process.env.HUD_TEST_SOURCE_SURFACE}]});
 await refused('a reused TTY cannot select a different registered surface');
 process.env.HUD_TEST_TERMINALS = JSON.stringify({terminals: [terminal, {...terminal, surface_id: 'other'}]});
 await refused('duplicate ready surfaces for one TTY are ambiguous');
 process.env.HUD_TEST_TERMINALS = JSON.stringify({terminals: [{...terminal, runtime_surface_ready: false}]});
 await refused('a stale surface cannot receive focus');
 process.env.HUD_TEST_TERMINALS = JSON.stringify({terminals: [terminal]});
 process.env.HUD_TEST_FOCUS_EXIT = '1';
 assert.equal(await focusSession('target', 'replacement'), false);
 assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /switch-client|select-pane/, 'a cmux failure cannot change tmux routing');

 fs.writeFileSync(log, '');
 process.env.CODEX_HUD_TMUX_SESSION = 'target';
 assert.equal(await focusSession('target'), true);
 assert.equal(fs.readFileSync(log, 'utf8').trim(), 'select-pane -t %11', 'Escape within the same HUD only returns keyboard focus');
 fs.writeFileSync(state,'bad-base64');assert.equal((await loadPreferences('target')).mode,'single');
 console.log('test-ui-preferences-and-navigation: PASS');
}finally{
 for(const key of Object.keys(process.env))if(!(key in env))delete process.env[key];Object.assign(process.env,env);
 fs.rmSync(dir,{recursive:true,force:true});
}
