import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { withObserverLedger } from './ledger.ts';
const companyId='11111111-1111-4111-8111-111111111111',sourceId='22222222-2222-4222-8222-222222222222',collectorEpoch='33333333-3333-4333-8333-333333333333';
const binding={origin:'http://127.0.0.1:18881',companyId,sourceId,sourceKey:'fixture',collectorEpoch,profileDigest:'a'.repeat(64)};
const status=(lastSequence=null)=>({origin:'external_observation',companyId,sourceId,collectorEpoch,lastSequence,capacity:{state:'available'}});
const body=()=>` { "schemaVersion":1,"companyId":"${companyId}","sourceId":"${sourceId}","collectorEpoch":"${collectorEpoch}","sequence":0,"collectedAt":1800000000000,"coverage":{"complete":false,"enrolledCount":1,"observedCount":0},"observations":[] }\n`;
const ack=(replayed=false)=>({status:replayed?200:201,body:{accepted:true,replayed,source:status(0)}});
const digest=x=>createHash('sha256').update(x).digest('hex');
async function fixture(t){const dir=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'observer-ledger-')));await fs.chmod(dir,0o700);t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir;}
// Real filesystem operations, with only a named fsync/rename operation faulted.
function faulty(kind,{persistent=false}={}){let hit=false;return {...fs,
 async rename(a,b){if(kind==='rename'&&(!hit||persistent)){hit=true;throw Error('SECRET');}return fs.rename(a,b);},
 async open(path,flags,mode){const h=await fs.open(path,flags,mode);const directory=(await h.stat()).isDirectory();
 return new Proxy(h,{get(target,key){if(key==='sync')return async()=>{if((kind==='directory'&&directory||kind==='file'&&!directory&&!String(path).endsWith('collector.lock'))&&(!hit||persistent)){hit=true;throw Error('SECRET');}return h.sync();};const v=Reflect.get(target,key);return typeof v==='function'?v.bind(target):v;}});}
};}
test('first pending persist sends exact bytes once and durably commits matching ACK',async t=>{
 const dir=await fixture(t);let calls=0;await withObserverLedger(dir,binding,async ledger=>{
  assert.equal(ledger.snapshot().committedSequence,null);await ledger.prepare(status(),body(),[]);
  const out=await ledger.send(status(),async bytes=>{calls++;assert.equal(bytes,body());return ack();});
  assert.deepEqual(out,{kind:'ACKNOWLEDGED_DURABLE',sequence:0,digest:digest(body()),replayed:false});
  await assert.rejects(ledger.send(status(0),async()=>{calls++;return ack();}),{message:'SEND_ALREADY_ATTEMPTED'});
 });
 const state=JSON.parse(await fs.readFile(join(dir,'state.json'),'utf8'));assert.equal(state.pending,null);assert.equal(state.committedSequence,0);assert.equal(state.ack.digest,digest(body()));assert.equal(calls,1);
 assert.equal((await fs.stat(join(dir,'state.json'))).mode&0o777,0o600);
});
test('unknown response retains exact pending across invocation and permits identical replay only',async t=>{
 const dir=await fixture(t);let calls=0;await withObserverLedger(dir,binding,async l=>{
  await l.prepare(status(),body(),[]);assert.equal((await l.send(status(),async()=>{calls++;throw Error('SECRET');})).kind,'OUTCOME_UNKNOWN');
 });const before=await fs.readFile(join(dir,'state.json'),'utf8');
 await withObserverLedger(dir,binding,async l=>{
  assert.equal(l.snapshot().pending.body,body());await assert.rejects(l.prepare(status(),body(),[]),{message:'PENDING_EXISTS'});
  const r=await l.send(status(0),async bytes=>{calls++;assert.equal(bytes,body());return ack(true);});assert.equal(r.replayed,true);
 });assert.equal(calls,2);assert.ok(before.includes(digest(body())));
});
for(const kind of ['file','rename','directory'])test(`prepare ${kind} fault prevents send and leaves no claimed commit`,async t=>{
 const dir=await fixture(t);let calls=0;
 await assert.rejects(withObserverLedger(dir,binding,async l=>{await l.prepare(status(),body(),[]);await l.send(status(),async()=>{calls++;return ack();});},{io:faulty(kind)}),e=>['STATE_DURABILITY_FAILED','LOCK_DURABILITY_FAILED'].includes(e.message));
 assert.equal(calls,0);
});
test('rename-visible pending with failed parent flush: failed resume never calls; successful resume identical bytes',async t=>{
 const dir=await fixture(t);let fail=false;const io={...fs,async open(path,flags,mode){const h=await fs.open(path,flags,mode);const isDir=(await h.stat()).isDirectory();return new Proxy(h,{get(o,k){if(k==='sync')return async()=>{if(isDir&&fail)throw Error('fault');return h.sync();};const v=Reflect.get(o,k);return typeof v==='function'?v.bind(o):v;}});}};
 await assert.rejects(withObserverLedger(dir,binding,async l=>{fail=true;await l.prepare(status(),body(),[]);},{io}),{message:'STATE_DURABILITY_FAILED'});
 const before=await fs.readFile(join(dir,'state.json'),'utf8');let calls=0;
 fail=false;await assert.rejects(withObserverLedger(dir,binding,async l=>{fail=true;await l.send(status(),async()=>{calls++;return ack();});},{io}),{message:'STATE_DURABILITY_FAILED'});
 assert.equal(calls,0);assert.equal(await fs.readFile(join(dir,'state.json'),'utf8'),before);
 fail=false;await withObserverLedger(dir,binding,async l=>{const out=await l.send(status(),async bytes=>{calls++;assert.equal(bytes,body());return ack();});assert.equal(out.kind,'ACKNOWLEDGED_DURABLE');},{io});assert.equal(calls,1);
});
test('every resumed send flushes file AND directory before callback',async t=>{
 const dir=await fixture(t);await withObserverLedger(dir,binding,async l=>l.prepare(status(),body(),[]));
 for(const fault of ['file','directory']){let calls=0;await assert.rejects(withObserverLedger(dir,binding,async l=>l.send(status(),async()=>{calls++;return ack();}),{io:faulty(fault,{persistent:true})}),e=>/DURABILITY_FAILED/.test(e.message));assert.equal(calls,0);}
});
test('postACK local persistence failure is acknowledged-uncommitted, never network unknown',async t=>{
 const dir=await fixture(t);let fail=false,calls=0;const io={...fs,async rename(a,b){if(fail)throw Error('SECRET');return fs.rename(a,b);}};
 await withObserverLedger(dir,binding,async l=>{await l.prepare(status(),body(),[]);const result=await l.send(status(),async()=>{calls++;fail=true;return ack();});assert.equal(result.kind,'ACKNOWLEDGED_LOCAL_COMMIT_UNCONFIRMED');},{io});assert.equal(calls,1);
 await withObserverLedger(dir,binding,async l=>{assert.equal(l.snapshot().pending.body,body());assert.equal((await l.send(status(0),async()=>ack(true))).kind,'ACKNOWLEDGED_DURABLE');});
});
test('server regression/ahead/epoch/source mismatch refuses before callback',async t=>{
 const dir=await fixture(t);await withObserverLedger(dir,binding,async l=>l.prepare(status(),body(),[]));
 for(const s of [status(2),status(-1),{...status(),collectorEpoch:companyId},{...status(),sourceId:companyId}]){let calls=0;await assert.rejects(withObserverLedger(dir,binding,async l=>l.send(s,async()=>{calls++;return ack();})),{message:'RECONCILIATION_REQUIRED'});assert.equal(calls,0);}
});
test('fresh ledger cannot adopt existing server sequence and full capacity stops before pending creation',async t=>{
 const dir=await fixture(t);await withObserverLedger(dir,binding,async l=>{
  await assert.rejects(l.prepare(status(3),body(),[]),{message:'RECONCILIATION_REQUIRED'});
  await assert.rejects(l.prepare({...status(),capacity:{state:'full'}},body(),[]),{message:'SOURCE_CAPACITY_FULL'});
  assert.equal(l.snapshot().pending,null);
 });
});
test('malformed/wrong-scope/arbitrary2xx ACK keeps pending; replay distinction enforced',async t=>{
 for(const bad of [{...ack(),status:202},{...ack(),status:200}, {status:201,body:{accepted:true,replayed:false,source:{...status(0),sourceId:companyId}}}, {status:201,body:'SECRET'}]){
  const dir=await fixture(t);await withObserverLedger(dir,binding,async l=>{await l.prepare(status(),body(),[]);assert.equal((await l.send(status(),async()=>bad)).kind,'OUTCOME_UNKNOWN');assert.equal(l.snapshot().pending.body,body());});
 }
});
test('owned lock excludes concurrent writer; stale or foreign lock is never removed',async t=>{
 const dir=await fixture(t);await withObserverLedger(dir,binding,async()=>{
  await assert.rejects(withObserverLedger(dir,binding,async()=>assert.fail('not owned')),{message:'LOCK_HELD'});
 });await fs.writeFile(join(dir,'collector.lock'),'foreign',{mode:0o600});
 await assert.rejects(withObserverLedger(dir,binding,async()=>{}),{message:'LOCK_HELD'});assert.equal(await fs.readFile(join(dir,'collector.lock'),'utf8'),'foreign');
});
test('untrusted directory, symlink, hardlink and weak-permission state are refused',async t=>{
 const dir=await fixture(t);await fs.chmod(dir,0o755);await assert.rejects(withObserverLedger(dir,binding,async()=>{}),{message:'UNSAFE_STATE'});await fs.chmod(dir,0o700);
 const other=await fixture(t);await fs.symlink(other,join(dir,'alias'));await assert.rejects(withObserverLedger(join(dir,'alias'),binding,async()=>{}),{message:'UNSAFE_STATE'});
 await fs.writeFile(join(dir,'target'),'SECRET',{mode:0o600});await fs.symlink(join(dir,'target'),join(dir,'state.json'));await assert.rejects(withObserverLedger(dir,binding,async()=>{}),{message:'UNSAFE_STATE'});await fs.unlink(join(dir,'state.json'));
 await fs.link(join(dir,'target'),join(dir,'state.json'));await assert.rejects(withObserverLedger(dir,binding,async()=>{}),{message:'UNSAFE_STATE'});await fs.unlink(join(dir,'state.json'));
 await fs.writeFile(join(dir,'state.json'),'{}',{mode:0o644});await assert.rejects(withObserverLedger(dir,binding,async()=>{}),{message:'UNSAFE_STATE'});
});
test('binding drift, tampered pending digest and oversized state fail closed',async t=>{
 const dir=await fixture(t);await withObserverLedger(dir,binding,async l=>l.prepare(status(),body(),[]));
 await assert.rejects(withObserverLedger(dir,{...binding,profileDigest:'b'.repeat(64)},async()=>{}),{message:'BINDING_MISMATCH'});
 const p=join(dir,'state.json');const original=await fs.readFile(p,'utf8');const state=JSON.parse(original);state.pending.digest='b'.repeat(64);await fs.writeFile(p,JSON.stringify(state));await assert.rejects(withObserverLedger(dir,binding,async()=>{}),{message:'INVALID_STATE'});
 await fs.writeFile(p,' '.repeat(2097153));await assert.rejects(withObserverLedger(dir,binding,async()=>{}),{message:'STATE_CAPACITY'});
});
test('stable attempt and receipt map cannot be evicted/rekeyed and payload cannot invent unmapped nodes',async t=>{
 const dir=await fixture(t);const attempt={externalAgentId:companyId,lane:'fixture-worker',launchAt:1800000000000,attemptId:sourceId,receiptRef:collectorEpoch};
 await withObserverLedger(dir,binding,async l=>{await l.prepare(status(),body(),[attempt]);await l.send(status(),async()=>ack());});
 await withObserverLedger(dir,binding,async l=>{const b=JSON.parse(body());b.sequence=1;
  await assert.rejects(l.prepare(status(0),JSON.stringify(b),[]),{message:'INVALID_ATTEMPT_MAP'});
  await assert.rejects(l.prepare(status(0),JSON.stringify(b),[{...attempt,attemptId:collectorEpoch}]),{message:'INVALID_ATTEMPT_MAP'});
  assert.equal(l.snapshot().attempts[0].attemptId,sourceId);
 });
});
test('duplicate JSON keys, including escaped aliases, cannot smuggle hidden fields into pending bytes',async t=>{
 const dir=await fixture(t);await withObserverLedger(dir,binding,async l=>{
  for(const b of [body().replace('"sequence":0','"sequence":999,"sequence":0'),body().replace('"sequence":0','"sequen\\u0063e":999,"sequence":0'),body().replace('"complete":false','"complete":true,"complete":false')])
   await assert.rejects(l.prepare(status(),b,[]),{message:'INVALID_BATCH'});
 });
});
test('escaped session cannot mutate ledger after its lock has been released',async t=>{
 const dir=await fixture(t);let escaped;await withObserverLedger(dir,binding,async l=>{escaped=l;});
 await assert.rejects(escaped.prepare(status(),body(),[]),{message:'SESSION_CLOSED'});
});
test('one session rejects overlapping mutations before callbacks can double-send',async t=>{
 const dir=await fixture(t);await withObserverLedger(dir,binding,async l=>{
  await l.prepare(status(),body(),[]);let resolve;const wait=new Promise(r=>{resolve=r;});let calls=0;
  const first=l.send(status(),async()=>{calls++;await wait;return ack();});
  await assert.rejects(l.send(status(),async()=>{calls++;return ack();}),{message:'SESSION_BUSY'});
  resolve();await first;assert.equal(calls,1);
 });
});
test('foreign replacement lock is preserved even when owner callback returns',async t=>{
 const dir=await fixture(t);await assert.rejects(withObserverLedger(dir,binding,async()=>{
  await fs.rename(join(dir,'collector.lock'),join(dir,'saved.lock'));await fs.writeFile(join(dir,'collector.lock'),'other-owner',{mode:0o600});
 }),{message:'LOCK_RELEASE_FAILED'});assert.equal(await fs.readFile(join(dir,'collector.lock'),'utf8'),'other-owner');
});
test('raw state unknown keys and oversized bodies are refused without exposing text',async t=>{
 const dir=await fixture(t);await withObserverLedger(dir,binding,async l=>{
  await assert.rejects(l.prepare(status(),body()+' '.repeat(262144),[]),{message:'INVALID_BATCH'});await l.prepare(status(),body(),[]);
 });
 const p=join(dir,'state.json'),s=JSON.parse(await fs.readFile(p,'utf8'));s.cookie='SECRET';await fs.writeFile(p,JSON.stringify(s));
 await assert.rejects(withObserverLedger(dir,binding,async()=>{}),{message:'INVALID_STATE'});
});
const nodeFor = a => ({externalAgentId:a.externalAgentId,attemptId:a.attemptId,externalSessionId:null,reportsToExternalAgentId:null,
 roleKind:'worker',providerKind:'other',configuredModel:null,reportedModel:null,state:'unknown',reasonCode:'no_task_evidence',
 configuredBillingRoute:{kind:'unknown',basis:'configured_route'},recordedBilling:{kind:'unknown',basis:'unavailable'},
 allowance:{state:'unknown',remainingLabel:null,remainingPercent:null,resetsAt:null,observedAt:null,shared:null,reason:'no_authorized_passive_observation'},assignments:[],
 evidence:{receiptRef:a.receiptRef,parserVersion:1,processIdentityMatched:false,attemptStartedAt:a.launchAt,sessionBound:false,lastSuccessfulTaskToolAt:null,lastSuccessfulTaskToolKind:null,terminal:null,sourceObservedAt:null,freshness:'unknown',coverage:'incomplete'}});
