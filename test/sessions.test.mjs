import { createServer } from 'node:http';
import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';
import { isolatedEnv } from '../lib/environment.mjs';
import { DEFAULT_SESSION_REPLACEMENT } from '../lib/session-settings.mjs';

let python;
for (const cmd of ['python3','python',...(process.platform === 'win32' ? ['py'] : [])]) {
  const args = cmd === 'py' ? ['-3'] : [];
  const probe=spawnSync(cmd,[...args,'-c','import sys; print(sys.executable);sys.exit(sys.version_info < (3,9))'],{encoding:'utf8'});
  if(probe.status===0){python=probe.stdout.trim();break;}
}
const sandbox=mkdtempSync(join(tmpdir(),'ap-sessions-'));
const env={...isolatedEnv(sandbox),HOME:sandbox,USERPROFILE:sandbox,CODEX_HOME:join(sandbox,'.codex'),CLAUDE_CONFIG_DIR:join(sandbox,'.claude'),AGENT_PURGE_HOME:join(sandbox,'data'),AGENT_PURGE_OPENCODE_DB:join(sandbox,'missing.db'),CODEX_THREAD_HISTORY_DB:join(sandbox,'missing.sqlite'),AGENT_PURGE_PYTHON:python || join(sandbox,'missing-python'),PATH:''};
const file=join(env.CODEX_HOME,'sessions','rollout-2026-12-03T17-17-44-01a23b32-0701-7872-b328-c57c6c0f5d98.jsonl');
mkdirSync(join(env.CODEX_HOME,'sessions'),{recursive:true});
const raw=JSON.stringify({type:'response_item',payload:{type:'message',role:'assistant',id:'m',content:[{type:'output_text',text:'Original manual target'}]}})+'\n';
writeFileSync(file,raw);
writeFileSync(join(env.CODEX_HOME,'session_index.jsonl'),JSON.stringify({id:'01a23b32-0701-7872-b328-c57c6c0f5d98',thread_name:'Named Session'})+'\n');
let child,base;
async function start(customEnv=env){
  child=spawn(process.execPath,[resolve('web/server.mjs'),'--serve','0'],{cwd:sandbox,env:customEnv,stdio:['ignore','pipe','pipe']});
  let logs='';child.stderr.on('data',b=>logs+=b);
  base=await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error(logs||'server timeout')),15000);child.once('exit',c=>{clearTimeout(timer);reject(new Error(`exit ${c}: ${logs}`));});child.stdout.on('data',b=>{const m=String(b).match(/http:\/\/127\.0\.0\.1:\d+/);if(m){clearTimeout(timer);resolve(m[0]);}});});
}
async function stop(){const current=child;child=null;if(current && current.exitCode===null && current.signalCode===null){const done=new Promise(r=>current.once('exit',r));current.kill();await done;}}
async function request(action,payload,status=200){const r=await fetch(`${base}/api/sessions/${action}`,{method:payload?'POST':'GET',headers:{'content-type':'application/json'},body:payload?JSON.stringify(payload):undefined});const value=await r.json();assert.equal(r.status,status,JSON.stringify(value));return value;}
test.after(async()=>{await stop();rmSync(sandbox,{recursive:true,force:true});});

test('Python engine and Node settings agree on the default replacement',{skip:!python},()=>{
  const result=spawnSync(python,['-I','-B',resolve('session_engine/bridge.py')],{env,input:JSON.stringify({action:'status'}),encoding:'utf8',timeout:10000});
  assert.equal(result.status,0,result.stderr||result.stdout);
  assert.equal(JSON.parse(result.stdout).replacement,DEFAULT_SESSION_REPLACEMENT);
});

test('session engine standard-library regression suite',{skip:!python},()=>{
  const result=spawnSync(python,['-B',resolve('test/session_engine_test.py'),'-v'],{env,encoding:'utf8',timeout:30000});
  assert.equal(result.status,0,result.stderr||result.stdout);
});

