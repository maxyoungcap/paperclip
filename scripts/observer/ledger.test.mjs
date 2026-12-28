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

// Real normal old/new ledgers; only transport/status facts are synthetic.
async function carryFixture(t){
 const api=await import('./ledger.ts'), {resolveOfflineProfile}=await import('./external-fleet-profile.ts');
 const root=await fixture(t),oldDir=join(root,'old'),newDir=join(root,'new');await fs.mkdir(oldDir,{mode:0o700});await fs.mkdir(newDir,{mode:0o700});
 const now=1800000000000,epoch2='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',op='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 const ids=['44444444-4444-4444-8444-444444444444','55555555-5555-4555-8555-555555555555','66666666-6666-4666-8666-666666666666','77777777-7777-4777-8777-777777777777','88888888-8888-4888-8888-888888888888','99999999-9999-4999-8999-999999999999'];
 const member=(i)=>({agentKey:'actor-'+i,externalAgentId:ids[i],reportsToAgentKey:i<4?null:'actor-0',roleKind:i<4?'manager':'worker',providerKind:'claude',approvedLaneAliases:['lane-'+i],approvedAttemptPaths:[{lane:'lane-'+i,receiptSource:'registry-row',receiptPath:null,workerReceiptPath:'workers/lane-'+i+'/receipt.json',logPath:'workers/lane-'+i+'/worker.jsonl'}],configuredModel:null,reportedModels:[],configuredBillingRoute:'unknown',taskTools:[],assignments:[]});
 const oldProfile={profileVersion:1,adapter:'managed-pool-claude-jsonl-v1',binding:{companyId,sourceId,sourceKey:'fixture',collectorEpoch},approvedRoot:join(root,'metadata'),registryPath:'control/workers.json',agents:[0,1,2,3,4].map(member)};
 const newProfile=structuredClone(oldProfile);newProfile.binding.collectorEpoch=epoch2;newProfile.agents=[0,1,2,3,5].map(member);
 const enroll=profile=>({...profile.binding,projects:[{sourceKey:'redmine',projectKey:'buildme'}],agents:profile.agents.map(a=>({agentKey:a.agentKey,externalAgentId:a.externalAgentId,reportsToExternalAgentId:a.reportsToAgentKey?ids[0]:null,roleKind:a.roleKind,providerKind:a.providerKind}))});
 const oldEnrollment=enroll(oldProfile),newEnrollment=enroll(newProfile),oldJSON=JSON.stringify(oldProfile),newJSON=JSON.stringify(newProfile);
 const oldBinding={...binding,profileDigest:digest(oldJSON)},newBinding={...binding,collectorEpoch:epoch2,profileDigest:digest(newJSON)};
 const metadata=oldProfile.agents.map((a,i)=>({lane:'lane-'+i,receiptSource:'registry-row',receiptPath:null,logPath:a.approvedAttemptPaths[0].logPath,pid:100+i,startedUTC:new Date(now-10000).toISOString(),sessionId:null,observedAt:now,fileBytes:100,latestInitWindowBytes:100,toolNames:[],terminal:null}));
 const resolved=resolveOfflineProfile({now,profile:oldProfile,enrollment:oldEnrollment,metadata,processes:[],attempts:[]});
 const nonce=()=>crypto.randomUUID();const attempts=resolved.nextAttempts.map(a=>({...a,receiptRef:nonce()}));
 const oldBody=JSON.parse(body());oldBody.coverage.enrolledCount=5;
 await withObserverLedger(oldDir,oldBinding,async l=>{await l.prepare(status(),JSON.stringify(oldBody),attempts);await l.send(status(),async()=>ack());});
 const oldBytes=await fs.readFile(join(oldDir,'state.json'),'utf8');
 const canonical=value=>Array.isArray(value)?'['+value.map(canonical).join(',')+']':value&&typeof value==='object'?'{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}':JSON.stringify(value);
 const roster=(profile,revision,retired=false)=>{const result={sourceId,rosterRevision:revision,rosterDigest:'',collectorEpoch:profile.binding.collectorEpoch,members:profile.agents.map(a=>({agentKey:a.agentKey,externalAgentId:a.externalAgentId,displayName:a.agentKey,roleKind:a.roleKind,providerKind:a.providerKind,reportsToAgentKey:a.reportsToAgentKey,lifecycle:'included',retiredAt:null})).concat(retired?[{agentKey:'actor-4',externalAgentId:ids[4],displayName:'actor-4',roleKind:'worker',providerKind:'claude',reportsToAgentKey:'actor-0',lifecycle:'retired',retiredAt:now}]:[])};result.members.sort((a,b)=>a.agentKey.localeCompare(b.agentKey));result.rosterDigest=digest(canonical(result.members));return result;};
 const transition={rootVerified:true,origin:binding.origin,companyId,sourceId,sourceKey:'fixture',requestId:op,previousEpoch:collectorEpoch,previousRosterRevision:0,
  reconcileResponse:{applied:true,replayed:false,roster:roster(newProfile,1,true)},newStatus:{...status(),collectorEpoch:epoch2,collectedAt:null,receivedAt:null,coverage:{complete:false,enrolledCount:5,observedCount:0}}};
 const exportInput={operationId:op,directory:oldDir,binding:oldBinding,profileJSON:oldJSON,enrollmentJSON:JSON.stringify(oldEnrollment),retainedExternalAgentIds:ids.slice(0,4),verifiedStatusJSON:JSON.stringify(status(0)),verifiedRosterJSON:JSON.stringify(roster(oldProfile,0)),transportCleanup:'confirmed'};
 const importInput={oldDirectory:oldDir,newDirectory:newDir,oldBinding,newBinding,oldProfileJSON:oldJSON,newProfileJSON:newJSON,oldEnrollmentJSON:JSON.stringify(oldEnrollment),newEnrollmentJSON:JSON.stringify(newEnrollment),transitionJSON:JSON.stringify(transition),exportJSON:''};
 return {api,resolveOfflineProfile,now,oldDir,newDir,oldBinding,newBinding,oldProfile,newProfile,oldEnrollment,newEnrollment,metadata,attempts,ids,oldBytes,exportInput,importInput,transition};
}
test('epoch carryover retains four same-launch IDs instead of minting new empty-ledger nonces',async t=>{
 const f=await carryFixture(t);let state;
 await withObserverLedger(f.newDir,f.newBinding,async l=>{state=l.snapshot();});
 const packet=await f.api.exportObserverIdentityCarryover(f.exportInput);f.importInput.exportJSON=JSON.stringify(packet);
 await f.api.importObserverIdentityCarryover(f.importInput);await withObserverLedger(f.newDir,f.newBinding,async l=>{state=l.snapshot();});
 const metadata=f.metadata.filter((_,i)=>i<4);
 const out=f.resolveOfflineProfile({now:f.now,profile:f.newProfile,enrollment:f.newEnrollment,metadata,processes:[],attempts:state.attempts.map(({receiptRef,...a})=>a)});
 for(const a of f.attempts.slice(0,4))assert.equal(out.nodes.find(n=>n.externalAgentId===a.externalAgentId).attemptId,a.attemptId,'same launch must preserve nonce across epoch');
 assert.equal(state.attempts.length,4);assert.equal(state.committedSequence,null);assert.equal(state.pending,null);assert.equal(state.ack,null);
 for(const a of state.attempts)assert.equal(a.receiptRef,f.attempts.find(old=>old.attemptId===a.attemptId).receiptRef);
 assert.equal(await fs.readFile(join(f.oldDir,'state.json'),'utf8'),f.oldBytes);
});
async function exported(t){const f=await carryFixture(t);f.packet=await f.api.exportObserverIdentityCarryover(f.exportInput);f.importInput.exportJSON=JSON.stringify(f.packet);return f;}
test('carryover reimport is idempotent only before first preparation; old bytes remain unchanged',async t=>{
 const f=await exported(t);const first=await f.api.importObserverIdentityCarryover(f.importInput);assert.deepEqual(first,{operationId:f.packet.operationId,importedCount:4,replayed:false,oldStateUnchanged:true});
 const bytes=await fs.readFile(join(f.newDir,'state.json'),'utf8');const second=await f.api.importObserverIdentityCarryover(f.importInput);assert.equal(second.replayed,true);assert.equal(await fs.readFile(join(f.newDir,'state.json'),'utf8'),bytes);
 const conflicting=structuredClone(f.importInput),packet=JSON.parse(conflicting.exportJSON),transition=JSON.parse(conflicting.transitionJSON);packet.operationId='cccccccc-cccc-4ccc-8ccc-cccccccccccc';transition.requestId=packet.operationId;conflicting.exportJSON=JSON.stringify(packet);conflicting.transitionJSON=JSON.stringify(transition);
 await assert.rejects(f.api.importObserverIdentityCarryover(conflicting),{message:'CARRYOVER_CONFLICT'});
 await withObserverLedger(f.newDir,f.newBinding,async l=>{const pending=JSON.parse(body());pending.collectorEpoch=f.newBinding.collectorEpoch;pending.coverage.enrolledCount=5;await l.prepare({...status(),collectorEpoch:f.newBinding.collectorEpoch},JSON.stringify(pending),l.snapshot().attempts);});
 await assert.rejects(f.api.importObserverIdentityCarryover(f.importInput),{message:'CARRYOVER_DEST_USED'});assert.equal(await fs.readFile(join(f.oldDir,'state.json'),'utf8'),f.oldBytes);
});
test('pending old outcome, changed old bytes, altered nonce and unverified transition refuse carryover',async t=>{
 for(const mode of ['pending','changed','nonce','receiptRef','unverified','oldEpoch','newSequence','crosswalk','lane']){
  const f=await exported(t);
  if(mode==='pending'){await withObserverLedger(f.oldDir,f.oldBinding,async l=>{const b=JSON.parse(body());b.sequence=1;b.coverage.enrolledCount=5;await l.prepare(status(0),JSON.stringify(b),l.snapshot().attempts);});}
  if(mode==='changed')await fs.appendFile(join(f.oldDir,'state.json'),'\n');
  if(mode==='receiptRef'){f.packet.attempts[0].receiptRef=crypto.randomUUID();f.importInput.exportJSON=JSON.stringify(f.packet);}
  if(mode==='nonce'){f.packet.attempts[0].attemptId=crypto.randomUUID();f.importInput.exportJSON=JSON.stringify(f.packet);}
  if(mode==='unverified'){f.transition.rootVerified=false;f.importInput.transitionJSON=JSON.stringify(f.transition);}
  if(mode==='oldEpoch')f.importInput.newBinding.collectorEpoch=collectorEpoch;
  if(mode==='newSequence'){f.transition.newStatus.lastSequence=0;f.importInput.transitionJSON=JSON.stringify(f.transition);}
  if(mode==='crosswalk'){f.transition.reconcileResponse.roster.members[0].externalAgentId=crypto.randomUUID();f.importInput.transitionJSON=JSON.stringify(f.transition);}
  if(mode==='lane'){const p=JSON.parse(f.importInput.newProfileJSON);p.agents[0].approvedAttemptPaths[0].logPath='workers/foreign/worker.jsonl';f.importInput.newProfileJSON=JSON.stringify(p);f.importInput.newBinding.profileDigest=digest(f.importInput.newProfileJSON);}
  await assert.rejects(f.api.importObserverIdentityCarryover(f.importInput),e=>/CARRYOVER|BINDING/.test(e.message),mode);
  assert.equal(await fs.readFile(join(f.newDir,'state.json'),'utf8').catch(()=>null),null,mode+' no destination write');
 }
});
test('carryover strict input descriptors/JSON and canonical lock/path ownership fail closed',async t=>{
 const f=await exported(t);let getterCalls=0;const bad={...f.importInput};Object.defineProperty(bad,'exportJSON',{enumerable:true,get(){getterCalls++;return f.importInput.exportJSON;}});
 await assert.rejects(f.api.importObserverIdentityCarryover(bad),{message:'CARRYOVER_INVALID'});assert.equal(getterCalls,0);
 await assert.rejects(f.api.importObserverIdentityCarryover({...f.importInput,exportJSON:f.importInput.exportJSON.slice(0,-1)+',"schemaVersion":1}'}),{message:'CARRYOVER_INVALID'});
 await assert.rejects(f.api.importObserverIdentityCarryover({...f.importInput,newDirectory:join(f.oldDir,'nested')}),{message:'CARRYOVER_INVALID'});
 const link=f.newDir+'-alias';await fs.symlink(f.newDir,link);await assert.rejects(f.api.importObserverIdentityCarryover({...f.importInput,newDirectory:link}),{message:'UNSAFE_STATE'});
 await withObserverLedger(f.oldDir,f.oldBinding,async()=>{await assert.rejects(f.api.importObserverIdentityCarryover(f.importInput),{message:'LOCK_HELD'});});
 assert.equal(await fs.readFile(join(f.oldDir,'state.json'),'utf8'),f.oldBytes);assert.deepEqual(await fs.readdir(f.newDir),[]);
});
test('rename-visible carryover after failed directory durability retries same import without overwrite',async t=>{
 const f=await exported(t);let syncs=0,hit=false;const io={...fs,async open(path,flags,mode){const h=await fs.open(path,flags,mode);if(String(path)!==f.newDir)return h;return new Proxy(h,{get(o,k){if(k==='sync')return async()=>{syncs++;if(syncs===2){hit=true;throw Error('private injected fault');}return h.sync();};const v=Reflect.get(o,k);return typeof v==='function'?v.bind(o):v;}});}};
 await assert.rejects(f.api.importObserverIdentityCarryover(f.importInput,{io}),{message:'STATE_DURABILITY_FAILED'});assert.equal(hit,true);
 const before=await fs.readFile(join(f.newDir,'state.json'),'utf8');const result=await f.api.importObserverIdentityCarryover(f.importInput);assert.equal(result.replayed,true);assert.equal(await fs.readFile(join(f.newDir,'state.json'),'utf8'),before);assert.equal(await fs.readFile(join(f.oldDir,'state.json'),'utf8'),f.oldBytes);
});
test('same-launch carryover flows through normal collectOnce, excludes retired actor and allocates new actor normally',async t=>{
 const f=await exported(t);await f.api.importObserverIdentityCarryover(f.importInput);
 const {collectObserverOnce}=await import('./collect-once.ts');const metadata=[],receipts=[],root=f.newProfile.approvedRoot;await fs.mkdir(root,{mode:0o700});
 const sid='dddddddd-dddd-4ddd-8ddd-dddddddddddd',stamp=n=>new Date(n).toISOString();
 for(const [i,a]of f.newProfile.agents.entries()){
  const path=a.approvedAttemptPaths[0],dir=join(root,'workers',path.lane);await fs.mkdir(dir,{recursive:true,mode:0o700});
  const receipt={lane:path.lane,pid:100+i,startedUTC:stamp(f.now-10000),log:join(root,path.logPath)};
  const events=[{type:'system',subtype:'init',session_id:sid,timestamp:stamp(f.now-5000)},...(i===0?[{type:'result',subtype:'success',is_error:false,session_id:sid,timestamp:stamp(f.now-1000)}]:[{type:'assistant',session_id:sid,timestamp:stamp(f.now-2000),message:{content:[]}}])];
  await fs.writeFile(join(root,path.workerReceiptPath),JSON.stringify(receipt),{mode:0o600});await fs.writeFile(join(root,path.logPath),events.map(JSON.stringify).join('\n'),{mode:0o600});await fs.utimes(join(root,path.logPath),new Date(f.now-1000),new Date(f.now-1000));
  metadata.push({lane:path.lane,receiptSource:'registry-row',receiptPath:null,logPath:path.logPath,pid:receipt.pid,startedUTC:receipt.startedUTC,sessionId:sid,observedAt:f.now,fileBytes:1000,latestInitWindowBytes:1000,toolNames:[],terminal:i===0?{kind:'success',at:f.now-1000}:null});
  receipts.push({externalAgentId:a.externalAgentId,lane:path.lane,receipt:{path:path.workerReceiptPath,value:receipt}});
 }
 let stored,posts=0;const nowStatus=()=>({...status(stored?0:null),collectorEpoch:f.newBinding.collectorEpoch});
 const transport=async request=>{
  const response=body=>({status:200,redirected:false,body:JSON.stringify(body)});
  if(request.path==='/api/cli-auth/me')return response({source:'local_implicit'});
  if(request.path.endsWith('/status'))return response(nowStatus());
  if(request.method==='POST'){
   posts++;stored=JSON.parse(request.body);assert.equal(stored.sequence,0);assert.equal(stored.observations.some(n=>n.externalAgentId===f.ids[4]),false);
   for(const old of f.attempts.slice(0,4)){const n=stored.observations.find(n=>n.externalAgentId===old.externalAgentId);assert.equal(n.attemptId,old.attemptId);assert.equal(n.evidence.receiptRef,old.receiptRef);}
   const newActor=stored.observations.find(n=>n.externalAgentId===f.ids[5]);assert.ok(newActor);assert.equal(f.attempts.some(a=>a.attemptId===newActor.attemptId),false);
   // The retained terminal is not cleared or relabeled working by identity migration.
   assert.equal(stored.observations.find(n=>n.externalAgentId===f.ids[0]).state,'returned');
   return {status:201,redirected:false,body:JSON.stringify({accepted:true,replayed:false,source:nowStatus()})};
  }
  return response({source:{...nowStatus(),displayName:'Fixture',collectedAt:f.now,receivedAt:f.now,freshness:'fresh',coverage:stored.coverage,retentionDays:7,capacity:{state:'available',batchLimit:4096,byteLimit:268435456,acceptedBatches:1,acceptedBytes:1000}},agents:f.newProfile.agents.map(a=>{const n=stored.observations.find(n=>n.externalAgentId===a.externalAgentId);return {origin:'external_observation',externalAgentId:a.externalAgentId,sourceId,displayName:a.agentKey,roleKind:a.roleKind,providerKind:a.providerKind,reportsToExternalAgentId:a.reportsToAgentKey?f.ids[0]:null,observation:{...n,reportedState:n.state,freshness:'fresh',collectedAt:f.now,receivedAt:f.now,assignments:[]}};})});
 };transport.quiesce=async()=>({kind:'QUIESCENT'});
 const result=await collectObserverOnce({optIn:true,ownedIsolatedInstance:true,expectedCommit:'a'.repeat(40),rootVerifiedCommit:'a'.repeat(40),binding:f.newBinding,directory:f.newDir,profileJSON:JSON.stringify(f.newProfile),enrollment:f.newEnrollment,rosterLanes:f.newProfile.agents.map(a=>({externalAgentId:a.externalAgentId,lane:a.approvedAttemptPaths[0].lane})),processApprovals:[]},{auth:{kind:'local_implicit'},transport,now:()=>f.now,readSnapshot:async()=>({metadata,receipts})});
 assert.equal(result.kind,'ACKNOWLEDGED_DURABLE',JSON.stringify({result,observations:stored?.observations.map(n=>({id:n.externalAgentId,state:n.state,terminal:n.evidence.terminal}))}));assert.equal(result.readback,'verified');assert.equal(posts,1);assert.equal(await fs.readFile(join(f.oldDir,'state.json'),'utf8'),f.oldBytes);
 const state=JSON.parse(await fs.readFile(join(f.newDir,'state.json'),'utf8'));assert.equal(state.attempts.length,5);assert.equal(state.pending,null);
});
test('carryover does not suppress normal new-launch allocation or import a subset/retargeted actor',async t=>{
 const f=await exported(t);await f.api.importObserverIdentityCarryover(f.importInput);let state;await withObserverLedger(f.newDir,f.newBinding,async l=>{state=l.snapshot();});
 const metadata=structuredClone(f.metadata.filter((_,i)=>i<4));metadata[0].startedUTC=new Date(f.now-5000).toISOString();
 const out=f.resolveOfflineProfile({now:f.now,profile:f.newProfile,enrollment:f.newEnrollment,metadata,processes:[],attempts:state.attempts.map(({receiptRef,...a})=>a)});
 assert.notEqual(out.nodes.find(n=>n.externalAgentId===f.ids[0]).attemptId,f.attempts[0].attemptId);assert.equal(out.nextAttempts.length,5);
 const g=await carryFixture(t);g.exportInput.retainedExternalAgentIds=g.ids.slice(0,1);g.importInput.exportJSON=JSON.stringify(await g.api.exportObserverIdentityCarryover(g.exportInput));
 await assert.rejects(g.api.importObserverIdentityCarryover(g.importInput),{message:'CARRYOVER_INVALID'});
 const h=await exported(t),profile=JSON.parse(h.importInput.newProfileJSON),enrollment=JSON.parse(h.importInput.newEnrollmentJSON);profile.agents[0].providerKind='kimi';enrollment.agents[0].providerKind='kimi';h.importInput.newProfileJSON=JSON.stringify(profile);h.importInput.newEnrollmentJSON=JSON.stringify(enrollment);h.importInput.newBinding.profileDigest=digest(h.importInput.newProfileJSON);
 await assert.rejects(h.api.importObserverIdentityCarryover(h.importInput),{message:'CARRYOVER_INVALID'});
});
test('old source state changed during import is detected with no claimed success or hidden overwrite',async t=>{
 const f=await exported(t);let changed=false;const io={...fs,async rename(a,b){await fs.rename(a,b);if(String(b)===join(f.newDir,'state.json')){changed=true;await fs.appendFile(join(f.oldDir,'state.json'),'\n');}}};
 await assert.rejects(f.api.importObserverIdentityCarryover(f.importInput,{io}),{message:'CARRYOVER_SOURCE_CHANGED'});assert.equal(changed,true);
 assert.equal(await fs.readFile(join(f.oldDir,'state.json'),'utf8'),f.oldBytes+'\n');
 const dest=await fs.readFile(join(f.newDir,'state.json'),'utf8');await assert.rejects(f.api.importObserverIdentityCarryover(f.importInput),{message:'CARRYOVER_SOURCE_CHANGED'});assert.equal(await fs.readFile(join(f.newDir,'state.json'),'utf8'),dest);
});
