// Pure functions shared with tests. Use browser-local calendar dates (DST-safe).
export const sessionLabel = session => session.title?.trim() || session.session_id || session.id;
// Local midnight yesterday, not a rolling 48-hour window (also handles DST).
export const recentSessionSince = (now=new Date()) => new Date(now.getFullYear(),now.getMonth(),now.getDate()-1).getTime()/1000;
export const conversationSnippet = (value, limit=100) => {
  const compact=String(value||'').replace(/\s+/g,' ').trim();
  return compact.length>limit?compact.slice(0,limit)+'…':compact;
};
// Consecutive user records form one request; keep all assistant replies until
// the next user request. Use the first physical line as a stable UI key.
export function conversationTurns(messages) {
  const turns=[];
  for(const message of messages) {
    let turn=turns.at(-1);
    if(!turn || (message.role==='user' && turn.messages.at(-1).role==='assistant')) {
      turn={key:String(message.line),number:turns.length+1,messages:[]};turns.push(turn);
    }
    turn.messages.push(message);
  }
  return turns;
}
export function sessionDateGroup(mtime, now=new Date()) {
  const modified=new Date(mtime*1000);
  if(!Number.isFinite(modified.getTime()))return 'earlier';
  const day=date=>Date.UTC(date.getFullYear(),date.getMonth(),date.getDate());
  const age=Math.round((day(now)-day(modified))/86400000);
  if(age<=0)return 'today';
  if(age===1)return 'yesterday';
  return age<=7?'week':'earlier';
}
export function groupSessions(sessions, now=new Date()) {
  const result=new Map(['today','yesterday','week','earlier'].map(key=>[key,[]]));
  for(const session of [...sessions].sort((a,b)=>b.mtime-a.mtime))result.get(sessionDateGroup(session.mtime,now)).push(session);
  return [...result].filter(([,items])=>items.length).map(([key,items])=>({key,sessions:items}));
}
