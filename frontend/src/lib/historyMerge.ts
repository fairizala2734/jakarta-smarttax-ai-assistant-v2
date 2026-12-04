/** Conservative three-way merge for optimistic history revision conflicts. */
export type StoredRoom = {id:string;title?:string;updatedAt?:number;messages?:unknown[];[key:string]:unknown};
export type StoredHistory = {sessions:StoredRoom[];activeSessionId:string|null};
function canonical(v:unknown):string {
  if (v === undefined) return 'undefined';
  if (Array.isArray(v)) return '['+v.map(canonical).join(',')+']';
  if (v && typeof v==='object') return '{'+Object.entries(v).filter(([,x])=>x!==undefined)
    .sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>JSON.stringify(k)+':'+canonical(x)).join(',')+'}';
  return JSON.stringify(v);
}
export function sameHistoryValue(a:unknown,b:unknown):boolean {return canonical(a)===canonical(b);}

export function mergeHistory(base:StoredHistory,local:StoredHistory,remote:StoredHistory,
  newId:()=>string=()=>`session-${crypto.randomUUID()}`):StoredHistory {
  const b=new Map(base.sessions.map(r=>[r.id,r]));
  const l=new Map(local.sessions.map(r=>[r.id,r]));
  const r=new Map(remote.sessions.map(r=>[r.id,r]));
  const sessions:StoredRoom[]=[];let active=local.activeSessionId;
  const copy=(room:StoredRoom)=>{
    // Never overwrite a concurrent message branch or resurrect a deleted ID.
    // Keep the alternative as a visible separate room.
    let id=newId();while(b.has(id)||l.has(id)||r.has(id)||sessions.some(x=>x.id===id))id=newId();
    const {continuedFrom:_parent,...rest}=room;
    sessions.push({...rest,id,title:(room.title||'Percakapan').slice(0,175)+' (salinan konflik)'});
    if(active===room.id)active=id;
  };
  for(const id of new Set([...l.keys(),...r.keys()])) {
    const before=b.get(id),left=l.get(id),right=r.get(id);
    if(!left) {
      // Local deletion applies only if the server room did not change.
      if(right && (!before || !sameHistoryValue(before,right)))sessions.push(right);
      continue;
    }
    if(!right) {
      if(!before)sessions.push(left);
      else if(!sameHistoryValue(before,left))copy(left);
      continue;
    }
    if(sameHistoryValue(left,right)){sessions.push(right);continue;}
    const merged:StoredRoom={...right};let conflict=false;
    for(const key of new Set([...Object.keys(left),...Object.keys(before||{})])) {
      if(key==='id')continue;
      if(key==='updatedAt'){merged.updatedAt=Math.max(left.updatedAt||0,right.updatedAt||0);continue;}
      // Missing messages mean an unopened room, never a request to clear it.
      if(key==='messages' && left.messages===undefined)continue;
      const bv=before?.[key],lv=left[key],rv=right[key];
      if(sameHistoryValue(lv,bv) || sameHistoryValue(lv,rv))continue;
      if(sameHistoryValue(rv,bv)) {
        if(lv===undefined)delete merged[key];else merged[key]=lv;
      } else conflict=true;
    }
    sessions.push(conflict?right:merged);
    if(conflict)copy(left);
  }
  if(!sessions.some(x=>x.id===active))active=sessions.some(x=>x.id===remote.activeSessionId)?remote.activeSessionId:sessions[0]?.id||null;
  return {sessions,activeSessionId:active};
}
