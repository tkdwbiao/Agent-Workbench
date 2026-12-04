import './isolate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSessionManager} from '../web/sessions.js';
import {recentSessionSince} from '../web/session-model.mjs';

// Tiny DOM for the list lifecycle: production render/event handlers, no browser needed.
class Element {
  constructor(tag,attrs={}) {this.tag=tag;this.attrs={};this.children=[];this.listeners={};this.dataset={};this.open=false;this.parent=null;this.connected=false;for(const [k,v] of Object.entries(attrs))if(v!==undefined&&v!==false)this.setAttribute(k,v);}
  setAttribute(k,v) {this.attrs[k]=String(v);if(k==='class')this.className=String(v);if(k==='value')this.value=v;if(k==='disabled')this.disabled=Boolean(v);if(k.startsWith('data-'))this.dataset[k.slice(5).replace(/-([a-z])/g,(_,c)=>c.toUpperCase())]=String(v);}
  append(...values) {for(const value of values.flat(Infinity))if(value!==null&&value!==undefined&&value!==false){this.children.push(value);if(value instanceof Element)value.parent=this;}}
  replaceChildren(...values) {for(const child of this.children)if(child instanceof Element)child.parent=null;this.children=[];this.append(...values);}
  get isConnected() {return this.connected||Boolean(this.parent?.isConnected);}
  get classList() {return {add:(...names)=>{this.className=[this.className||'',...names].join(' ');}};}
  get textContent() {return this.children.map(value=>value instanceof Element?value.textContent:String(value)).join('');}
  set textContent(value) {this.replaceChildren(String(value));}
  addEventListener(type,fn) {(this.listeners[type]??=[]).push(fn);}
  fire(type) {for(const fn of this.listeners[type]||[])fn({target:this});}
  querySelectorAll(selector) {const all=this.children.filter(c=>c instanceof Element).flatMap(c=>[c,...c.querySelectorAll('*')]);return all.filter(el=>selector==='*'||selector.startsWith('.')?selector==='*'||(el.className||'').split(' ').includes(selector.slice(1)):selector.startsWith('[')?Object.hasOwn(el.attrs,selector.slice(1,-1)):el.tag===selector);}
  querySelector(selector) {return this.querySelectorAll(selector)[0]||null;}
}
const node=(tag,attrs,...children)=>{const element=new Element(tag,attrs);element.append(...children);return element;};
const waitIdle=async root=>{for(let n=0;n<100;n++){await new Promise(r=>setImmediate(r));if(root.attrs['aria-busy']==='false')return;}throw new Error('UI did not become idle');};
const group=(root,key)=>root.querySelectorAll('details').find(el=>el.dataset.dateGroup===key);

