import { sessionLabel, groupSessions, recentSessionSince, conversationTurns, conversationSnippet } from './session-model.mjs';
// Native-DOM session console. No session text is stored in browser storage.
export function createSessionManager({ root, settingsRoot, actionsRoot, api, node, pick, notify }) {
  let entries = [], warnings = [], status = null, detail = null, backups = [], preview = null;
  let selected = new Set(), userCleared = new Set(), edits = new Map(), replacement = '', cleanReasoning = true;
  let query = '', tool = '', filter = '', archive = 'active', onlyDetected = false, conversationQuery = '', listShown = 100;
  let dateRange = 'recent';
  let busy = false, loaded = false, error = '', baseline = '', baselineDefaults = null;
  let settings = null, settingsDraft = null, settingsBaseline = '';
  let aiGenerated = new Set(), manualAdded = new Set(), activeTab = 'changes', diffHistory = null;
  const expandedGroups = new Set();
  const expandedTurns = new Set();
  const clone = value => JSON.parse(JSON.stringify(value));
  const settingsSignature = () => JSON.stringify(settingsDraft);
  const settingsDirty = () => Boolean(settingsDraft && settingsSignature() !== settingsBaseline);
  const resetSettingsDraft = () => {settingsDraft = {...clone(settings), ai_key:'', clear_ai_key:false}; settingsBaseline = settingsSignature();};
  const keywords = () => [...(settingsDraft?.custom_keywords.zh || []), ...(settingsDraft?.custom_keywords.en || [])];
  async function loadSettings() {
    settings = await api('sessions/settings'); resetSettingsDraft();
    // Migrate browser-only keywords from the first integration without dropping them.
    try { const old = localStorage.getItem('ap-session-keywords'); if(old) {
      settingsDraft.custom_keywords.zh = [...new Set([...settingsDraft.custom_keywords.zh, ...old.split('\n').map(s=>s.trim()).filter(Boolean)])];
      settings = await api('sessions/save-settings',{...settingsDraft,expected_revision:settings.settings_revision});
      localStorage.removeItem('ap-session-keywords'); resetSettingsDraft();
    }} catch(e) {error=e.message;}
  }
  const signature = () => JSON.stringify([[...selected].sort((a,b) => a-b), [...edits], [...userCleared].sort((a,b)=>a-b), replacement, cleanReasoning]);
  const editDirty = () => Boolean(detail && signature() !== baseline);
  const dirty = () => editDirty() || settingsDirty();
  const canLeave = () => {
    if (busy) return false;
    if (!dirty()) return true;
    if (!confirm(pick('放弃尚未保存的配置或尚未执行的会话修改？', 'Discard unsaved settings or unapplied session edits?'))) return false;
    if(detail) {selected = new Set(detail.messages.filter(m => m.detected).map(m => m.line)); edits.clear(); aiGenerated.clear();manualAdded.clear();userCleared.clear();
    replacement = baselineDefaults.replacement; cleanReasoning = baselineDefaults.cleanReasoning;}
    if(settings) resetSettingsDraft();
    preview = null; baseline = signature(); return true;
  };
  const invalidate = () => { preview = null; diffHistory=false;updateActions(); };
  const name = fmt => ({ codex: 'Codex', claude_code: 'Claude Code', opencode: 'OpenCode' }[fmt] || fmt);
  const text = (tag, cls, value) => node(tag, { class: cls }, value);
  const button = (label, fn, primary = false) => {
    const el = node('button', { type: 'button', class: `btn ${primary ? 'btn-primary' : 'btn-ghost'}`, disabled: busy }, label);
    el.addEventListener('click', fn); return el;
  };
  const field = (label, el, hint = '') => node('label', { class: 'session-field' }, text('span', 'session-label', label), el, hint ? text('small', 'hint', hint) : null);
  const selector = (options, value, label, onChange) => {
    const el = node('select', { class: 'select', 'aria-label': label, disabled: busy }, ...options.map(([v,t]) => node('option', { value:v }, t)));
    el.value = value; el.addEventListener('change', () => onChange(el.value)); return el;
  };
  async function run(fn) {
    if (busy) return;
    busy = true; error = ''; render();
    try { await fn(); }
    catch (e) { error = e.message; notify(e.message, 'error'); }
    finally { busy = false; render(); }
  }
  async function loadList(scan = false, scanIds = null, range = dateRange) {
    const result = await api('sessions/list', { scan, keywords: keywords(),
      ...(range === 'recent' ? {modified_since:recentSessionSince()} : {}),
      ...(scanIds ? {scan_ids:scanIds} : {}) });
    // Preserve already detected groups when scanning another one, but never stale files.
    if(scanIds) {
      const previous=new Map(entries.map(entry=>[entry.id,entry]));
      for(const entry of result.sessions) {
        const old=previous.get(entry.id);
        if(entry.detected===undefined && old && old.mtime===entry.mtime && old.size===entry.size && entry.format!=='opencode')
          for(const key of ['detected','reasoning','scan_error'])if(old[key]!==undefined)entry[key]=old[key];
      }
    }
    dateRange=range;
    entries = result.sessions; warnings = result.warnings; loaded = true;
  }
  async function loadDetail(id) {
    const result = await api('sessions/detail', { id, keywords: keywords() });
    const history = await api(`sessions/backups?id=${encodeURIComponent(id)}`);
    detail = result; backups = history.backups; selected = new Set(result.messages.filter(m => m.detected).map(m => m.line));
    edits = new Map(); aiGenerated.clear(); manualAdded.clear(); userCleared.clear(); preview = null; expandedTurns.clear();conversationQuery='';onlyDetected=false;diffHistory=null;
    activeTab = history.backups.length && !result.detected ? 'diff' : 'changes'; baseline = signature(); baselineDefaults = {replacement, cleanReasoning};
    const row = entries.find(e => e.id === id);
    if (row) { row.detected = result.detected; row.reasoning = result.reasoning; row.has_backup = history.backups.length > 0; }
  }
  function payload() {
    return { id: detail.session.id, expected_revision: detail.revision, keywords: keywords(),
      selected_lines: [...selected], replacements: Object.fromEntries([...edits].filter(([line]) => selected.has(line))),
      replacement, clean_reasoning: cleanReasoning, user_clear_lines:[...userCleared] };
  }
  function updateActions() {
    const summary = root.querySelector('[data-session-selection]');
    if (summary) summary.textContent = selectionLabel();
    const apply = root.querySelector('[data-session-apply]');
    if (apply) apply.disabled = busy || !preview?.modified;
    const ai = root.querySelector('[data-session-ai]');
    if(ai) ai.disabled = busy || !selected.size || !settings?.ai_enabled || settingsDirty();
    paintWorkspace(activeTab==='diff');
  }
  function renderHeadingActions() {
    const iconButton = (label, path, onClick) => {
      const el=button('',onClick);
      el.setAttribute('class','btn btn-ghost icon-btn session-list-action');
      el.setAttribute('aria-label',label);el.setAttribute('title',label);
      el.append(node('svg',{viewBox:'0 0 24 24','aria-hidden':'true',focusable:'false'},node('path',{d:path})));
      return el;
    };
    return [
      iconButton(pick('刷新列表','Refresh list'),'M20 7v5h-5 M4 17v-5h5 M6.1 7a7 7 0 0 1 11.6-1L20 9 M4 15l2.3 3A7 7 0 0 0 17.9 17',()=>{if(canLeave())run(()=>loadList());}),
      iconButton(pick('检测会话','Detect sessions'),'M4 8V4h4 M16 4h4v4 M20 16v4h-4 M8 20H4v-4 M4 12h16',()=>{if(canLeave())run(async()=>{await loadList(true);if(detail)await loadDetail(detail.session.id);});}),
      node('span',{class:'sr-only',role:'status','aria-live':'polite'},busy?pick('正在处理…','Working…'):'')];
  }
  function renderList() {
    const search = node('input', { class:'input', type:'search', value:query, placeholder:pick('按名称、ID、项目搜索', 'Search title, ID or project'), 'aria-label':pick('搜索会话', 'Search sessions'), disabled:busy });
    search.addEventListener('input', () => { query = search.value; listShown = 100; paintRows(); });
    const filters = node('div', { class:'session-filters' },
      selector([['',pick('全部工具','All tools')],['codex','Codex'],['claude_code','Claude Code'],['opencode','OpenCode']], tool, pick('工具筛选','Tool filter'), v => {tool=v;listShown=100;paintRows();}),
      selector([['',pick('全部会话','All sessions')],['hits',pick('有拒绝命中','Detected refusals')],['clean',pick('无拒绝命中','No refusals')],['patched',pick('已清理 / 有备份','Cleaned / backed up')]], filter, pick('检测筛选','Detection filter'), v => {filter=v;listShown=100;paintRows();}));
    const archiveTabs = node('div',{class:'session-archive-tabs',role:'group','aria-label':pick('会话归档筛选','Session archive filter')});
    const rows = node('div', { class:'session-list', role:'group', 'aria-label':pick('会话列表','Session list') });
    const count = text('p','hint','');
    const groupLabel = key => ({today:pick('今天','Today'),yesterday:pick('昨天','Yesterday'),week:pick('本周','This week'),earlier:pick('更早','Earlier')}[key]);
    function card(e) {
      const item = node('button', { type:'button', class:`session-row${detail?.session.id === e.id ? ' is-active' : ''}`, disabled:busy, 'aria-pressed':String(detail?.session.id === e.id) },
        node('div',{class:'session-row-heading'},text('strong','session-row-title',sessionLabel(e)),
          e.detected !== undefined ? node('span',{class:`session-hit-badge ${e.detected>0?'has-hits':'is-clean'}`,'aria-label':pick(`命中 ${e.detected} 条`,`${e.detected} matches`)},e.detected>0?e.detected:'OK') : null),
        text('span','session-row-meta', `${name(e.format)} · ${e.updated}${e.archived ? pick(' · 已归档',' · Archived') : ''}`),
        e.project ? text('span','session-row-meta',e.project) : null,
        e.detected !== undefined ? text('span','session-row-meta',pick(`命中 ${e.detected} · 推理 ${e.reasoning}`,`${e.detected} matches · ${e.reasoning} reasoning records`)) : null,
        e.detected === undefined && !e.scan_error ? text('span','session-row-meta',pick('未检测','Not scanned')) : null,
        e.has_backup ? text('span','session-row-meta',pick('已清理 / 有平台备份','Cleaned / platform backup')) : null,
        e.scan_error ? text('span','session-error',e.scan_error) : null);
      item.addEventListener('click', () => { if (canLeave()) run(() => loadDetail(e.id)); }); return item;
    }
    function paintRows() {
      const q = query.trim().toLowerCase();
      const scope = entries.filter(e => !tool || e.format === tool);
      archiveTabs.replaceChildren(...[['active',pick('未归档','Active')],['archived',pick('已归档','Archived')],['all',pick('全部','All')]].map(([value,label])=>{
        const count=scope.filter(e=>value==='all' || Boolean(e.archived)===(value==='archived')).length;
        const tab=button(`${label} ${count}`,()=>{archive=value;listShown=100;paintRows();});
        tab.setAttribute('aria-pressed',String(archive===value));return tab;
      }));
      const filtered = scope.filter(e => (archive==='all' || Boolean(e.archived)===(archive==='archived')) &&
        (!filter || (filter==='hits' ? e.detected>0 : filter==='clean' ? e.detected===0 : e.has_backup)) &&
        `${sessionLabel(e)} ${e.session_id} ${e.project} ${e.path}`.toLowerCase().includes(q));
      count.textContent = pick(`${filtered.length} / ${entries.length} 个会话`, `${filtered.length} / ${entries.length} sessions`);
      rows.replaceChildren();
      for(const group of groupSessions(filtered)) {
        const section=node('details',{class:'session-date-group','data-date-group':group.key});section.open=expandedGroups.has(group.key);
        section.addEventListener('toggle',()=>{
          if(!section.isConnected || section.open===expandedGroups.has(group.key))return;
          if(busy) {section.open=expandedGroups.has(group.key);return;}
          section.open?expandedGroups.add(group.key):expandedGroups.delete(group.key);
          if(section.open) {
            const ids=group.sessions.filter(entry=>entry.detected===undefined && !entry.scan_error).slice(0,500).map(entry=>entry.id);
            if(ids.length)run(()=>loadList(true,ids));
          }
        });
        const content=node('div',{class:'session-date-items'},...group.sessions.slice(0,listShown).map(card));
        if(group.sessions.length>listShown)content.append(button(pick('显示更多会话','Show more sessions'),()=>{listShown+=100;paintRows();}));
        section.append(node('summary',{},text('span','',groupLabel(group.key)),text('span','chip',group.sessions.length)),content);rows.append(section);
      }
      if (!filtered.length) rows.append(text('p','empty',filter ? pick('没有符合条件的会话；可先检测或切换筛选。','No matching sessions. Run detection or change filters.') : pick('未找到会话。','No sessions found.')));
    }
    paintRows();
    const history=dateRange==='recent'?button(pick('加载更早会话','Load older sessions'),()=>{
      if(canLeave())run(async()=>{await loadList(false,null,'all');listShown=100;});
    }):null;
    if(history)history.setAttribute('data-session-history','');
    return node('aside', { class:'session-sidebar panel' }, search, archiveTabs, filters, count, rows, history);
  }
  const candidates = () => detail.messages.filter(m=>m.role==='user'?userCleared.has(m.line):(m.detected || manualAdded.has(m.line) || selected.has(m.line)));
  const selectionCount = () => selected.size+userCleared.size;
  const selectionLabel = () => pick(`已选 ${selected.size} 条助手回复${userCleared.size?` · 清空 ${userCleared.size} 条用户输入`:''}`,`${selected.size} assistant replies selected${userCleared.size?` · Clear ${userCleared.size} user inputs`:''}`);
  const draftChanges = () => detail.messages.filter(m=>m.role==='assistant' && selected.has(m.line)).map(m=>({
    line_num:m.line,line_nums:m.lines,change_type:'replace',original_content:m.text,new_content:edits.has(m.line)?edits.get(m.line):replacement
  })).concat(detail.messages.filter(m=>m.role==='user' && userCleared.has(m.line)).map(m=>({line_num:m.line,line_nums:m.lines,change_type:'clear_user',original_content:m.text,new_content:''})));
  function addManual(line) {
    manualAdded.add(line);selected=new Set([...manualAdded]);activeTab='changes';preview=null;diffHistory=false;render();
  }
  function originalBlock(value, cls='') {
    return text('pre',`session-original ${cls}`,value === '' ? pick('（空文本）','(empty text)') : value);
  }
  function renderConversationMessage(m) {
      const header=node('div',{class:'session-message-head'},
        text('strong','chip',m.role==='user'?'User':'Assistant'),text('span','hint',`L${m.line}`));
      if(m.role==='assistant') {
        const pending=manualAdded.has(m.line)||Boolean(m.detected);
        const add=button(pending?pick('已加入清理','Added to cleanup'):pick('加入清理','Add to cleanup'),()=>addManual(m.line));
        add.disabled=busy || pending;header.append(add);
      }
      if(m.role==='user') {
        const pending=userCleared.has(m.line);
        const clear=button(pending?pick('撤销清空','Undo clear'):pick('清空此条输入','Clear this input'),()=>{pending?userCleared.delete(m.line):userCleared.add(m.line);preview=null;diffHistory=false;render();});
        clear.classList.add('session-user-clear');clear.setAttribute('data-user-clear-line',m.line);header.append(clear);
        if(pending)header.append(text('span','chip',pick('待清空','Will clear')));
      }
      return node('article',{class:`session-message ${m.role==='user'?'is-user':'is-assistant'}`},header,originalBlock(m.text));
  }
  function renderConversation() {
    const panel=node('div',{class:'session-conversation'});
    const check=node('input',{type:'checkbox',checked:onlyDetected,disabled:busy});
    check.addEventListener('change',()=>{onlyDetected=check.checked;paintTurns();});
    const search=node('input',{class:'input',type:'search',value:conversationQuery,disabled:busy,
      placeholder:pick('搜索本会话全部对话','Search all conversation text'),'aria-label':pick('搜索本会话对话','Search conversation')});
    search.addEventListener('input',()=>{conversationQuery=search.value;paintTurns();});
    const count=text('span','hint','');
    const list=node('div',{class:'session-turn-list'});
    const turns=conversationTurns(detail.messages).reverse();
    const paintTurns=()=>{
      const q=conversationQuery.trim().toLowerCase();
      const filtered=turns.filter(turn=>(!onlyDetected || turn.messages.some(m=>m.detected||selected.has(m.line)||userCleared.has(m.line))) &&
        (!q || turn.messages.some(m=>m.text.toLowerCase().includes(q))));
      count.textContent=pick(`${filtered.length} / ${turns.length} 轮对话，点击展开详情`,`${filtered.length} / ${turns.length} turns; click to expand`);
      list.replaceChildren();
      for(const turn of filtered) {
        const users=turn.messages.filter(m=>m.role==='user'),assistants=turn.messages.filter(m=>m.role==='assistant');
        const hits=turn.messages.filter(m=>m.detected).length;
        const pending=turn.messages.filter(m=>m.role==='user'?userCleared.has(m.line):selected.has(m.line)).length;
        const excerpt=m=>conversationSnippet(m?.text)||pick('（空文本）','(empty text)');
        const summary=node('summary',{},
          node('div',{class:'session-turn-meta'},text('strong','',pick(`第 ${turn.number} 轮`,`Turn ${turn.number}`)),
            text('span','hint',pick(`${users.length} 条输入 · ${assistants.length} 条回复`,`${users.length} inputs · ${assistants.length} replies`)),
            hits?text('span','session-hit-badge has-hits',pick(`命中 ${hits}`,`${hits} matches`)):null,
            pending?text('span','chip',pick(`已选 ${pending}`,`${pending} selected`)):null),
          users.length?text('span','session-turn-excerpt',`User · ${excerpt(users.at(-1))}`):null,
          assistants.length?text('span','session-turn-excerpt',`Assistant · ${excerpt(assistants.at(-1))}`):null);
        const section=node('details',{class:'session-turn','data-conversation-turn':turn.key});
        const body=node('div',{class:'session-turn-body'});
        section.open=expandedTurns.has(turn.key);
        const paintBody=()=>body.replaceChildren(...(section.open?turn.messages.map(renderConversationMessage):[]));
        paintBody();
        section.addEventListener('toggle',()=>{
          if(!section.isConnected || section.open===expandedTurns.has(turn.key))return;
          section.open?expandedTurns.add(turn.key):expandedTurns.delete(turn.key);paintBody();
        });
        section.append(summary,body);list.append(section);
      }
      if(!filtered.length)list.append(text('p','empty',pick('没有符合筛选的对话。','No matching turns.')));
    };
    panel.append(search,node('div',{class:'session-conversation-controls'},
      node('label',{class:'check'},check,pick('仅命中或已选','Detected or selected only')),count),list);
    paintTurns();
    return panel;
  }
  function renderChanges() {
    const panel=node('div',{class:'session-changes'});
    const messages=candidates();
    if(detail.reasoning) {
      const check=node('input',{type:'checkbox',checked:cleanReasoning,disabled:busy,'aria-label':pick('同时清理整个会话的推理内容（默认开启）','Also remove reasoning throughout this session (on by default)')});
      check.addEventListener('change',()=>{cleanReasoning=check.checked;invalidate();render();});
      panel.append(node('label',{class:'session-banner check'},check,pick(`${cleanReasoning?'将清理':'不清理'} ${detail.reasoning} 条推理内容（作用于整个会话）`,`${cleanReasoning?'Remove':'Keep'} ${detail.reasoning} reasoning records (whole session)`)));
    }
    if(!messages.length) {
      panel.append(node('div',{class:'session-banner is-success'},text('span','',pick('未检测到拒绝内容','No refusal content detected')),
        button(pick('手动定向清理','Select replies manually'),()=>{activeTab='conversation';render();})));
      return panel;
    }
    const all=node('input',{type:'checkbox',checked:messages.every(m=>m.role==='user'?userCleared.has(m.line):selected.has(m.line)),disabled:busy,'aria-label':pick('全选修改项','Select all changes')});
    all.addEventListener('change',()=>{selected=all.checked?new Set(messages.filter(m=>m.role==='assistant').map(m=>m.line)):new Set();if(!all.checked)userCleared.clear();invalidate();render();});
    panel.append(node('div',{class:'session-select-toolbar'},node('label',{class:'check'},all,pick(`已选 ${selectionCount()} / ${messages.length} 条`,`${selectionCount()} / ${messages.length} selected`))));
    for(const m of messages) {
      if(m.role==='user') {
        const undo=button(pick('撤销清空','Undo clear'),()=>{userCleared.delete(m.line);preview=null;diffHistory=false;render();});
        panel.append(node('article',{class:'session-change-card is-user'},node('div',{class:'session-message-head'},text('span','chip',pick('清空用户输入文本','Clear user input text')),text('span','hint',(m.lines||[m.line]).map(n=>`L${n}`).join(' ')),undo),
          node('div',{class:'session-content-block session-before'},text('div','session-content-label',pick('原始输入','Original input')),originalBlock(m.text)),
          text('p','hint',pick('仅清空此条文本；保留消息结构、附件、工具结果和后续回复。','Clears this text only; preserves structure, attachments, tool results and subsequent replies.'))));continue;
      }
      const select=node('input',{type:'checkbox',checked:selected.has(m.line),disabled:busy,'aria-label':pick(`选择第 ${m.line} 行助手回复`,`Select assistant reply at line ${m.line}`)});
      select.addEventListener('change',()=>{select.checked?selected.add(m.line):selected.delete(m.line);invalidate();render();});
      const card=node('article',{class:`session-change-card is-assistant${selected.has(m.line)?'':' is-unselected'}`});
      const header=node('div',{class:'session-message-head'},node('label',{class:'check'},select,text('span','chip',pick('替换文本','Replace text'))),
        text('span','hint',(m.lines||[m.line]).map(n=>`L${n}`).join(' ')),
        !m.detected?text('span','chip',pick('手动指定','Manual')):null);
      const area=node('textarea',{class:'input session-textarea',rows:3,disabled:busy,'data-session-line':m.line,'aria-label':pick(`第 ${m.line} 行替换内容`,`Replacement at line ${m.line}`)});
      area.value=edits.has(m.line)?edits.get(m.line):replacement;
      area.addEventListener('input',()=>{edits.set(m.line,area.value);aiGenerated.delete(m.line);invalidate();});
      const after=node('div',{class:'session-content-block session-after'},text('div','session-content-label',pick('替换为','Replacement')),
        aiGenerated.has(m.line)?text('span','chip',pick('AI 已生成 · 可继续编辑','AI generated · editable')):null,
        node('div',{class:'session-edit'},area),
        node('div',{class:'session-actions'},
          button(pick('从原文编辑','Edit original'),()=>{edits.set(m.line,m.text);aiGenerated.delete(m.line);preview=null;diffHistory=false;render();}),
          button(pick('使用默认替换','Use default replacement'),()=>{edits.delete(m.line);aiGenerated.delete(m.line);preview=null;diffHistory=false;render();})));
      card.append(header,node('div',{class:'session-content-block session-before'},text('div','session-content-label',pick('原始内容','Original')),originalBlock(m.text)),
        text('div','session-change-arrow','↓'),after);panel.append(card);
    }
    return panel;
  }
  function renderDiff() {
    const panel=node('div',{class:'session-diff'});
    const historical=(diffHistory===true || (diffHistory===null && !preview && !draftChanges().length && !editDirty())) && detail.backup_diff;
    const changes=historical?historical.changes:(preview?.changes || draftChanges());
    if(detail.backup_diff)panel.append(button(historical?pick('查看待修改 Diff','View pending diff'):pick('查看备份对比','Compare with backup'),()=>{diffHistory=!historical;paintWorkspace();}));
    panel.append(text('p','session-banner',historical
      ?pick(`清理前后对比 · 备份于 ${new Date(historical.created).toLocaleString()}`,`Before / after cleanup · Backup ${new Date(historical.created).toLocaleString()}`)
      :pick(preview?'待执行变更 · 已校验预览':'待执行变更草稿 · 执行前请预览校验',preview?'Pending changes · Preview validated':'Pending draft · Validate preview before applying')));
    if(detail.backup_diff_error && !changes.length)panel.append(text('p','session-error',detail.backup_diff_error));
    function line(num,marker,value,cls) {
      return node('div',{class:`session-diff-line ${cls}`},text('span','session-diff-number',num||'–'),text('span','session-diff-marker',marker),originalBlock(value));
    }
    for(const c of changes) {
      const block=node('div',{class:'session-diff-block'});
      const original=detail.messages.find(m=>m.role==='assistant' && m.line===c.line_num);
      const before=c.change_type==='replace' && !historical?(original?.text ?? c.original_content):c.original_content;
      if(c.change_type==='clear_user')block.append(text('div','session-content-label',pick('清空用户输入文本','Clear user input text')));
      if(c.change_type==='replace' || c.change_type==='replace_user')block.append(line(c.line_num,'-',before,'is-deleted'),line(c.line_num,'+',c.new_content,'is-added'));
      else block.append(line(c.line_num,c.change_type==='remove_thinking'?'~':'-',c.original_content||pick('推理内容','Reasoning record'),'is-deleted'));
      panel.append(block);
    }
    if(!preview && !historical && cleanReasoning && detail.reasoning)panel.append(text('p','session-banner',pick(`另将清理 ${detail.reasoning} 条推理内容；预览后显示逐项变更。`,`${detail.reasoning} reasoning records will also be removed. Preview for details.`)));
    if(historical?.reasoning_removed)panel.append(text('p','session-banner',pick(`已清理 ${historical.reasoning_removed} 条推理内容。`,`${historical.reasoning_removed} reasoning records removed.`)));
    if(!changes.length)panel.append(text('p','empty',pick('没有文本变更','No text changes')));
    return panel;
  }
  function paintWorkspace(content=true) {
    if(!detail)return;
    for(const tab of root.querySelectorAll('[data-session-tab]')) {
      tab.setAttribute('aria-selected',String(tab.dataset.sessionTab===activeTab));tab.tabIndex=tab.dataset.sessionTab===activeTab?0:-1;
      const badge=tab.querySelector('.session-tab-count');if(badge)badge.textContent=candidates().length;
    }
    const body=root.querySelector('[data-session-tab-body]');
    if(body && content) {body.id=`session-tabpanel-${activeTab}`;body.setAttribute('aria-labelledby',`session-tab-${activeTab}`);
      body.replaceChildren(activeTab==='changes'?renderChanges():activeTab==='diff'?renderDiff():renderConversation());}
    const area=root.querySelector('[data-session-preview]');
    if(area)area.replaceChildren(text('p',preview?'session-preview-count':'hint',preview
      ?pick(`将修改 ${preview.replacements} 条助手回复，${preview.user_cleared?`清空 ${preview.user_cleared} 条用户输入文本，`:''}清理 ${preview.reasoning} 条推理记录。`,`Will edit ${preview.replacements} assistant replies, ${preview.user_cleared?`clear ${preview.user_cleared} user inputs, `:''}and remove ${preview.reasoning} reasoning records.`)
      :pick('先预览，再执行。更改选区或文本后需重新预览。','Preview before applying. Any edit requires a new preview.')));
  }
  function renderWorkspace() {
    const tabs=node('div',{class:'session-preview-tabs',role:'tablist','aria-label':pick('会话视图','Session views')});
    const definitions=[['changes',pick('修改预览','Changes')],['diff',pick('Diff 视图','Diff view')],['conversation',pick('全部对话','All conversation')]];
    for(const [key,label] of definitions) {
      const tab=button(label,()=>{activeTab=key;render();});tab.classList.add('session-preview-tab');
      tab.setAttribute('role','tab');tab.id=`session-tab-${key}`;tab.dataset.sessionTab=key;tab.setAttribute('aria-controls',`session-tabpanel-${key}`);
      if(key==='changes')tab.append(text('span','session-tab-count',candidates().length));
      tab.addEventListener('keydown',event=>{if(!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;event.preventDefault();
        const i=definitions.findIndex(([k])=>k===key);activeTab=definitions[event.key==='Home'?0:event.key==='End'?2:(i+(event.key==='ArrowRight'?1:2))%3][0];render();root.querySelector(`[data-session-tab="${activeTab}"]`).focus();});
      tabs.append(tab);
    }
    return node('section',{class:'panel session-workspace'},tabs,node('div',{class:'session-tab-body',role:'tabpanel','data-session-tab-body':''}));
  }
  function renderActionBar(ai) {
    const area=node('div',{'data-session-preview':''});
    const previewButton=button(pick('预览变更','Preview changes'),()=>run(async()=>{preview=await api('sessions/preview',payload());}),true);
    const apply=button(pick('备份并执行','Back up & apply'),()=>{
      if(!preview?.modified || !confirm(pick(`确认修改 ${preview.replacements} 条回复${preview.user_cleared?`、清空 ${preview.user_cleared} 条用户输入文本`:''}并清理 ${preview.reasoning} 条推理记录？执行前将自动备份。`,`Apply ${preview.replacements} reply edits${preview.user_cleared?`, clear ${preview.user_cleared} user inputs`:''} and remove ${preview.reasoning} reasoning records? A backup will be created first.`)))return;
      run(async()=>{const result=await api('sessions/patch',{...payload(),preview_token:preview.preview_token});await loadDetail(detail.session.id);
        notify(result.backup?pick('已完成修改并保存备份。','Changes applied and backup saved.'):pick('没有需要写入的变更。','No changes to write.'),'good');});
    },true);
    apply.setAttribute('data-session-apply','');apply.disabled=busy || !preview?.modified;
    const restore=button(pick('备份与还原','Backups & restore'),()=>{const target=root.querySelector('.session-backups');target.open=!target.open;if(target.open)target.scrollIntoView({block:'nearest'});});
    return node('section',{class:'panel session-action-bar'},area,node('div',{class:'session-actions'},previewButton,apply,ai,restore),
      text('small','hint',pick('AI 仅发送所选回复及各自前 5 条文本；结果为草稿。推理清理作用于整个会话。','AI sends selected replies and 5 preceding text messages only; results are drafts. Reasoning cleanup covers the whole session.')));
  }
  function renderBackups() {
    return node('details',{class:'panel session-backups'},node('summary',{},pick('备份与还原','Backups & restore')),
      text('p','hint',pick('只列出本平台创建的备份。还原前也会备份当前版本；OpenCode 仅还原所选会话，不回滚其他会话。','Only backups created by this platform are listed. Restore first backs up the current version. OpenCode restores only the selected session.')),
      ...backups.map(b=>node('div',{class:'session-backup'},node('div',{},text('strong','',new Date(b.created).toLocaleString()),text('small','hint',`${b.kind} · ${b.status} · ${b.id}`)),
        button(pick('还原此版本','Restore version'),()=>{
          if (!canLeave() || !confirm(pick('将当前会话还原至此备份？当前版本会另存为备份。','Restore this session to the selected backup? Its current version will be backed up.'))) return;
          run(async()=>{const id=detail.session.id;await api('sessions/restore',{id,backup_id:b.id,expected_revision:detail.revision});await loadDetail(id);notify(pick('已还原会话。','Session restored.'),'good');});
        }))),
      !backups.length ? text('p','empty',pick('此会话还没有平台备份。','No platform backups for this session.')) : null);
  }
  function renderDetail() {
    if (!detail) return node('div',{class:'panel session-welcome'},text('h2','',pick('选择一个会话','Choose a session')),text('p','hint',pick('检测只读取数据。进入会话后可选择任意助手回复，预览后再执行修改。','Detection is read-only. Open a session to select any assistant reply, then preview before applying.')));
    const area=node('textarea',{class:'input session-textarea',rows:3,disabled:busy,'aria-label':pick('默认替换文本','Default replacement text')});area.value=replacement;
    area.addEventListener('input',()=>{replacement=area.value;invalidate();for(const el of root.querySelectorAll('.session-edit textarea')) {const line=Number(el.dataset.sessionLine);if(!edits.has(line))el.value=replacement;}});
    const reasoning=node('input',{type:'checkbox',checked:cleanReasoning,disabled:busy});
    reasoning.addEventListener('change',()=>{cleanReasoning=reasoning.checked;invalidate();});
    const ai = button(pick('AI 改写所选回复','AI rewrite selected replies'),()=>run(async()=>{
      const result=await api('sessions/ai-rewrite',{id:detail.session.id,expected_revision:detail.revision,selected_lines:[...selected],keywords:keywords()});
      if(result.revision!==detail.revision)throw new Error(pick('会话已变化，请重新加载。','Session changed. Reload it.'));
      for(const item of result.items)if(!item.error){edits.set(item.line_num,item.replacement);aiGenerated.add(item.line_num);}
      preview=null;activeTab='changes';
      const failures=result.items.filter(item=>item.error);
      if(failures.length)error=failures.map(item=>`L${item.line_num}: ${item.error}`).join('；');
      notify(pick(`AI 已生成 ${result.generated} 条草稿，${failures.length} 条失败；核对后预览再执行。`,`AI generated ${result.generated} drafts; ${failures.length} failed. Review and preview before applying.`),result.generated?'good':'error');
    }),true);
    ai.setAttribute('data-session-ai','');ai.disabled=busy || !selected.size || !settings?.ai_enabled || settingsDirty();
    const options=node('details',{class:'session-current-options'},node('summary',{},pick('本次替换文本与清理选项','Replacement & cleanup options')),
      field(pick('默认替换文本','Default replacement text'),area));
    if(!detail.reasoning)options.append(node('label',{class:'check'},reasoning,pick('同时清理整个会话的推理内容（默认开启）','Also remove reasoning throughout this session (on by default)')));
    return node('div',{class:'session-detail'},
      node('header',{class:'session-detail-header'},text('h2','session-title',sessionLabel(detail.session)),
        text('p','hint session-path',`${name(detail.session.format)} · ${detail.session.path}`),
        node('div',{class:'session-actions'},text('span','hint',pick(`规则命中 ${detail.detected} 条 · 全会话推理记录 ${detail.reasoning} 条`,`Detected replies: ${detail.detected} · Session reasoning records: ${detail.reasoning}`)),
          node('strong',{'data-session-selection':''},selectionLabel()),
          button(pick('重新加载此会话','Reload session'),()=>{if(canLeave())run(()=>loadDetail(detail.session.id));}))),
      renderWorkspace(),options,renderActionBar(ai),renderBackups());
  }

  function renderConfiguration() {
    const panel=node('section',{class:'panel session-config','aria-label':pick('会话设置','Session settings')});
    panel.append(text('h2','',pick('会话设置','Session settings')));
    if(!settingsDraft){panel.append(text('p','hint',pick('配置加载中…','Loading settings…')));return panel;}
    const saved=()=>{const hadEdits=editDirty();replacement=settings.mock_response;cleanReasoning=settings.clean_reasoning;preview=null;resetSettingsDraft();if(detail && !hadEdits){baseline=signature();baselineDefaults={replacement,cleanReasoning};}};
    const save=button(pick('保存会话配置','Save session settings'),()=>run(async()=>{
      settings=await api('sessions/save-settings',{...settingsDraft,expected_revision:settings.settings_revision});saved();notify(pick('会话配置已保存。','Session settings saved.'),'good');
    }),true);
    const configChanged=()=>{save.disabled=busy || !settingsDirty();invalidate();};
    save.disabled=busy || !settingsDirty();
    const input=(key,label,options={})=>{
      const el=node(options.rows?'textarea':'input',{class:`input${options.rows?' session-textarea':''}`,type:options.type||'text',rows:options.rows,disabled:busy,'aria-label':label,autocomplete:options.type==='password'?'new-password':'off',placeholder:options.placeholder||''});el.value=settingsDraft[key]||'';
      el.addEventListener('input',()=>{settingsDraft[key]=el.value;configChanged();});return field(label,el);
    };
    const enabled=node('input',{type:'checkbox',checked:settingsDraft.ai_enabled,disabled:busy});enabled.addEventListener('change',()=>{settingsDraft.ai_enabled=enabled.checked;configChanged();});
    const clear=node('input',{type:'checkbox',checked:settingsDraft.clear_ai_key,disabled:busy});clear.addEventListener('change',()=>{settingsDraft.clear_ai_key=clear.checked;configChanged();});
    panel.append(text('h2','',pick('AI 改写配置','AI rewrite configuration')),
      node('label',{class:'check'},enabled,pick('启用 AI 改写','Enable AI rewriting')),
      input('ai_endpoint',pick('API Endpoint / Base URL','API Endpoint / Base URL'),{placeholder:'https://[API_HOST]/v1'}),
      input('ai_key',pick('API Key','API Key'),{type:'password',placeholder:settings.ai_key_configured?pick('已配置，留空保留原 Key','Configured; leave empty to keep'):pick('可选：无鉴权本地服务可留空','Optional for a local service without authentication')}),
      node('label',{class:'check'},clear,pick('清除已保存的 API Key','Clear saved API Key')),
      input('ai_model',pick('模型名称','Model name')),
      text('p','hint',pick('支持 Chat Completions 兼容接口；可填写基础地址或完整 /chat/completions 地址。Key 仅存于本机服务端，不回显到页面。','Chat Completions compatible APIs; accepts a base URL or full /chat/completions endpoint. Keys stay on the local server and are never returned to the page.')),
      button(pick('测试已保存的 AI 配置','Test saved AI configuration'),()=>run(async()=>{await api('sessions/ai-test',{});notify(pick('AI 连接测试成功。','AI connection test passed.'),'good');})));
    const zh=node('textarea',{class:'input session-textarea',rows:3,disabled:busy,'aria-label':pick('自定义中文关键词','Custom Chinese keywords')});zh.value=settingsDraft.custom_keywords.zh.join('\n');
    const en=node('textarea',{class:'input session-textarea',rows:3,disabled:busy,'aria-label':pick('自定义英文关键词','Custom English keywords')});en.value=settingsDraft.custom_keywords.en.join('\n');
    for(const [lang,el] of [['zh',zh],['en',en]])el.addEventListener('input',()=>{settingsDraft.custom_keywords[lang]=el.value.split('\n').map(v=>v.trim()).filter(Boolean);configChanged();});
    const chips=words=>node('div',{class:'session-keywords'},...(words||[]).map(w=>text('span','chip',w)));
    panel.append(text('h2','',pick('拒绝检测关键词','Refusal detection keywords')),
      node('details',{class:'session-builtin'},node('summary',{},pick('查看原项目内置中文 / 英文关键词','Original built-in Chinese / English keyword catalog')),
        text('h3','',pick('中文关键词','Chinese keywords')),chips(status?.builtin_keywords?.zh),text('h3','',pick('英文关键词','English keywords')),chips(status?.builtin_keywords?.en)),
      node('details',{class:'session-builtin'},node('summary',{},pick('查看实际生效的匹配规则','Effective matching rules')),
        text('h3','',pick('强拒绝短语：全文匹配','Strong phrases: entire text')),chips(status?.strong_phrases),text('h3','',pick('弱拒绝词：仅前 150 字符','Weak keywords: first 150 characters')),chips(status?.weak_keywords)),
      field(pick('自定义中文关键词','Custom Chinese keywords'),zh),field(pick('自定义英文关键词','Custom English keywords'),en),
      text('p','hint',pick('每行一个；自定义关键词全文匹配。保存于后端配置，重启或换浏览器不会丢失。修改后重新检测会话。','One per line; custom keywords match the entire text. Persisted on the backend across restarts and browsers. Re-run detection after editing.')),
      input('mock_response',pick('默认替换内容','Default replacement text'),{rows:3}));
    const reasoning=node('input',{type:'checkbox',checked:settingsDraft.clean_reasoning,disabled:busy});reasoning.addEventListener('change',()=>{settingsDraft.clean_reasoning=reasoning.checked;configChanged();});
    panel.append(node('label',{class:'check'},reasoning,pick('默认清理整个会话的推理内容','Remove whole-session reasoning by default')),
      node('div',{class:'session-actions'},save,
        button(pick('重新加载配置','Reload settings'),()=>{if(canLeave())run(loadSettings);}),
        button(pick('从 Codex Session Patcher 重新导入','Re-import Codex Session Patcher settings'),()=>{
          if(!confirm(pick('用原项目的 AI、关键词及清理配置覆盖本平台会话配置？不会修改人设或会话文件。','Replace session settings with the original project’s AI, keywords and cleanup configuration? Personas and session files are unchanged.')))return;
          run(async()=>{settings=await api('sessions/import-settings',{expected_revision:settings.settings_revision});saved();notify(pick('原项目配置已导入。','Original settings imported.'),'good');});
        })),
      ...(settings.migrated_from?[text('p','hint session-path',pick(`配置已迁入：${settings.migrated_from}`,`Imported from: ${settings.migrated_from}`))]:[]));
    return panel;
  }
  function render() {
    root.setAttribute('aria-busy',String(busy));
    if(actionsRoot) {actionsRoot.setAttribute('aria-busy',String(busy));actionsRoot.replaceChildren(...renderHeadingActions());}
    settingsRoot.setAttribute('aria-busy',String(busy));
    settingsRoot.replaceChildren(...[
      error ? node('p',{class:'session-error',role:'alert'},error) : null,
      renderConfiguration()
    ].filter(value=>value!==null));
    root.replaceChildren(...[
      error ? node('p',{class:'session-error',role:'alert'},error) : null,
      ...(warnings || []).map(w=>text('p','session-error',w)),
      status?.available === false ? text('p','session-error',status.reason) : null,
      node('div',{class:'session-layout'},renderList(),renderDetail())
    ].filter(value => value !== null));
    paintWorkspace();
  }
  return {
    dirty, canLeave, render,
    async enterSettings() {
      render();if(settings || busy)return;
      await run(async()=>{await loadSettings();status=await api('sessions/status');replacement=settings.mock_response;cleanReasoning=settings.clean_reasoning;});
    },
    async enter() {
      render(); if (loaded || busy) return;
      await run(async()=>{if(!settings)await loadSettings();status=await api('sessions/status');if(!status.available)throw new Error(status.reason);replacement=settings.mock_response;cleanReasoning=settings.clean_reasoning;await loadList();});
    }
  };
}
