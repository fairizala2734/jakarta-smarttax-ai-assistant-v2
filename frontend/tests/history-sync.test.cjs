const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
const plain=v=>JSON.parse(JSON.stringify(v));
function load(name,requireModule,extra={}) {
 const code=ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/lib',name+'.ts'),'utf8'),
  {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const ctx={exports:{},require:requireModule,crypto:require('node:crypto').webcrypto,...extra};
 vm.runInNewContext(code,ctx);return ctx.exports;
}
const merge=load('historyMerge'),recovery=load('historyRecovery'),transport=load('chatHistoryState');
const room=(id,content='hello')=>({id,title:id,theme:'PBB-P2',updatedAt:1,messages:[{id:'m',role:'user',content}]});
const history=sessions=>({sessions,activeSessionId:sessions[0]?.id||null});
const clone=plain;
test('disjoint room writes merge without deleting another tab rooms',()=>{
 const old=room('old'),local=room('local'),remote=room('remote');
 const result=merge.mergeHistory(history([old]),history([local,old]),history([remote,old]));
 assert.deepEqual(new Set(result.sessions.map(r=>r.id)),new Set(['old','local','remote']));
});
test('concurrent messages branch is preserved as separate room, never overwritten',()=>{
 const base=room('shared','base'),local=room('shared','local edit'),remote=room('shared','remote edit');
 const result=merge.mergeHistory(history([base]),history([local]),history([remote]),()=> 'copy');
 assert.equal(result.sessions.find(r=>r.id==='shared').messages[0].content,'remote edit');
 assert.equal(result.sessions.find(r=>r.id==='copy').messages[0].content,'local edit');
 assert.equal(result.activeSessionId,'copy');
});
test('unopened messages are retained and deletions never erase concurrent changes',()=>{
 const base=room('shared'),meta={...base};delete meta.messages;
 assert.deepEqual(plain(merge.mergeHistory(history([meta]),history([meta]),history([base])).sessions[0].messages),base.messages);
 assert.equal(merge.mergeHistory(history([base]),history([]),history([base])).sessions.length,0);
 assert.equal(merge.mergeHistory(history([base]),history([]),history([room('shared','new')])).sessions.length,1);
});
test('numeric timing transport removes done_reason string, NaN and infinity',()=>{
 const r=room('a');r.messages.push({id:'a',role:'assistant',content:'hi',timings:{done_reason:'stop',generation_ms:123,cache_hit:false,empty:null,bad:NaN,inf:Infinity}});
 const value=transport.historyTransport([r],'a');
 assert.deepEqual(plain(value.sessions[0].messages[1].timings),{generation_ms:123,cache_hit:false,empty:null});
});

function harness(server,storageData=new Map()) {
 let slots=[],cursor=0,effects=[],scheduled=false,current,apiCalls=[],waitPatch=null,owner='test-account';
 const events=new Map(),timers=new Map();let tid=0;
 const storage={getItem:k=>storageData.get(k)||null,setItem:(k,v)=>storageData.set(k,v),removeItem:k=>storageData.delete(k)};
 const depsEqual=(a,b)=>a&&b&&a.length===b.length&&a.every((v,i)=>Object.is(v,b[i]));
 const schedule=()=>{if(!scheduled){scheduled=true;queueMicrotask(()=>{scheduled=false;render();});}};
 const react={
  useState(init){const i=cursor++;slots[i]??={value:typeof init==='function'?init():init};return [slots[i].value,v=>{slots[i].value=typeof v==='function'?v(slots[i].value):v;schedule();}];},
  useRef(v){const i=cursor++;return slots[i]??(slots[i]={current:v});},
  useCallback(fn,deps){const i=cursor++;if(!depsEqual(slots[i]?.deps,deps))slots[i]={fn,deps};return slots[i].fn;},
  useEffect(fn,deps){const i=cursor++;if(!depsEqual(slots[i]?.deps,deps)){const old=slots[i];slots[i]={deps,cleanup:old?.cleanup};effects.push(()=>{old?.cleanup?.();slots[i].cleanup=fn();});}},
 };
 let responseQueue=[];
 const api=async(url,options={})=>{
  apiCalls.push({url,method:options.method||'GET',body:options.body?JSON.parse(options.body):null});
  if(options.method==='PATCH'){
   if(waitPatch){const wait=waitPatch;waitPatch=null;await wait;}
   const status=responseQueue.shift();
   if(status)return {ok:false,status,json:async()=>({})};
   const body=JSON.parse(options.body);
   if(body.revision!==server.revision)return {ok:false,status:409};
   server.sessions=clone(body.sessions);server.activeSessionId=body.activeSessionId;server.revision++;
   return {ok:true,status:200,json:async()=>({revision:server.revision})};
  }
  return {ok:true,status:200,json:async()=>clone(server)};
 };
 const hook=load('useServerHistory',name=>name==='react'?react:name==='@/lib/historyRecovery'?recovery:name==='@/lib/historyMerge'?merge:name==='@/lib/chatHistoryState'?transport:name==='@/components/AuthProvider'?{useAuth:()=>({user:{id:owner}})}:{apiFetch:api,setHistoryFlusher:()=>{}},
  {localStorage:storage,AbortController,window:{addEventListener:(k,f)=>events.set(k,f),removeEventListener:k=>events.delete(k)},
   setTimeout:(f,ms)=>{timers.set(++tid,{f,ms});return tid;},clearTimeout:i=>timers.delete(i),setInterval:()=>++tid,clearInterval:()=>{}}).useServerHistory;
 function render(){cursor=0;effects=[];current=hook([{id:'draft',title:'draft',theme:'PBB-P2',updatedAt:0,messages:[]}]);const run=effects;effects=[];run.forEach(fn=>fn());}
 render();
 return {get current(){return current;},storage,apiCalls,server,events,switchAccount:(id)=>{owner=id;server.sessions=[];server.activeSessionId=null;schedule();},failNext:status=>responseQueue.push(status),holdNext:()=>{let release;waitPatch=new Promise(r=>release=r);return release;},settle:async()=>{for(let i=0;i<15;i++)await new Promise(setImmediate);},dispose:()=>slots.forEach(x=>x?.cleanup?.())};
}
test('legacy stale backup no longer disables new room saving',async()=>{
 const data=new Map();const oldPayload=JSON.stringify(history([room('legacy-unsaved')]));recovery.savePending({setItem:(k,v)=>data.set(k,v)},'test-account',0,oldPayload);
 const h=harness({revision:4,...history([room('server')])},data);await h.settle();
 assert.ok(h.storage.getItem('jst-history-conflict-v1-test-account'));
 assert.equal(h.current.sessions.some(r=>r.id==='legacy-unsaved'),false);
 h.current.setSessions(prev=>[room('new'),...prev]);await h.settle();await h.current.flush();await h.settle();
 assert.ok(h.server.sessions.some(r=>r.id==='new'));assert.ok(h.server.sessions.some(r=>r.id==='server'));h.dispose();
});
test('422 stops automatic retries but backup continues; manual Save can retry',async()=>{
 const h=harness({revision:0,...history([])});await h.settle();h.current.setSessions([room('a')]);await h.settle();
 h.failNext(422);await assert.rejects(h.current.flush());await h.settle();
 h.current.setSessions([room('a','newer after rejection')]);await h.settle();
 assert.match(recovery.readPending(h.storage,'test-account').payload,/newer after rejection/);
 await h.current.flush();await h.settle();assert.equal(h.server.sessions[0].messages[0].content,'newer after rejection');h.dispose();
});
test('409 rebases against server and commits both new rooms',async()=>{
 const h=harness({revision:0,...history([room('old')])});await h.settle();
 h.current.setSessions(prev=>[room('local'),...prev]);await h.settle();
 h.server.sessions.unshift(room('other-tab'));h.server.revision++;
 await h.current.flush();await h.settle();
 assert.deepEqual(new Set(h.server.sessions.map(r=>r.id)),new Set(['old','local','other-tab']));
 assert.equal(h.apiCalls.filter(c=>c.method==='PATCH').length,2);h.dispose();
});
test('older acknowledgement never loses an edit made while PATCH is in flight',async()=>{
 const h=harness({revision:0,...history([])});await h.settle();h.current.setSessions([room('a','first')]);await h.settle();
 const release=h.holdNext();const sending=h.current.flush();await h.settle();
 h.current.setSessions([room('a','second')]);await h.settle();release();await sending;await h.settle();
 assert.match(recovery.readPending(h.storage,'test-account').payload,/second/);
 await h.current.flush();assert.equal(h.server.sessions[0].messages[0].content,'second');h.dispose();
});
test('unfinished assistant stays visible during 409 but never enters persisted messages',async()=>{
 const h=harness({revision:0,...history([])});await h.settle();const local=room('a');local.messages.push({id:'stream',role:'assistant',content:'partial',isStreaming:true});
 h.current.setSessions([local]);await h.settle();h.server.sessions=[room('remote')];h.server.revision++;
 await h.current.flush();await h.settle();
 assert.ok(h.current.sessions.find(r=>r.id==='a').messages.some(m=>m.isStreaming));
 assert.equal(h.server.sessions.find(r=>r.id==='a').messages.length,1);h.dispose();
});

test('account switch never backs up the old account snapshot under the new account',async()=>{
 const h=harness({revision:0,...history([room('private-a','account-a-only')])});await h.settle();
 h.switchAccount('other-account');await h.settle();
 const pending=recovery.readPending(h.storage,'other-account');
 assert.ok(!pending || !pending.payload.includes('account-a-only'));
 assert.equal(h.current.sessions.some(r=>r.id==='private-a'),false);h.dispose();
});
test('409 retry is bounded and retains a pending snapshot for the next attempt',async()=>{
 const h=harness({revision:0,...history([])});await h.settle();h.current.setSessions([room('a')]);await h.settle();
 h.failNext(409);h.failNext(409);h.failNext(409);
 await assert.rejects(h.current.flush());await h.settle();
 assert.equal(h.apiCalls.filter(c=>c.method==='PATCH').length,3);
 assert.ok(recovery.readPending(h.storage,'test-account'));
 await h.current.flush();assert.ok(h.server.sessions.some(r=>r.id==='a'));h.dispose();
});

test('new pending backup survives reload even when server revision advanced',async()=>{
 const data=new Map();const base=history([room('old')]),local=history([room('pending-new'),room('old')]);
 recovery.savePending({setItem:(k,v)=>data.set(k,v)},'test-account',1,JSON.stringify(local),JSON.stringify(base));
 const h=harness({revision:2,...history([room('remote-new'),room('old')])},data);await h.settle();
 assert.ok(h.current.sessions.some(r=>r.id==='pending-new'));
 assert.ok(h.current.sessions.some(r=>r.id==='remote-new'));
 await h.current.flush();assert.ok(h.server.sessions.some(r=>r.id==='pending-new'));h.dispose();
});
test('malformed merge base is isolated as legacy rather than blocking loading',()=>{
 const data=new Map(),storage={getItem:k=>data.get(k)||null,setItem:(k,v)=>data.set(k,v)};
 recovery.savePending(storage,'a',1,JSON.stringify(history([room('a')])),'broken');
 assert.equal(recovery.readPending(storage,'a').basePayload,undefined);
});