test('real public node retains exact attempt/receipt/launch map and refuses forged member identity',async t=>{
 const dir=await fixture(t),a={externalAgentId:companyId,lane:'worker-a',launchAt:1800000000000,attemptId:sourceId,receiptRef:collectorEpoch};
 const b=JSON.parse(body());b.observations=[nodeFor(a)];b.coverage.observedCount=1;
 await withObserverLedger(dir,binding,async l=>{
  await assert.rejects(l.prepare(status(),JSON.stringify(b),[]),{message:'INVALID_ATTEMPT_MAP'});
  b.observations[0].evidence.receiptRef=companyId;await assert.rejects(l.prepare(status(),JSON.stringify(b),[a]),{message:'INVALID_ATTEMPT_MAP'});
  b.observations[0]=nodeFor(a);const exact=JSON.stringify(b);await l.prepare(status(),exact,[a]);
  await l.send(status(),async bytes=>{assert.equal(bytes,exact);return ack();});assert.deepEqual(l.snapshot().attempts,[a]);
 });
});
test('attempt count bound refuses capacity without generating IDs or evicting previous identity',async t=>{
 const dir=await fixture(t);await withObserverLedger(dir,binding,async l=>{await assert.rejects(l.prepare(status(),body(),Array(4097).fill({})),{message:'INVALID_ATTEMPT_MAP'});assert.equal(l.snapshot().pending,null);});
});
test('a known refusal does not drop pending or trigger any second callback',async t=>{
 const dir=await fixture(t);await withObserverLedger(dir,binding,async l=>{await l.prepare(status(),body(),[]);
  const r=await l.send(status(),async()=>({status:409,body:{secret:'not retained'}}));assert.equal(r.kind,'REFUSED');assert.equal(r.code,'HTTP_409');
  assert.equal(l.snapshot().pending.body,body());await assert.rejects(l.send(status(),async()=>assert.fail()),{message:'SEND_ALREADY_ATTEMPTED'});
 });
});
test('postACK rename-visible commit fsync failure reports unconfirmed and restart reconciles persisted ACK',async t=>{
 const dir=await fixture(t);let fail=false;
 const io={...fs,async open(p,f,m){const h=await fs.open(p,f,m),isDir=(await h.stat()).isDirectory();return new Proxy(h,{get(o,k){if(k==='sync')return async()=>{if(fail&&isDir)throw Error('flush');return h.sync();};const v=Reflect.get(o,k);return typeof v==='function'?v.bind(o):v;}});}};
 await withObserverLedger(dir,binding,async l=>{await l.prepare(status(),body(),[]);const r=await l.send(status(),async()=>{fail=true;return ack();});assert.equal(r.kind,'ACKNOWLEDGED_LOCAL_COMMIT_UNCONFIRMED');},{io});
 await withObserverLedger(dir,binding,async l=>{assert.equal(l.snapshot().committedSequence,0);assert.equal(l.snapshot().pending,null);
  const b=JSON.parse(body());b.sequence=1;await l.prepare(status(0),JSON.stringify(b),[]);assert.equal(l.snapshot().pending.sequence,1);
 });
});

