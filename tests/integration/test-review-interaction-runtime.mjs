import { stopTmux } from '../helpers/stop-tmux.mjs';
import { getCodexDataNamespace } from '../../dist/utils/codex-path.js';
import { visualLength } from '../../dist/render/colors.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'hu-'));
const repo=process.cwd(),socket=path.join(root,'tmux');fs.mkdirSync(socket);
const home=path.join(root,'home'),codexHome=path.join(home,'.codex');
fs.mkdirSync(path.join(codexHome,'sessions'),{recursive:true});fs.mkdirSync(path.join(codexHome,'shell_snapshots'));
fs.writeFileSync(path.join(codexHome,'config.toml'),'model="gpt-6-astra"\n');
const env={...process.env,HOME:home,CODEX_HOME:codexHome,TMUX_TMPDIR:socket,TERM:'xterm-256color'};
for(const key of Object.keys(env))if(key.startsWith('CODEX_HUD_')||key.startsWith('CMUX_')||['TMUX','TMUX_PANE','NO_COLOR','FORCE_COLOR'].includes(key))delete env[key];
const tmux=args=>execFileSync('tmux',args,{env,encoding:'utf8',timeout:8000}).trim();
const quote=s=>`'${s.replaceAll("'", "'\\''")}'`;
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function waitFor(check,label){for(let i=0;i<120;i++){if(check())return;await delay(50);}assert.fail(label);}
let client;
try {
 tmux(['-f','/dev/null','new-session','-d','-s','hud-one','-x','150','-y','35','exec sleep 180']);
 tmux(['set-option','-t','hud-one','status','off']);
 const main=tmux(['display-message','-p','-t','hud-one','#{pane_id}']);
 const command=`exec env CODEX_HUD_CWD=${quote(root)} CODEX_HUD_TMUX_SESSION=hud-one CODEX_HUD_LABEL='Runtime label' CODEX_HUD_HEIGHT_FIT=0 CODEX_HUD_LOG_FILE=${quote(path.join(root,'hud.log'))} ${quote(process.execPath)} ${quote(path.join(repo,'dist/index.js'))}`;
 const hud=tmux(['split-window','-d','-v','-l','9','-t','hud-one','-P','-F','#{pane_id}',command]);
 tmux(['set-option','-t','hud-one','@codex_hud_main_pane',main]);tmux(['set-option','-t','hud-one','@codex_hud_pane',hud]);
 const capture=()=>tmux(['capture-pane','-p','-t',hud]);
 await waitFor(()=>capture().includes('Runtime label'),'real renderer paints label');
 tmux(['send-keys', '-t', hud, 'B']);
 await waitFor(() => capture().includes('No recent live sessions'), 'empty history does not jump to another client');
 tmux(['send-keys', '-t', hud, 'B']);
 await waitFor(() => capture().includes('Runtime label'), 'B closes history');
 const persisted = () => JSON.parse(Buffer.from(tmux(['show-option','-qv','-t','hud-one','@codex_hud_ui']), 'base64')).preferences;
 tmux(['send-keys', '-t', hud, 'z']);
 await waitFor(() => capture().includes('Focus on'), 'z enables focus mode');
 assert.ok(!('focusMode' in persisted()), 'focus is private to the current renderer');
 tmux(['send-keys', '-t', hud, 'z']);
 await waitFor(() => capture().includes('Focus off'), 'z restores the regular HUD');
 tmux(['send-keys', '-t', hud, 'z', 'C-t', 'C-t', 'z']);
 await waitFor(() => capture().includes('Focus on'), 'switching views clears temporary focus');
 tmux(['send-keys', '-t', hud, 'z']);
 await waitFor(() => capture().includes('Focus off'), 'return from temporary focus');
 tmux(['resize-window', '-t', 'hud-one', '-x', '60', '-y', '35']);
 await waitFor(() => capture().split('\n')[0].includes('Runtime label'), 'title visible in a narrow HUD');
 tmux(['send-keys', '-t', hud, '-H', '1b', '5b', '49']);
 for (let sample = 0; sample < 8; sample++) {
   await delay(75);
   assert.ok(capture().split('\n')[0].includes('Runtime label'), 'focusing the HUD preserves the title');
 }
 const heading = capture().split('\n')[0];
 assert.ok(heading.includes('[?]'), 'narrow HUD has a visible help button');
 const helpColumn = visualLength(heading.split('[?]')[0]) + 2;
 tmux(['send-keys', '-l', '-t', hud, `\x1b[<0;${helpColumn};1M`]);
 await waitFor(() => capture().includes('HUD help'), 'click opens help without switching view');
 tmux(['send-keys', '-t', hud, 'Escape']);
 await waitFor(() => !capture().includes('HUD help'), 'close clicked help');
 tmux(['send-keys', '-t', hud, 'a']);
 await waitFor(() => capture().includes('Active agents') && capture().includes('No active agents'), 'single view opens the agent list');
 tmux(['send-keys', '-t', hud, 'Escape']);
 await waitFor(() => capture().includes('Runtime label'), 'return to single view');
 tmux(['resize-window', '-t', 'hud-one', '-x', '150', '-y', '35']);
 tmux(['set-buffer', '-b', 'hud-paste', 'r临时文本']);
 tmux(['paste-buffer', '-p', '-d', '-b', 'hud-paste', '-t', hud]);
 tmux(['send-keys', '-t', hud, '?']);
 await waitFor(() => capture().includes('HUD help'), 'pasted text outside the editor cannot open rename');
 tmux(['send-keys', '-t', hud, 'Escape']);
 await waitFor(() => !capture().includes('HUD help'), 'return from help after paste');
 tmux(['send-keys','-t',hud,'r']);
 await waitFor(()=>capture().includes('Rename this HUD'),'inline rename opens');
 assert.doesNotMatch(capture().split('\n')[0], /\[view\]/, 'rename has no view switch');
 tmux(['send-keys','-t',hud,'C-u']);
 tmux(['send-keys','-l','-t',hud,'交互修复']);
 tmux(['set-buffer','-b','hud-label',' notes ']);
 tmux(['paste-buffer','-p','-d','-b','hud-label','-t',hud]);
 tmux(['send-keys','-l','-t',hud,'today']);
 await waitFor(()=>capture().includes('交互修复 notes today|'),'bracketed paste keeps word boundaries in the editor');
 tmux(['send-keys','-t',hud,'Enter']);
 await waitFor(()=>capture().includes('交互修复 notes today')&&!capture().includes('Rename this HUD'),'inline rename saves the same words');
 tmux(['send-keys','-t',hud,'r']);await waitFor(()=>capture().includes('Rename this HUD'),'rename reopens');
 tmux(['send-keys','-t',hud,'C-u']);tmux(['send-keys','-l','-t',hud,'discarded']);tmux(['send-keys','-t',hud,'Escape']);
 await waitFor(()=>!capture().includes('Rename this HUD'),'Escape cancels rename');
 assert.ok(capture().includes('交互修复')&&!capture().includes('discarded'),'cancel preserves saved label');
 // The PTY may deliver the opener, pasted UTF-8 and Enter in one read.
 const rename = Buffer.from('r\x15合并输入\r').toString('hex').match(/../g);
 tmux(['send-keys', '-H', '-t', hud, ...rename]);
 await waitFor(() => capture().includes('合并输入') && capture().includes('[view]'), 'coalesced rename saves and restores switch');
 tmux(['send-keys','-t',hud,'?']);await waitFor(()=>capture().includes('HUD help'),'help opens');
 tmux(['send-keys','-t',hud,'Escape']);await waitFor(()=>!capture().includes('HUD help'),'Escape closes help');
 tmux(['send-keys','-t',hud,'i']);await waitFor(()=>capture().includes('HUD info'),'info opens');
 assert.ok(capture().includes('Target: hud-one'));
 tmux(['send-keys','-t',hud,'j']);await waitFor(()=>capture().includes('HUD info 2/'),'info pages');
 tmux(['send-keys','-t',hud,'Escape']);await waitFor(()=>!capture().includes('HUD info'),'Escape closes info');
 tmux(['send-keys','-t',hud,'i']);await waitFor(()=>capture().includes('HUD info'),'info reopens');
 tmux(['send-keys','-t',hud,'C-t']);await waitFor(()=>!capture().includes('HUD info'),'switching view closes info');
 tmux(['send-keys','-t',hud,'C-t']);
 tmux(['send-keys','-t',hud,'c','d','t']);
 await waitFor(()=>capture().includes('Tool text: full'),'one visible tool confirmation');
 assert.equal(capture().match(/tool (text|details):/ig)?.length,1);
 await waitFor(()=>!capture().includes('Tool text:'),'tool confirmation expires');
 tmux(['send-keys','-t',hud,'C-t']);
 await waitFor(()=>{try{const v=JSON.parse(Buffer.from(tmux(['show-option','-qv','-t','hud-one','@codex_hud_ui']),'base64'));return v.preferences.mode==='overview' && v.preferences.layout==='coexist' && v.preferences.details==='full' && v.preferences.tools==='full';}catch{return false;}},'keyboard choices persisted');
 const mainPid=tmux(['display-message','-p','-t',main,'#{pane_pid}']);
 tmux(['respawn-pane','-k','-t',hud,command]);
 await waitFor(()=>capture().includes('No active sessions'),'overview survives renderer reload');
 const saved=JSON.parse(Buffer.from(tmux(['show-option','-qv','-t','hud-one','@codex_hud_ui']),'base64'));
 assert.equal(saved.preferences.details,'full');assert.equal(saved.preferences.tools,'full');assert.equal(saved.preferences.layout,'coexist');
 assert.equal(saved.preferences.label,'合并输入','inline label survives reload without changing the launch seed');
 assert.equal(tmux(['display-message','-p','-t',main,'#{pane_pid}']),mainPid,'main process unchanged');
 // A real client is needed for switch-client. It only attaches to this private server.
 client=spawn('tmux',['-C','attach-session','-t','hud-one'],{env,stdio:['pipe','pipe','pipe']});client.stdout.on('data',()=>{});client.stderr.on('data',()=>{});
 await waitFor(()=>tmux(['list-clients','-F','#{session_name}']).includes('hud-one'),'control client attached');
 tmux(['select-pane','-t',hud]);tmux(['send-keys','-t',hud,'Escape']);
 await waitFor(()=>tmux(['display-message','-p','-t','hud-one','#{pane_id}'])===main,'Escape focuses real main pane');
 const second='hud-two',thread='fixture-target';
 tmux(['new-session','-d','-s',second,'exec sleep 180']);
 const secondMain=tmux(['display-message','-p','-t',second,'#{pane_id}']);
 const secondHud=tmux(['split-window','-d','-t',second,'-P','-F','#{pane_id}','exec sleep 180']);
 const rollout=path.join(root,'target.jsonl'),stamp=new Date().toISOString();
 fs.writeFileSync(rollout,[{timestamp:stamp,type:'session_meta',payload:{id:thread,cwd:root,timestamp:stamp}},
  {timestamp:stamp,type:'event_msg',payload:{type:'task_complete',turn_id:'t',error:{message:'fixture failed'}}}].map(JSON.stringify).join('\n')+'\n');
 tmux(['set-option','-t',second,'@codex_hud_main_pane',secondMain]);tmux(['set-option','-t',second,'@codex_hud_pane',secondHud]);
 tmux(['set-option','-t',second,'@codex_hud_bound',Buffer.from(JSON.stringify({namespace:getCodexDataNamespace(env),tmuxSession:second,sessionId:thread,rolloutPath:rollout,cwd:root,label:'Target label'})).toString('base64')]);
 const logId='019f2222-2222-7222-8222-222222222222';
 const localDay=new Date(), day=[localDay.getFullYear(),String(localDay.getMonth()+1).padStart(2,'0'),String(localDay.getDate()).padStart(2,'0')];
 const logDir=path.join(codexHome,'sessions',...day.map(String));fs.mkdirSync(logDir,{recursive:true});
 const logFile=path.join(logDir,`rollout-${day.join('-')}T00-00-00-${logId}.jsonl`);
 fs.writeFileSync(logFile,[
  {timestamp:stamp,type:'session_meta',payload:{id:logId,cwd:path.join(root,'other-project'),source:'cli'}},
  {timestamp:stamp,type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'History report'}]}},
  {timestamp:stamp,type:'event_msg',payload:{type:'task_started',turn_id:'log-turn'}},
  {timestamp:stamp,type:'event_msg',payload:{type:'task_complete',turn_id:'log-turn'}},
 ].map(JSON.stringify).join('\n')+'\n');
 tmux(['send-keys','-t',hud,'C-t','C-t']);
 await waitFor(()=>capture().includes('Target label') && capture().includes('History report'),'open and log-only sessions arrive in overview');
 tmux(['send-keys','-t',hud,'4']);
 await waitFor(() => capture().includes('Live 1/2') && capture().includes('Target label') && !capture().includes('History report'),
   '4 filters out history-only rows while keeping an actionable failure');
 tmux(['send-keys','-t',hud,'5']);
 await waitFor(() => capture().includes('Active 1/2') && capture().includes('Target label') && !capture().includes('History report'),
   '5 folds an already read completion');
 tmux(['send-keys','-t',hud,'0']);
 await waitFor(() => capture().includes('History report'), '0 restores the full list');
 tmux(['send-keys','-l','-t',hud,'\x1b[<65;5;3M']);
 await waitFor(()=>capture().split('\n').some(row=>row.includes('> ') && row.includes('History report')),'wheel selects the log-only session');
 tmux(['resize-pane','-t',hud,'-y','1']);
 await waitFor(()=>capture().includes('> History report'),'one-line overview displays the selected log');
 tmux(['send-keys','-t',hud,'Enter']);
 await waitFor(()=>capture().split('\n').some(row=>row.includes('History report') && row.includes('no live HUD')),
   'Enter explains the log-only target in the same row');
 assert.equal(tmux(['list-clients','-F','#{session_name}']),'hud-one');
 tmux(['resize-pane','-t',hud,'-y','9']);
 tmux(['send-keys','-t',hud,'i']);
 await waitFor(()=>capture().includes(logId) && capture().includes('Rollout:'),'inspection shows the selected log identity and path');
 tmux(['send-keys','-t',hud,'Escape']);
 await waitFor(()=>!capture().includes('HUD info'),'return to the selected log in overview');
 tmux(['send-keys','-t',hud,'k']);
 await waitFor(()=>capture().split('\n').some(row=>row.includes('> ') && row.includes('Target label')),'k returns to the live target');
 const clickRow = title => {
   const row = capture().split('\n').findIndex(line => line.includes(title)) + 1;
   assert.ok(row > 0, 'clicked row must be painted');
   tmux(['send-keys','-l','-t',hud,`\x1b[<0;6;${row}M\x1b[<0;6;${row}m`]);
 };
 const selected = text => capture().split('\n').some(line => line.includes('> ') && line.includes(text));
 clickRow('History report');
 await waitFor(() => selected('History report'), 'single click selects the displayed log row');
 tmux(['send-keys','-t',hud,'p']);
 await waitFor(() => capture().indexOf('History report') < capture().indexOf('Target label') &&
   capture().split('\n').some(row => row.includes('*') && row.includes('History report')), 'pin reorders the list');
 await waitFor(() => JSON.parse(Buffer.from(tmux(['show-option','-qv','-t','hud-one','@codex_hud_ui']),'base64')).preferences.pinned.includes(logId),
   'pins are saved per viewer');
 tmux(['send-keys','-t',hud,'p','3']);
 await waitFor(() => capture().includes('Completed') && capture().includes('History report') &&
   !capture().includes('Target label'), 'completed filter excludes failed turns');
 tmux(['send-keys','-t',hud,'0']);
 await waitFor(() => capture().includes('Target label'), 'show all');
 const search = Buffer.from('/hIStOry\r').toString('hex').match(/../g);
 tmux(['send-keys','-H','-t',hud,...search]);
 await waitFor(() => selected('History report') && !capture().includes('Target label') && capture().includes('/hIStOry'),
   'coalesced search applies without interpreting r as rename or Enter as jump');
 tmux(['send-keys','-t',hud,'/','C-u']);
 tmux(['set-buffer','-b','hud-search','随便一个词']);
 tmux(['paste-buffer','-p','-d','-b','hud-search','-t',hud]);
 await waitFor(() => capture().includes('随便一个词|') && capture().includes('No matching'), 'search accepts UTF-8 paste');
 tmux(['send-keys','-t',hud,'Escape']);
 await waitFor(() => selected('History report') && !capture().includes('Target label'), 'cancel restores applied query');
 tmux(['send-keys','-t',hud,'Escape']);
 await waitFor(() => capture().includes('Target label'), 'Esc clears search');
 const appendEvent = type => fs.appendFileSync(logFile, JSON.stringify({timestamp:new Date().toISOString(),type:'event_msg',
   payload:{type,turn_id:'log-turn-2'}})+'\n');
 appendEvent('task_started');
 await waitFor(() => capture().includes('Thinking'), 'watch peer start');
 appendEvent('task_complete');
 const unread = () => capture().split('\n').some(row => row.includes('History report') && row.includes('+'));
 await waitFor(unread, 'new peer completion receives an unread marker');
 const receipts = () => Buffer.from(tmux(['show-option','-qv','-t','hud-one','@codex_hud_read']), 'base64').toString();
 const reload = () => tmux(['respawn-pane','-k','-t',hud,command]);
 tmux(['send-keys','-t',hud,'g','5']);
 await waitFor(() => capture().includes('By project') && capture().includes('Active 2/2') && unread(),
   'unread completions stay visible when quiet rows are folded');
 await waitFor(() => receipts().includes('"unread"') &&
   JSON.parse(Buffer.from(tmux(['show-option','-qv','-t','hud-one','@codex_hud_ui']),'base64')).preferences.filter === 'active',
   'both session-local options reach tmux before restart');
 assert.doesNotMatch(receipts(), /History report|Target label|log-turn|019f2222|other-project/,
   'the read checkpoint contains no raw IDs, paths, labels or prompts');
 reload();
 await waitFor(() => capture().includes('By project') && capture().includes('Active 2/2') && unread(),
   'the completion survives a renderer replacement together with grouping and filters');
 clickRow('History report');
 await waitFor(() => selected('History report') && !unread(), 'click acknowledges only that completion');
 tmux(['send-keys','-t',hud,'j']);
 await waitFor(() => selected('Target label') && !capture().includes('History report'),
   'a selected completion stays until the cursor leaves it');
 await waitFor(() => !receipts().includes('"unread"'), 'the acknowledgement reaches tmux');
 reload();
 await waitFor(() => capture().includes('By project') && capture().includes('Active 1/2') && selected('Target label'),
   'a second replacement does not mark read history again');
 tmux(['send-keys','-t',hud,'g','0']);
 await waitFor(() => capture().includes('History report') && !unread() && !capture().includes('By project'),
   'status grouping restores the acknowledged completion without a marker');
 clickRow('History report');
 await waitFor(() => selected('History report'), 'select a read completion to mark explicitly');
 tmux(['send-keys','-t',hud,'m','u']);
 await waitFor(() => capture().includes('Unread 1/2') && unread() && !capture().includes('Target label'),
   'u narrows the overview to marked or completed unread rows');
 const prefs = () => JSON.parse(Buffer.from(tmux(['show-option','-qv','-t','hud-one','@codex_hud_ui']),'base64')).preferences;
 await waitFor(() => prefs().filter === 'unread' && receipts().includes('"marked"'), 'manual mark and filter persisted');
 // A slow first pass can publish a bound label before parsing its rollout.
 // Hold just that row until the navigation test releases it.
 const release = path.join(root, 'target-ready');
 const defer = path.join(root, 'defer-target.mjs');
 fs.writeFileSync(defer, `
   import fs from 'node:fs';
   import { OverviewCollector } from ${JSON.stringify('file://' + path.join(repo, 'dist/collectors/overview.js'))};
   const refresh = OverviewCollector.prototype.refresh;
   OverviewCollector.prototype.refresh = async function(...args) {
     const snapshot = await refresh.apply(this, args);
     if (fs.existsSync(${JSON.stringify(release)})) return snapshot;
     return { ...snapshot, sessions: snapshot.sessions.map(row => row.id === ${JSON.stringify(thread)}
       ? { ...row, refreshing: true, turnActivity: undefined } : row) };
   };
 `);
 tmux(['respawn-pane','-k','-t',hud,command.replace(quote(process.execPath), `${quote(process.execPath)} --import ${quote(defer)}`)]);
 await waitFor(() => capture().includes('Unread 1/2') && unread(), 'a manually marked log survives reload');
 tmux(['send-keys','-H','-t',hud,...Buffer.from('/umnN').toString('hex').match(/../g)]);
 await waitFor(() => capture().includes('/umnN|') && capture().includes('No matching'), 'navigation keys stay text in the editor');
 tmux(['send-keys','-t',hud,'Escape']);
 await waitFor(() => selected('History report') && unread(), 'editor cancel keeps the unread filter');
 tmux(['send-keys','-t',hud,'m']);
 await waitFor(() => capture().includes('No unread sessions') && !receipts().includes('"marked"'),
   'marking the last unread row read empties the filter');
 tmux(['send-keys','-t',hud,'Escape']);
 await waitFor(() => prefs().filter === 'all' && capture().includes('Target label') && capture().includes('History report'),
   'Esc clears the filter before attempting to focus the main pane');
 for (const key of ['n', 'N']) {
   clickRow('History report');
   await waitFor(() => selected('History report'), 'navigation starts on a quiet row');
   if (key === 'n') {
     assert.match(capture(), /Target label.*Updating/);
     // Keep the old snapshot on screen for the keypress. The next refresh
     // sees the real failed turn and must complete that same navigation.
     tmux(['send-keys','-t',hud,key]);
     fs.writeFileSync(release, '');
   } else tmux(['send-keys','-t',hud,key]);
   await waitFor(() => selected('Target label'), key + ' selects the outstanding issue without opening it');
   assert.equal(tmux(['list-clients','-F','#{session_name}']),'hud-one');
 }
 tmux(['send-keys','-H','-t',hud,...Buffer.from('/draft\x14\r').toString('hex').match(/../g)]);
 await waitFor(() => prefs().mode === 'single' && !capture().includes('/draft'), 'a view switch cancels the search draft');
 tmux(['send-keys','-H','-t',hud,'14','0d']);
 await waitFor(() => prefs().mode === 'overview' && selected('Target label'), 'coalesced view switch does not consume Enter as navigation');
 await delay(200);
 assert.equal(tmux(['list-clients','-F','#{session_name}']),'hud-one','the switch did not jump to the selected peer');
 clickRow('Target label');
 await waitFor(() => selected('Target label'), 'click on the live row selects without jumping');
 assert.equal(tmux(['list-clients','-F','#{session_name}']),'hud-one');
 tmux(['send-keys','-t',hud,'f']);
 tmux(['send-keys','-l','-t',hud,'\x1b[<65;5;3M']);
 await waitFor(()=>capture().includes('> '),'selected overview row is visible');
 for (const [key, heading] of [['?', 'HUD help'], ['i', 'HUD info']]) {
   tmux(['send-keys','-t',hud,key]);
   await waitFor(()=>capture().includes(heading),'overlay open');
   tmux(['send-keys','-t',hud,'Enter','f']);
   await delay(200);
   assert.equal(tmux(['list-clients','-F','#{session_name}']),'hud-one','overlay consumes Enter');
   assert.ok(capture().includes(heading));
   tmux(['send-keys','-t',hud,'Escape']);
   await waitFor(()=>!capture().includes(heading),'overlay closed');
 }
 tmux(['resize-window','-t','hud-one','-x','32','-y','35']);
 tmux(['resize-pane','-t',hud,'-y','5']);
 await waitFor(() => selected('hud-two') && capture().includes('Failed'), '32x5 still shows the selected target');
 tmux(['send-keys','-H','-t',hud,...Buffer.from('/Target\r\r').toString('hex').match(/../g)]);
 await waitFor(()=>tmux(['list-clients','-F','#{session_name}']).includes(second),
   'coalesced search, confirm and Enter switch the real client at 32 columns');
 assert.equal(tmux(['display-message','-p','-t',second,'#{pane_id}']),secondMain);
 const doctor=JSON.parse(execFileSync(path.join(repo,'bin/codex-hud'),['--doctor','--json'],{env,encoding:'utf8',timeout:8000}));
 const diagnostic=doctor.panes.find(p=>p.pane===hud);
 assert.ok(diagnostic?.diagnosticsFresh,JSON.stringify(doctor));
 assert.equal(diagnostic.diagnosticsStatus,'fresh');
 assert.ok(diagnostic.diagnosticsAgeMs >= 0 && diagnostic.diagnosticsAgeMs < 30000);
 assert.ok('offset' in diagnostic.runtime.rollout);assert.ok('source' in diagnostic.runtime.binding);
 assert.deepEqual(diagnostic.runtime.quota,{source:'unavailable'},'no quota observation has no provenance or age');
 assert.equal(tmux(['display-message','-p','-t',main,'#{pane_pid}']),mainPid);
}finally{
 client?.kill();await stopTmux(env.TMUX_TMPDIR);
 fs.rmSync(root,{recursive:true,force:true, maxRetries: 3, retryDelay: 50 });
}
console.log('test-review-interaction-runtime: PASS (labels, keys, filters, grouping, unread across reload, doctor, main panes preserved)');
