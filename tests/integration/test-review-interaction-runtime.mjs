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
 tmux(['send-keys','-t',hud,'c','d','t','C-t']);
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
 tmux(['send-keys','-l','-t',hud,'\x1b[<65;5;3M']);
 await waitFor(()=>capture().split('\n').some(row=>row.includes('> ') && row.includes('History report')),'wheel selects the log-only session');
 tmux(['resize-pane','-t',hud,'-y','1']);
 await waitFor(()=>capture().includes('> History report'),'one-line overview displays the selected log');
 tmux(['send-keys','-t',hud,'Enter']);
 await waitFor(()=>capture().includes('History report') && capture().includes('no live HUD'),'Enter explains the log-only target in the same row');
 assert.equal(tmux(['list-clients','-F','#{session_name}']),'hud-one');
 tmux(['resize-pane','-t',hud,'-y','9']);
 tmux(['send-keys','-t',hud,'i']);
 await waitFor(()=>capture().includes(logId) && capture().includes('Rollout:'),'inspection shows the selected log identity and path');
 tmux(['send-keys','-t',hud,'Escape']);
 await waitFor(()=>!capture().includes('HUD info'),'return to the selected log in overview');
 tmux(['send-keys','-t',hud,'k']);
 await waitFor(()=>capture().split('\n').some(row=>row.includes('> ') && row.includes('Target label')),'k returns to the live target');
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
 tmux(['send-keys','-t',hud,'Enter']);
 await waitFor(()=>tmux(['list-clients','-F','#{session_name}']).includes(second),'Enter switches the real client to selected session');
 assert.equal(tmux(['display-message','-p','-t',second,'#{pane_id}']),secondMain);
 const doctor=JSON.parse(execFileSync(path.join(repo,'bin/codex-hud'),['--doctor','--json'],{env,encoding:'utf8',timeout:8000}));
 const diagnostic=doctor.panes.find(p=>p.pane===hud);
 assert.ok(diagnostic?.diagnosticsFresh,JSON.stringify(doctor));
 assert.ok('offset' in diagnostic.runtime.rollout);assert.ok('source' in diagnostic.runtime.binding);
 assert.deepEqual(diagnostic.runtime.quota,{source:'unavailable'},'no quota observation has no provenance or age');
 assert.equal(tmux(['display-message','-p','-t',main,'#{pane_pid}']),mainPid);
 console.log('test-review-interaction-runtime: PASS (label/help/keys/reload/Escape/Enter/filter/doctor, main panes preserved)');
}finally{
 client?.kill();try{tmux(['kill-server']);}catch{}
 fs.rmSync(root,{recursive:true,force:true});
}