test('sanitized client auth refusal remains distinct from uncertain transport outcome',async t=>{
 const dir=await fixture(t);await withObserverLedger(dir,binding,async l=>{await l.prepare(status(),body(),[]);
  const r=await l.send(status(),async()=>{throw Error('AUTH_REFUSED');});assert.equal(r.kind,'REFUSED');assert.equal(r.code,'AUTH_REFUSED');assert.equal(l.snapshot().pending.body,body());
 });
});
test('crash orphan private temp is ambiguous and cannot be silently adopted or discarded',async t=>{
 const dir=await fixture(t),p=join(dir,'state-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.tmp');await fs.writeFile(p,'private orphan',{mode:0o600});
 await assert.rejects(withObserverLedger(dir,binding,async()=>assert.fail('must reconcile')),{message:'UNSAFE_STATE'});
 assert.equal(await fs.readFile(p,'utf8'),'private orphan');
});
test('client and ledger compose with injected fake auth only; raw context never reaches private state',async t=>{
 const {createObserverClient}=await import('./client.ts');const dir=await fixture(t);const calls=[];
 const client=createObserverClient(binding,{privateCookie:'SECRET-AUTH-CONTEXT'},async request=>{
  calls.push({path:request.path,method:request.method,body:request.body});return {status:201,redirected:false,body:JSON.stringify(ack().body)};
 });
 await withObserverLedger(dir,binding,async l=>{await l.prepare(status(),body(),[]);const r=await l.send(status(),client.post);assert.equal(r.kind,'ACKNOWLEDGED_DURABLE');});
 assert.equal(calls.length,1);assert.equal(calls[0].body,body());assert.doesNotMatch(await fs.readFile(join(dir,'state.json'),'utf8'),/SECRET|Cookie|auth/i);
});