test('compiled-resource session engine extracts the complete snapshot without a sibling checkout',{skip:!python},()=>{
  const source=resolve('.');
  const names=['__init__.py','bridge.py','file_ops.py',...['__init__','constants','detector','formats','parser','patcher','sqlite_adapter','thread_history','session_titles'].map(n=>`core/${n}.py`)];
  const resources=Object.fromEntries(names.map(name=>[`session_engine/${name}`,join(source,'session_engine',name)]));
  const script=`globalThis.__AGENT_PURGE_FILES=${JSON.stringify(resources)}; const {sessionAction}=await import(${JSON.stringify(pathToFileURL(join(source,'lib/sessions.mjs')).href)}); const status=await sessionAction('status'); if(!status.available)throw new Error(JSON.stringify(status)); console.log(JSON.stringify(status));`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',script],{cwd:sandbox,env,encoding:'utf8',timeout:30000});
  assert.equal(result.status,0,result.stderr||result.stdout);
  const status=JSON.parse(result.stdout);
  assert.equal(status.available,true);
  assert.equal(status.replacement,DEFAULT_SESSION_REPLACEMENT);
});

test('session HTTP lifecycle: names, manual preview/patch/restore, CAS and same-origin',{skip:!python},async()=>{
  await start();
  const status=await request('status');
  assert.equal(status.available,true);
  assert.equal(status.replacement,DEFAULT_SESSION_REPLACEMENT);
  assert.equal((await fetch(`${base}/sessions.js`)).status,200);
  const listing=await request('list',{scan:true});
  assert.equal(listing.sessions.length,1);assert.equal(listing.sessions[0].title,'Named Session');
  const id=listing.sessions[0].id;
  const detail=await request('detail',{id});assert.equal(detail.detected,0);
  const opts={id,expected_revision:detail.revision,selected_lines:[1],clean_reasoning:false,replacements:{1:'Edited without rule match'}};
  const preview=await request('preview',opts);assert.equal(preview.replacements,1);
  assert.equal(readFileSync(file,'utf8'),raw,'preview is read-only');
  await request('patch',{...opts,preview_token:'wrong'},409);
  const denied=await fetch(`${base}/api/sessions/patch`,{method:'POST',headers:{origin:'https://foreign.invalid','content-type':'application/json'},body:JSON.stringify({...opts,preview_token:preview.preview_token})});assert.equal(denied.status,403);
  const patched=await request('patch',{...opts,preview_token:preview.preview_token});
  assert.match(readFileSync(file,'utf8'),/Edited without rule match/);
  await request('patch',{...opts,preview_token:preview.preview_token},409);
  const backups=await request(`backups?id=${id}`);assert.equal(backups.backups.length,1);
  await request('restore',{id,expected_revision:patched.new_revision,backup_id:patched.backup.id});
  assert.equal(readFileSync(file,'utf8'),raw);
  const subagent=join(env.CODEX_HOME,'sessions','child.jsonl');
  const childRaw=JSON.stringify({type:'session_meta',payload:{source:{subagent:{other:'guardian'}}}})+'\n'+raw;
  writeFileSync(subagent,childRaw);
  try {
    const mainOnly=await request('list',{scan:true});
    assert.equal(mainOnly.sessions.length,1,'subagents are excluded before scanning');
    assert.equal(readFileSync(subagent,'utf8'),childRaw,'subagent file is untouched');
  }finally{rmSync(subagent);}
  await request('detail',{id:'/etc/passwd'},400);
  await request('preview',{id,expected_revision:detail.revision,selected_lines:null},400);
  await stop();
});

test('session HTTP recent metadata and targeted detection skip older content',{skip:!python},async()=>{
  const old=join(env.CODEX_HOME,'sessions','old.jsonl');
  writeFileSync(old,raw);const cutoff=Math.floor(Date.now()/1000)-3600;utimesSync(old,cutoff-10,cutoff-10);
  try {
    await start();
    const list=await request('list',{modified_since:cutoff,scan:false});
    assert.equal(list.sessions.length,1);assert.equal(list.sessions[0].detected,undefined);
    const targeted=await request('list',{scan:true,scan_ids:[list.sessions[0].id]});
    assert.equal(targeted.sessions.length,2);
    assert.equal(targeted.sessions.find(s=>s.id===list.sessions[0].id).detected,0);
    assert.equal(targeted.sessions.find(s=>s.id!==list.sessions[0].id).detected,undefined);
    await request('list',{modified_since:'yesterday'},400);
    await request('list',{scan:true,scan_ids:['bad']},400);
    assert.equal(readFileSync(file,'utf8'),raw);assert.equal(readFileSync(old,'utf8'),raw);
  }finally{await stop();rmSync(old);}
});