test('session list starts collapsed and recent, scans only expanded groups, and loads history on demand',async()=>{
  const root=new Element('main'),settingsRoot=new Element('section'),actionsRoot=new Element('div');root.connected=settingsRoot.connected=actionsRoot.connected=true;
  const now=new Date(),cutoff=recentSessionSince(now);
  const entries=[{id:'a'.repeat(64),title:'Today',mtime:now.getTime()/1000},{id:'b'.repeat(64),title:'Yesterday',mtime:cutoff+1},{id:'c'.repeat(64),title:'Older',mtime:cutoff-86400*20}].map(e=>({...e,session_id:e.id,format:'codex',size:100,path:'/fixture',project:'',updated:'fixture'}));
  const calls=[],notices=[];
  const api=async(action,payload)=>{
    calls.push({action,payload});
    if(action==='sessions/settings')return {custom_keywords:{zh:[],en:[]},mock_response:'',clean_reasoning:true,ai_enabled:false};
    if(action==='sessions/status')return {available:true};
    assert.equal(action,'sessions/list');
    return {sessions:entries.filter(e=>payload.modified_since===undefined||e.mtime>=payload.modified_since).map(e=>({...e,...(payload.scan&&(!payload.scan_ids||payload.scan_ids.includes(e.id))?{detected:1,reasoning:2}:{})})),warnings:[]};
  };
  const manager=createSessionManager({root,settingsRoot,actionsRoot,api,node,pick:zh=>zh,notify:(...args)=>notices.push(args)});
  await manager.enter();
  assert.equal(calls.filter(c=>c.action==='sessions/list').length,1);
  assert.equal(calls.at(-1).payload.scan,false);
  assert.equal(calls.at(-1).payload.modified_since,cutoff);
  assert.equal(root.querySelectorAll('.session-row').length,2);
  assert.equal(root.querySelectorAll('.session-hit-badge').length,0);
  assert.equal(group(root,'today').open,false);assert.equal(group(root,'yesterday').open,false);
  assert.ok(!root.textContent.includes('会话归档'));assert.ok(!root.textContent.includes('仅显示主会话'));
  assert.equal(root.querySelectorAll('.session-toolbar').length,0);
  const header=actionsRoot;
  assert.equal(root.querySelectorAll('.session-list-action').length,0);
  assert.equal(root.querySelectorAll('select').some(el=>el.attrs['aria-label']==='会话时间范围'),false);
  assert.equal(header.querySelectorAll('select').length,0);
  assert.deepEqual(header.querySelectorAll('button').map(el=>el.attrs['aria-label']),['刷新列表','检测会话']);
  for(const control of header.querySelectorAll('button')) {
    assert.equal(control.attrs.title,control.attrs['aria-label']);
    assert.equal(control.textContent,'');assert.equal(control.querySelectorAll('svg').length,1);
    assert.equal(control.querySelector('svg').attrs['aria-hidden'],'true');
  }
  const stale=group(root,'today');stale.open=true;stale.fire('toggle');await waitIdle(root);
  assert.deepEqual(calls.at(-1).payload.scan_ids,[entries[0].id]);
  assert.equal(group(root,'today').open,true);assert.equal(group(root,'yesterday').open,false);
  assert.equal(root.querySelectorAll('.session-hit-badge').length,1);
  let callCount=calls.length;stale.open=false;stale.fire('toggle');await waitIdle(root);assert.equal(calls.length,callCount,'detached toggle must not change the live list');
  const yesterday=group(root,'yesterday');yesterday.open=true;yesterday.fire('toggle');await waitIdle(root);
  assert.deepEqual(calls.at(-1).payload.scan_ids,[entries[1].id]);
  assert.equal(root.querySelectorAll('.session-hit-badge').length,2,'prior group counts survive same-version scans');
  root.querySelector('[data-session-history]').fire('click');await waitIdle(root);
  assert.equal(calls.at(-1).payload.scan,false);assert.equal(calls.at(-1).payload.modified_since,undefined);
  assert.equal(root.querySelectorAll('.session-row').length,3);assert.equal(group(root,'earlier').open,false);assert.equal(root.querySelector('[data-session-history]'),null);
  const earlier=group(root,'earlier');earlier.open=true;earlier.fire('toggle');await waitIdle(root);
  assert.deepEqual(calls.at(-1).payload.scan_ids,[entries[2].id]);assert.equal(calls.at(-1).payload.modified_since,undefined);
  actionsRoot.querySelectorAll('button')[0].fire('click');
  assert.ok(actionsRoot.querySelectorAll('button').every(el=>el.disabled));
  assert.equal(actionsRoot.querySelector('[role]').attrs.role,'status');
  await waitIdle(root);
  assert.equal(calls.at(-1).payload.scan,false,'compact refresh still reloads metadata only');
  actionsRoot.querySelectorAll('button')[1].fire('click');await waitIdle(root);
  assert.equal(calls.at(-1).payload.scan,true,'compact detect still scans current range');
  assert.equal(calls.at(-1).payload.scan_ids,undefined);
  assert.equal(root.querySelectorAll('.session-hit-badge').length,3);
  assert.deepEqual(notices,[]);
});

