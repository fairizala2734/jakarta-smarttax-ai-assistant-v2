const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');const vm=require('node:vm');const ts=require('typescript');
const code=ts.transpileModule(fs.readFileSync(require('node:path').join(__dirname,'../src/lib/historyRecovery.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const scope={exports:{}};vm.runInNewContext(code,scope);
const {readPending,savePending,clearPending,recoveryKey}=scope.exports;
const storage=()=>{const data=new Map();return {getItem:k=>data.get(k)||null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};};
test('pending history survives reload and remains isolated by account',()=>{
 const s=storage(),payload=JSON.stringify({sessions:[{id:'room',messages:[{content:'Halo'}]}]});
 assert.equal(savePending(s,'a',3,payload),true);assert.equal(readPending(s,'a').payload,payload);assert.equal(readPending(s,'a').revision,3);assert.equal(readPending(s,'b'),null);
});
test('acknowledging an older write never deletes a newer pending snapshot',()=>{
 const s=storage();savePending(s,'a',2,'{"sessions":[{"id":"new"}]}');
 clearPending(s,'a','{"sessions":[]}');assert.ok(readPending(s,'a'));
 clearPending(s,'a','{"sessions":[{"id":"new"}]}');assert.equal(readPending(s,'a'),null);
});
test('corrupt, expired or unavailable storage fails safely',()=>{
 const s=storage();s.setItem(recoveryKey('a'),'broken');assert.equal(readPending(s,'a'),null);
 s.setItem(recoveryKey('a'),JSON.stringify({revision:1,payload:'{"sessions":[]}',savedAt:0}));assert.equal(readPending(s,'a'),null);
 assert.equal(savePending({setItem(){throw Error('quota');}},'a',1,'{}'),false);
});
