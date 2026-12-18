const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const ts=require('typescript');
const code=ts.transpileModule(fs.readFileSync(path.join(__dirname,'../src/lib/api.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;

function setup(status, detail='Permintaan tidak valid. Muat ulang halaman.') {
  const calls=[];
  const dispatched=[];
  const scope={
    exports:{},
    process:{env:{}},
    Headers,
    Event: class { constructor(type){ this.type = type; } },
    window: { dispatchEvent: (e) => dispatched.push(e.type) },
    fetch:async(url,options)=>{
      calls.push({url,headers:new Headers(options.headers)});
      return new Response(JSON.stringify({detail}),{status});
    }
  };
  vm.runInNewContext(code,scope);
  scope.exports.setCsrfToken('active-csrf-token');
  return {api:scope.exports,calls,dispatched};
}

test('mandatory auth never auto-retries 403 CSRF rejections (no local-dev bypass recovery)',async()=>{
  const {api,calls}=setup(403);
  const response=await api.apiFetch('/api/history',{method:'PATCH',headers:{'X-JST-Account-ID':'local-developer'},body:'{}'});
  assert.equal(response.status,403);
  assert.equal(calls.length,1);
  assert.equal(calls[0].headers.get('X-CSRF-Token'),'active-csrf-token');
});

test('401 on protected endpoint dispatches jst-session-expired while pre-login /api/auth/login does not',async()=>{
  const {api,dispatched}=setup(401,'Sesi berakhir.');
  const res1=await api.apiFetch('/api/history',{method:'GET'});
  assert.equal(res1.status,401);
  assert.deepEqual(dispatched.filter((e)=>e==='jst-session-expired'),['jst-session-expired']);

  const {api:api2,dispatched:dispatched2}=setup(401,'Kata sandi salah.');
  const res2=await api2.apiFetch('/api/auth/login',{method:'POST',body:'{}'});
  assert.equal(res2.status,401);
  assert.deepEqual(dispatched2.filter((e)=>e==='jst-session-expired'),[]);
});

test('authorization failures never trigger retry or refresh',async()=>{
  const {api,calls}=setup(403,'Akses terbatas untuk Administrator.');
  const response=await api.apiFetch('/api/rag/ingest-pdf',{method:'POST',body:'{}'});
  assert.equal(response.status,403);
  assert.equal(calls.length,1);
});