test('user input clear HTTP lifecycle validates selection, preview token and restores the original',{skip:!python},async()=>{
  const input=JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'input to clear'},{type:'input_image',image_url:'keep'}]}})+'\n';
  writeFileSync(file,input+raw);
  try{
    await start();const list=await request('list',{}),id=list.sessions[0].id;
    const detail=await request('detail',{id});
    const opts={id,expected_revision:detail.revision,selected_lines:[],user_clear_lines:[1],clean_reasoning:false};
    const preview=await request('preview',opts);
    assert.equal(preview.user_cleared,1);assert.equal(preview.replacements,0);assert.equal(preview.reasoning,0);
    assert.equal(readFileSync(file,'utf8'),input+raw);
    await request('preview',{...opts,user_clear_lines:[2]},400);
    await request('patch',{...opts,user_clear_lines:[],preview_token:preview.preview_token},409);
    const result=await request('patch',{...opts,preview_token:preview.preview_token});
    const user=JSON.parse(readFileSync(file,'utf8').split('\n')[0]);assert.equal(user.payload.content[0].text,'');assert.equal(user.payload.content[1].image_url,'keep');
    assert.ok(readFileSync(file,'utf8').endsWith(raw));
    await request('restore',{id,expected_revision:result.new_revision,backup_id:result.backup.id});assert.equal(readFileSync(file,'utf8'),input+raw);
  }finally{await stop();writeFileSync(file,raw);}
});

test('AI HTTP settings/test/rewrite uses persisted config, masks keys and leaves files untouched',{skip:!python},async()=>{
  const requests=[];
  const mock=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;requests.push({authorization:req.headers.authorization,body:JSON.parse(raw)});res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{content:'Generated draft'}}]}));});
  await new Promise(r=>mock.listen(0,'127.0.0.1',r));
  try {
    await start();
    let settings=await request('settings');
    settings=await request('save-settings',{expected_revision:settings.settings_revision,ai_enabled:true,ai_endpoint:`http://127.0.0.1:${mock.address().port}/v1`,ai_key:'http-fixture-key',ai_model:'mock-model',custom_keywords:{zh:['自定义'],en:['Original manual target']}});
    assert.equal(settings.ai_key,undefined);assert.equal(settings.ai_key_configured,true);assert.ok(!JSON.stringify(settings).includes('http-fixture-key'));
    assert.equal((await request('ai-test',{})).ok,true);
    const list=await request('list',{scan:true});const id=list.sessions[0].id;assert.equal(list.sessions[0].detected,1,'persisted custom keywords are used without browser overrides');
    const detail=await request('detail',{id});
    const rewrite=await request('ai-rewrite',{id,expected_revision:detail.revision,selected_lines:[1]});
    assert.equal(rewrite.generated,1);assert.equal(rewrite.items[0].line_num,1);assert.equal(rewrite.items[0].replacement,'Generated draft');
    assert.equal(readFileSync(file,'utf8'),raw,'AI only creates drafts');assert.equal(requests[0].authorization,'Bearer http-fixture-key');
    await request('ai-rewrite',{id,expected_revision:'stale',selected_lines:[1]},409);
    await request('save-settings',{expected_revision:'stale',ai_model:'overwrite'},409);
    const denied=await fetch(`${base}/api/sessions/save-settings`,{method:'POST',headers:{origin:'https://foreign.invalid','content-type':'application/json'},body:JSON.stringify({expected_revision:settings.settings_revision,ai_model:'overwrite'})});assert.equal(denied.status,403);
    assert.equal((await request('settings')).ai_model,'mock-model');
    assert.equal((await fetch(`${base}/session-model.mjs`)).status,200);
    await stop();
  } finally {await stop();await new Promise(r=>mock.close(r));}
});

test('missing Python does not break the existing configuration console',async()=>{
  await start({...env,AGENT_PURGE_PYTHON:join(sandbox,'missing-python')});
  const status=await request('status');assert.equal(status.available,false);assert.match(status.reason,/Python/);
  const r=await fetch(`${base}/api/state`);assert.equal(r.status,200);const state=await r.json();assert.ok(Array.isArray(state.personas));
  assert.equal((await fetch(base)).status,200);
  await stop();
});