test('all conversation turns are newest first, collapsed and lazy; search covers every turn and manual actions persist',async()=>{
  const root=new Element('main'),settingsRoot=new Element('section');root.connected=settingsRoot.connected=true;
  const session={id:'d'.repeat(64),title:'Conversation fixture',session_id:'fixture',format:'codex',path:'/fixture',mtime:Date.now()/1000,size:100,updated:''};
  const messages=Array.from({length:85},(_,i)=>[
    {role:'user',line:i*2+1,text:`request ${i+1}`},
    {role:'assistant',line:i*2+2,text:`reply ${i+1} ${'body '.repeat(60)}hidden-search-${i+1}`,detected:i===84}
  ]).flat();
  const before=JSON.stringify(messages),notices=[];
  const api=async(action)=>{
    if(action==='sessions/settings')return {custom_keywords:{zh:[],en:[]},mock_response:'',clean_reasoning:false,ai_enabled:false};
    if(action==='sessions/status')return {available:true};
    if(action==='sessions/list')return {sessions:[session],warnings:[]};
    if(action.startsWith('sessions/backups?'))return {backups:[]};
    assert.equal(action,'sessions/detail');return {session,messages,detected:1,reasoning:0,revision:'fixture'};
  };
  const manager=createSessionManager({root,settingsRoot,api,node,pick:zh=>zh,notify:(...args)=>notices.push(args)});
  const tab=key=>root.querySelectorAll('button').find(el=>el.dataset.sessionTab===key).fire('click');
  const turns=()=>root.querySelectorAll('.session-turn');
  const open=turn=>{turn.open=true;turn.fire('toggle');};
  await manager.enter();root.querySelector('.session-row').fire('click');await waitIdle(root);
  assert.equal(root.querySelectorAll('.session-change-card').length,1,'preview only has detected candidates');
  assert.equal(root.querySelectorAll('.session-message').length,0);
  tab('conversation');
  assert.equal(turns().length,85);assert.equal(turns()[0].dataset.conversationTurn,'169');
  assert.equal(turns().at(-1).dataset.conversationTurn,'1');
  assert.ok(turns().every(turn=>!turn.open));assert.equal(root.querySelectorAll('.session-message').length,0);
  assert.ok(!root.textContent.includes('显示更多对话'));
  open(turns()[0]);
  assert.equal(root.querySelectorAll('.session-message').length,2);
  assert.ok(root.querySelectorAll('.session-message')[0].textContent.includes('request 85'));
  const clear=root.querySelectorAll('[data-user-clear-line]').find(el=>el.dataset.userClearLine==='169');clear.fire('click');
  assert.equal(turns()[0].open,true);assert.ok(turns()[0].querySelector('summary').textContent.includes('已选 2'));
  assert.ok(root.querySelectorAll('button').some(el=>el.textContent==='撤销清空'));
  tab('changes');assert.equal(root.querySelectorAll('.session-change-card').length,2);
  tab('conversation');assert.equal(turns()[0].open,true);
  const search=root.querySelectorAll('input').find(el=>el.attrs['aria-label']==='搜索本会话对话');
  search.value='hidden-search-1';search.fire('input');
  assert.equal(turns().length,11,'full text beyond compact excerpt is searchable');
  assert.equal(root.querySelectorAll('.session-message').length,0,'non-matching expanded turn is not mounted');
  search.value='hidden-search-85';search.fire('input');assert.equal(turns().length,1);assert.equal(turns()[0].open,true);
  search.value='';search.fire('input');
  const check=root.querySelector('.session-conversation-controls').querySelector('input');check.checked=true;check.fire('change');
  assert.equal(turns().length,1);assert.equal(turns()[0].querySelectorAll('.session-message').length,2,'hit filter keeps user context');
  check.checked=false;check.fire('change');
  open(turns().at(-1));
  turns().at(-1).querySelectorAll('button').find(el=>el.textContent==='加入清理').fire('click');
  assert.equal(root.querySelectorAll('.session-change-card').length,3,'manual non-hit and user clear remain alongside detected item');
  tab('conversation');assert.equal(turns().at(-1).open,true);
  const stale=turns().at(-1);tab('diff');stale.open=false;stale.fire('toggle');tab('conversation');
  assert.equal(turns().at(-1).open,true,'detached toggle cannot change expansion');
  const last=turns().at(-1);last.open=false;last.fire('toggle');assert.equal(last.querySelectorAll('.session-message').length,0,'collapsing releases full text DOM');
  assert.equal(JSON.stringify(messages),before,'folding and draft actions do not mutate original session');assert.deepEqual(notices,[]);
});

test('no-hit preview does not fall back to a full conversation dump',async()=>{
  const root=new Element('main'),settingsRoot=new Element('section');root.connected=settingsRoot.connected=true;
  const session={id:'e'.repeat(64),title:'Clean fixture',session_id:'clean',format:'codex',path:'/fixture',mtime:Date.now()/1000,updated:''};
  const api=async(action)=>{
    if(action==='sessions/settings')return {custom_keywords:{zh:[],en:[]},mock_response:'',clean_reasoning:false,ai_enabled:false};
    if(action==='sessions/status')return {available:true};if(action==='sessions/list')return {sessions:[session],warnings:[]};
    if(action.startsWith('sessions/backups?'))return {backups:[]};
    return {session,messages:[{role:'user',line:1,text:'private request'},{role:'assistant',line:2,text:'normal reply'}],detected:0,reasoning:0,revision:'fixture'};
  };
  const manager=createSessionManager({root,settingsRoot,api,node,pick:zh=>zh,notify:()=>{}});
  await manager.enter();root.querySelector('.session-row').fire('click');await waitIdle(root);
  assert.equal(root.querySelectorAll('.session-conversation').length,0);assert.equal(root.querySelectorAll('.session-message').length,0);
  assert.ok(!root.textContent.includes('private request'));assert.ok(!root.textContent.includes('normal reply'));
  root.querySelectorAll('button').find(el=>el.textContent==='手动定向清理').fire('click');
  assert.equal(root.querySelectorAll('.session-turn').length,1);assert.equal(root.querySelectorAll('.session-message').length,0);
});
