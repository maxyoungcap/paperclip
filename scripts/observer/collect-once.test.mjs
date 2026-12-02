import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import * as coordinator from './collect-once.ts';
const company='11111111-1111-4111-8111-111111111111', source='22222222-2222-4222-8222-222222222222';
const epoch='33333333-3333-4333-8333-333333333333', manager='44444444-4444-4444-8444-444444444444';
const worker='55555555-5555-4555-8555-555555555555', session='66666666-6666-4666-8666-666666666666';
const now=Date.UTC(2026,11,1,21), launch=now-10000, stamp=n=>new Date(n).toISOString();
const sha=x=>createHash('sha256').update(x).digest('hex');
const json=(body,status=200)=>({status,redirected:false,body:JSON.stringify(body)});
async function fixture(t){
 const base=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'observer-once-')));t.after(()=>fs.rm(base,{recursive:true,force:true}));
 const directory=join(base,'state'), root=join(base,'metadata');await fs.mkdir(directory,{mode:0o700});await fs.mkdir(root);
 const binding={origin:'http://127.0.0.1:18881',companyId:company,sourceId:source,sourceKey:'fleet',collectorEpoch:epoch};
 const members=[{agentKey:'manager',externalAgentId:manager,reportsToAgentKey:null},{agentKey:'worker',externalAgentId:worker,reportsToAgentKey:'manager'}];
 const profile={profileVersion:1,adapter:'managed-pool-claude-jsonl-v1',binding:{companyId:company,sourceId:source,sourceKey:'fleet',collectorEpoch:epoch},approvedRoot:root,registryPath:'control/workers.json',agents:members.map(a=>({...a,roleKind:a.agentKey==='manager'?'manager':'worker',providerKind:'codex',approvedLaneAliases:[a.agentKey],approvedAttemptPaths:[{lane:a.agentKey,receiptSource:'registry-row',receiptPath:null,workerReceiptPath:`workers/${a.agentKey}/receipt.json`,logPath:`workers/${a.agentKey}/worker.jsonl`}],configuredModel:null,reportedModels:[],configuredBillingRoute:'unknown',taskTools:[{name:'Read',filePath:'/approved/source.ts',kind:'source_read'}],assignments:[{sourceKey:'redmine',projectKey:'buildme',ticketId:'9192',state:'assigned'}]}))};
 const enrollment={...profile.binding,projects:[{sourceKey:'redmine',projectKey:'buildme'}],agents:profile.agents.map(a=>({agentKey:a.agentKey,externalAgentId:a.externalAgentId,reportsToExternalAgentId:a.reportsToAgentKey?manager:null,roleKind:a.roleKind,providerKind:a.providerKind}))};
 const metadata=[], receipts=[];
 for(const [i,a] of profile.agents.entries()){
  const path=join(root,'workers',a.agentKey);await fs.mkdir(path,{recursive:true});
  const actual={lane:a.agentKey,pid:123+i,startedUTC:stamp(launch),log:join(path,'worker.jsonl'),manager:'runtime',tier:'fixture',task:join(path,'TASK.md'),state:'launched-first-tool-pending'};
  const events=[{type:'system',subtype:'init',session_id:session},{type:'assistant',session_id:session,message:{content:[{type:'tool_use',id:'read',name:'Read',input:{file_path:'/approved/source.ts'}}]}},{type:'user',session_id:session,timestamp:stamp(now-2000),message:{content:[{type:'tool_result',tool_use_id:'read',is_error:false}]}}];
  await fs.writeFile(join(path,'receipt.json'),JSON.stringify(actual));await fs.writeFile(join(path,'worker.jsonl'),events.map(JSON.stringify).join('\n'));await fs.utimes(join(path,'worker.jsonl'),new Date(now-1000),new Date(now-1000));
  metadata.push({lane:a.agentKey,receiptSource:'registry-row',receiptPath:null,logPath:`workers/${a.agentKey}/worker.jsonl`,pid:actual.pid,startedUTC:actual.startedUTC,sessionId:session,observedAt:now,fileBytes:1000,latestInitWindowBytes:1000,toolNames:['Read'],terminal:null});
  receipts.push({externalAgentId:a.externalAgentId,lane:a.agentKey,receipt:{path:`workers/${a.agentKey}/receipt.json`,value:actual}});
 }
 const profileJSON=JSON.stringify(profile);
 const config={optIn:true,ownedIsolatedInstance:true,expectedCommit:'a'.repeat(40),rootVerifiedCommit:'a'.repeat(40),binding:{...binding,profileDigest:sha(profileJSON)},directory,profileJSON,enrollment,rosterLanes:members.map(a=>({externalAgentId:a.externalAgentId,lane:a.agentKey})),processApprovals:[]};
 let stored=null, lastSequence=null, deny=null, failAfterAccept=false, malformedReadback=false, changeProjection=null, reads=0;const calls=[];
 const status=()=>({origin:'external_observation',companyId:company,sourceId:source,collectorEpoch:epoch,lastSequence,capacity:{state:'available'}});
 const projection=()=>({source:{...status(),displayName:'Fixture',collectedAt:now,receivedAt:now,freshness:'fresh',coverage:stored.coverage,retentionDays:7,capacity:{state:'available',batchLimit:4096,byteLimit:268435456,acceptedBatches:1,acceptedBytes:1000}},agents:profile.agents.map(a=>{const node=stored?.observations.find(n=>n.externalAgentId===a.externalAgentId);return {origin:'external_observation',sourceId:source,externalAgentId:a.externalAgentId,displayName:a.agentKey,roleKind:a.roleKind,providerKind:a.providerKind,reportsToExternalAgentId:a.reportsToAgentKey?manager:null,observation:node?{...node,reportedState:node.state,freshness:'fresh',collectedAt:now,receivedAt:now,assignments:node.assignments.map(x=>({...x,url:`https://desk.capbpm.com/issues/${x.ticketId}`}))}:null};})});
 const respond=async req=>{

  calls.push({method:req.method,path:req.path,body:req.body});if(deny)return json({},deny);
  if(req.path==='/api/cli-auth/me')return json({source:'local_implicit',isInstanceAdmin:false,companyIds:[]});
  if(req.path.endsWith('/status'))return json(status());
  if(req.method==='POST'){
   const value=JSON.parse(req.body),replayed=lastSequence===value.sequence;
   if(replayed)assert.equal(req.body,JSON.stringify(stored));
   stored=value;lastSequence=value.sequence;if(failAfterAccept)throw Error('SECRET_LOST_ACK');
   return json({accepted:true,replayed,source:status()},replayed?200:201);
  }
  const p=projection();if(changeProjection)changeProjection(p);return json(malformedReadback?{source:status(),agents:[]}:p);
 };
 const freshTransport=()=>{
  let sealed=false;
  const transport=async req=>{if(sealed)throw Error('TRANSPORT_SESSION_SEALED');return respond(req);};
  transport.quiesce=async()=>{sealed=true;return {kind:'QUIESCENT'};};return transport;
 };
 const deps={platform:'darwin',now:()=>now,auth:{opaque:'SECRET_AUTH'},readSnapshot:async()=>{reads++;return {metadata,receipts};},transport:freshTransport()};
 return {config,deps,metadata,receipts,profile,calls,root,directory,rearm(){deps.transport=freshTransport();},get reads(){return reads;},get stored(){return stored;},set deny(v){deny=v;},set failAfterAccept(v){failAfterAccept=v;},set malformedReadback(v){malformedReadback=v;},set changeProjection(v){changeProjection=v;},set lastSequence(v){lastSequence=v;}};
}
async function collect(config,deps){assert.equal(typeof coordinator.collectObserverOnce,'function','one-shot entrypoint required');return coordinator.collectObserverOnce(config,deps);}
test('one-shot persists one real parser batch, returns safe readback receipt and leaves only ledger state',async t=>{
 const f=await fixture(t);const out=await collect(f.config,f.deps);
 assert.equal(out.kind,'ACKNOWLEDGED_DURABLE');assert.equal(out.readback,'verified');assert.equal(out.observedCount,2);
 assert.equal(f.reads,1);assert.equal(f.calls.filter(x=>x.method==='POST').length,1);
 assert.deepEqual(f.stored.coverage,{complete:true,enrolledCount:2,observedCount:2});assert.equal(f.stored.observations[1].reportsToExternalAgentId,manager);
 assert.doesNotMatch(JSON.stringify(out),/SECRET|receiptPath|approvedRoot|worker.jsonl|observer-once-/);
 assert.deepEqual(await fs.readdir(f.directory),['state.json']);
});
test('lost ACK replay is pending-first with identical bytes and no new source read/IDs',async t=>{
 const f=await fixture(t);f.failAfterAccept=true;const a=await collect(f.config,f.deps);assert.equal(a.kind,'OUTCOME_UNKNOWN');
 const bytes=f.calls.find(x=>x.method==='POST').body;const state=JSON.parse(await fs.readFile(join(f.directory,'state.json'),'utf8'));
 f.failAfterAccept=false;f.rearm();f.deps.readSnapshot=async()=>assert.fail('pending replay must not recollect');
 const b=await collect(f.config,f.deps);assert.equal(b.kind,'ACKNOWLEDGED_DURABLE');assert.equal(b.replayed,true);
 assert.equal(f.calls.filter(x=>x.method==='POST').at(-1).body,bytes);
 assert.deepEqual(JSON.parse(await fs.readFile(join(f.directory,'state.json'),'utf8')).attempts,state.attempts);
});
test('unresolved parent retains full graph and child parent UUID without fabricated refs',async t=>{
 const f=await fixture(t);f.metadata.splice(0,1);f.receipts.splice(0,1);const out=await collect(f.config,f.deps);
 assert.equal(out.readback,'verified');assert.deepEqual(f.stored.coverage,{complete:false,enrolledCount:2,observedCount:1});
 assert.equal(f.stored.observations[0].externalAgentId,worker);assert.equal(f.stored.observations[0].reportsToExternalAgentId,manager);
 assert.equal(JSON.parse(await fs.readFile(join(f.directory,'state.json'),'utf8')).attempts.some(a=>a.externalAgentId===manager),false);
});
test('auth and sequence admission fail before source read or POST',async t=>{
 for(const mode of ['auth','ahead']){const f=await fixture(t);if(mode==='auth')f.deny=403;else f.lastSequence=3;
  const out=await collect(f.config,f.deps);assert.equal(out.kind,'PREPARATION_REFUSED');assert.equal(f.reads,0);assert.equal(f.calls.some(x=>x.method==='POST'),false);
 }
});
test('wrong opt-in/commit/protected origin fails before transport',async t=>{
 for(const change of [c=>{c.optIn=false;},c=>{c.rootVerifiedCommit='b'.repeat(40);},c=>{c.binding.origin='http://127.0.0.1:3110';}]){
  const f=await fixture(t);change(f.config);assert.equal((await collect(f.config,f.deps)).kind,'PREPARATION_REFUSED');assert.equal(f.calls.length,0);
 }
});
test('malformed readback preserves acknowledged result without automatic resend',async t=>{
 const f=await fixture(t);f.malformedReadback=true;const out=await collect(f.config,f.deps);
 assert.equal(out.kind,'ACKNOWLEDGED_DURABLE');assert.equal(out.readback,'unverified');assert.equal(f.calls.filter(x=>x.method==='POST').length,1);
});

function approveWorker(f) {
 const path=join(f.root,'workers','worker');
 f.config.processApprovals=[{externalAgentId:worker,lane:'worker',approvedAccountingName:'agent-code',executable:{path:'/approved/bin/agent-code',device:'1',inode:'10'},marker:{kind:'cwd',path,device:'1',inode:'11'},log:{fd:1,path:join(path,'worker.jsonl'),device:'1',inode:'12'}}];
 const calls=[];
 f.deps.processRunner=async(exe,args)=>{
  calls.push([exe,args]);assert.equal(args.includes('124'),true,'only the validated selected receipt PID may be sampled');
  if(exe==='/bin/ps')return {exitCode:0,stdout:Buffer.from(' 124 Tue Dec  1 20:59:50 2026 agent-code\n')};
  const file=(fd,type,name,ino)=>`f${fd}\0t${type}\0D0x1\0i${ino}\0n${name}\0\n`;
  return {exitCode:0,stdout:Buffer.from(`p124\0\n${file('txt','REG','/approved/bin/agent-code',10)}${file('cwd','DIR',path,11)}${file('1','REG',join(path,'worker.jsonl'),12)}`)};
 };
 return calls;
}
test('only the validated selected launch PID enters the injected inspector; invalid newer row cannot redirect it',async t=>{
 const f=await fixture(t), calls=approveWorker(f);
 f.metadata.push({...f.metadata[1],pid:999,startedUTC:'invalid',observedAt:now+1});
 const out=await collect(f.config,f.deps);assert.equal(out.readback,'verified');
 assert.equal(f.stored.observations.find(a=>a.externalAgentId===worker).state,'working');assert.equal(calls.length,3);
});
test('source time before tool evidence is omitted without fabricating freshness or dropping parent graph',async t=>{
 const f=await fixture(t);await fs.utimes(join(f.root,'workers/worker/worker.jsonl'),new Date(launch-1000),new Date(launch-1000));
 const out=await collect(f.config,f.deps);assert.equal(out.readback,'verified');
 assert.deepEqual(f.stored.coverage,{complete:false,enrolledCount:2,observedCount:1});
 assert.equal(out.gaps.some(g=>g.externalAgentId===worker&&g.code==='SOURCE_TIME_UNQUALIFIED'),true);
});
test('receipt identity contradiction refuses before any POST',async t=>{
 const f=await fixture(t);f.receipts[1].receipt.value.pid=999;const out=await collect(f.config,f.deps);
 assert.equal(out.kind,'PREPARATION_REFUSED');assert.equal(out.code,'RECEIPT_BINDING_MISMATCH');assert.equal(f.calls.some(c=>c.method==='POST'),false);
});
test('acknowledged local-commit failure stays distinct and exact pending can replay on next invocation',async t=>{
 const f=await fixture(t);let fail=false;const original=f.deps.transport;
 f.deps.transport=Object.assign(async r=>{const result=await original(r);if(r.method==='POST')fail=true;return result;},{quiesce:()=>original.quiesce()});
 f.deps.ledgerIO={...fs,rename:async(a,b)=>{if(fail)throw Error('PRIVATE_RENAME_FAULT');return fs.rename(a,b);}};
 const a=await collect(f.config,f.deps);assert.equal(a.kind,'ACKNOWLEDGED_LOCAL_COMMIT_UNCONFIRMED');assert.equal(a.readback,'verified');
 const pending=JSON.parse(await fs.readFile(join(f.directory,'state.json'),'utf8')).pending.body;
 fail=false;f.rearm();f.deps.readSnapshot=async()=>assert.fail('must replay, not collect');
 const b=await collect(f.config,f.deps);assert.equal(b.kind,'ACKNOWLEDGED_DURABLE');assert.equal(b.replayed,true);
 assert.equal(f.calls.filter(c=>c.method==='POST').at(-1).body,pending);
});
test('repeated deliberate invocations preserve old attempt/receipt IDs and create no receipt sidecar',async t=>{
 const f=await fixture(t);await collect(f.config,f.deps);const a=JSON.parse(await fs.readFile(join(f.directory,'state.json'),'utf8'));
 f.rearm();const out=await collect(f.config,f.deps), b=JSON.parse(await fs.readFile(join(f.directory,'state.json'),'utf8'));
 assert.equal(out.kind,'ACKNOWLEDGED_DURABLE');assert.equal(b.committedSequence,1);assert.deepEqual(b.attempts,a.attempts);
 assert.deepEqual(await fs.readdir(f.directory),['state.json']);assert.equal(f.calls.filter(c=>c.method==='POST').length,2);
});

for(const [name,change] of [
 ['omitted-parent hierarchy',p=>{p.agents[0].reportsToExternalAgentId=worker;}],
 ['private agent field',p=>{p.agents[1].observerFence={secret:'PRIVATE'};}],
 ['private source field',p=>{p.source.projects=[{secret:'PRIVATE'}];}],
])test(`readback refuses ${name} without resending`,async t=>{
 const f=await fixture(t);f.metadata.splice(0,1);f.receipts.splice(0,1);f.changeProjection=change;
 const out=await collect(f.config,f.deps);assert.equal(out.kind,'ACKNOWLEDGED_DURABLE');assert.equal(out.readback,'unverified');
 assert.equal(f.calls.filter(c=>c.method==='POST').length,1);assert.doesNotMatch(JSON.stringify(out),/PRIVATE|secret/);
});

test('resumed pending cannot POST until verified file and parent directory durability succeed',async t=>{
 const f=await fixture(t);f.failAfterAccept=true;await collect(f.config,f.deps);
 const pending=await fs.readFile(join(f.directory,'state.json'),'utf8');f.failAfterAccept=false;f.rearm();
 let fail=false;const original=f.deps.transport;
 f.deps.transport=Object.assign(async r=>{const result=await original(r);if(r.path.endsWith('/status'))fail=true;return result;},{quiesce:()=>original.quiesce()});
 f.deps.readSnapshot=async()=>assert.fail('pending must not resample');
 f.deps.ledgerIO={...fs,open:async(path,flags,mode)=>{
  const h=await fs.open(path,flags,mode),isDir=(await h.stat()).isDirectory();
  return new Proxy(h,{get(target,key){if(key==='sync')return async()=>{if(isDir&&fail)throw Error('PRIVATE_FSYNC');return h.sync();};const v=Reflect.get(target,key);return typeof v==='function'?v.bind(target):v;}});
 }};
 const result=await collect(f.config,f.deps);assert.equal(result.kind,'PREPARATION_REFUSED');assert.equal(result.code,'STATE_DURABILITY_FAILED');
 assert.equal(f.calls.filter(c=>c.method==='POST').length,1);assert.equal(await fs.readFile(join(f.directory,'state.json'),'utf8'),pending);
});
for(const [name,change] of [
 ['epoch',s=>({...s,collectorEpoch:randomUUID()})],['capacity',s=>({...s,capacity:{state:'full'}})],
])test(`${name} admission refuses before new source sampling`,async t=>{
 const f=await fixture(t),original=f.deps.transport;
 f.deps.transport=Object.assign(async r=>{const response=await original(r);return r.path.endsWith('/status')?{...response,body:JSON.stringify(change(JSON.parse(response.body)))}:response;},{quiesce:()=>original.quiesce()});
 const out=await collect(f.config,f.deps);assert.equal(out.kind,'PREPARATION_REFUSED');assert.equal(f.reads,0);assert.equal(f.calls.some(c=>c.method==='POST'),false);
});

test('unsupported caller platform never invokes even an approved injected Darwin runner',async t=>{
 const f=await fixture(t),calls=approveWorker(f);f.deps.platform='linux';
 const out=await collect(f.config,f.deps);assert.equal(out.readback,'verified');assert.equal(calls.length,0);
 assert.equal(f.stored.observations.find(a=>a.externalAgentId===worker).state,'unknown');
});

test('outer client timeout cannot release ledger lock or final receipt before physical quiescence',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const f=await fixture(t),original=f.deps.transport;
 let entered,release;const started=new Promise(r=>{entered=r;}),closed=new Promise(r=>{release=r;});
 let physical,quiesceCalled=false,finished=false;
 const transport=async req=>{
  if(req.method!=='POST')return original(req);
  const response=await original(req);entered();physical=closed.then(()=>response);return physical;
 };
 transport.quiesce=async()=>{quiesceCalled=true;await physical;await original.quiesce();return {kind:'QUIESCENT'};};
 f.deps.transport=transport;
 const run=collect(f.config,f.deps).then(r=>{finished=true;return r;});
 t.after(async()=>{release();await run;});
 await started;t.mock.timers.tick(5000);
 for(let i=0;i<100&&!quiesceCalled&&!finished;i++)await new Promise(setImmediate);
 assert.equal(quiesceCalled,true,'coordinator must await the explicit physical cleanup handle');
 assert.equal(finished,false);assert.equal((await fs.stat(join(f.directory,'collector.lock'))).isFile(),true);
 release();const out=await run;assert.equal(out.kind,'OUTCOME_UNKNOWN');
 assert.deepEqual(await fs.readdir(f.directory),['state.json']);assert.equal(f.calls.filter(c=>c.method==='POST').length,1);
});

test('unconfirmed physical cleanup cannot become a benign final receipt and preserves prior ACK',async t=>{
 const f=await fixture(t);f.deps.transport.quiesce=async()=>{throw Error('PRIVATE_CLEANUP_DETAIL');};
 const out=await collect(f.config,f.deps);assert.equal(out.kind,'CLEANUP_UNCONFIRMED');assert.equal(out.sendOutcome,'ACKNOWLEDGED_DURABLE');
 assert.equal(out.transportCleanup,'unconfirmed');assert.equal(out.code,'TRANSPORT_CLEANUP_UNCONFIRMED');assert.doesNotMatch(JSON.stringify(out),/PRIVATE/);
 assert.equal(f.calls.filter(c=>c.method==='POST').length,1);
});

test('readback never promotes submitted unknown evidence to actual working',async t=>{
 const f=await fixture(t);f.changeProjection=p=>{p.agents[1].observation.state='working';p.agents[1].observation.reasonCode='task_tool_verified';};
 const out=await collect(f.config,f.deps);assert.equal(out.kind,'ACKNOWLEDGED_DURABLE');assert.equal(out.readback,'unverified');
 assert.equal(f.stored.observations[1].evidence.processIdentityMatched,false);assert.equal(f.calls.filter(c=>c.method==='POST').length,1);
});
test('readback rejects a changed reason that is not a documented honest downgrade',async t=>{
 const f=await fixture(t);f.changeProjection=p=>{p.agents[1].observation.reasonCode='task_tool_verified';};
 assert.equal((await collect(f.config,f.deps)).readback,'unverified');
});
test('readback accepts a legitimate aging downgrade without changing submitted evidence',async t=>{
 const f=await fixture(t);approveWorker(f);let clock=now;f.deps.now=()=>clock;
 const original=f.deps.transport;
 f.deps.transport=Object.assign(async r=>{const response=await original(r);if(r.method==='POST')clock=now+46000;return response;},{quiesce:()=>original.quiesce()});
 f.changeProjection=p=>{p.source.freshness='stale';for(const a of p.agents)if(a.observation){a.observation.state='unknown';a.observation.reasonCode='collector_stale';a.observation.freshness='stale';}};
 const out=await collect(f.config,f.deps);assert.equal(out.readback,'verified');assert.equal(f.stored.observations[1].state,'working');
 assert.equal(f.stored.observations[1].reasonCode,'task_tool_verified');
});

async function managerTailFixture(t){
 const f=await fixture(t),{readOfflineSnapshot}=await import('./offline-snapshot-reader.ts'),a=f.profile.agents[0],path=a.approvedAttemptPaths[0];
 const originalReceipt=await fs.readFile(join(f.root,path.workerReceiptPath),'utf8'),originalLog=await fs.readFile(join(f.root,path.logPath),'utf8');
 await fs.mkdir(join(f.root,'managers/runtime'),{recursive:true});
 path.receiptSource='manager-receipt';path.receiptPath='managers/runtime/receipt.json';path.logPath='managers/runtime/manager.jsonl';delete path.workerReceiptPath;
 const receiptPath=join(f.root,path.receiptPath),logPath=join(f.root,path.logPath),receipt=JSON.parse(originalReceipt);
 receipt.log=logPath;
 Object.assign(receipt,{startedUTC:stamp(launch-1000),resumedUTC:stamp(launch),resumed_session:session});await fs.writeFile(receiptPath,JSON.stringify(receipt));await fs.utimes(receiptPath,new Date(now-1000),new Date(now-1000));
 await fs.writeFile(logPath,'x'.repeat(9*1024*1024)+'\n'+originalLog+'\n');await fs.utimes(logPath,new Date(now-1000),new Date(now-1000));
 await fs.mkdir(join(f.root,'control'));await fs.writeFile(join(f.root,'control/workers.json'),JSON.stringify([f.receipts[1].receipt.value]));
 await fs.utimes(join(f.root,'control/workers.json'),new Date(now-1000),new Date(now-1000));
 await fs.utimes(join(f.root,'workers/worker/receipt.json'),new Date(now-1000),new Date(now-1000));
 f.config.profileJSON=JSON.stringify(f.profile);f.config.binding.profileDigest=sha(f.config.profileJSON);
 const pin=async relative=>{const s=await fs.lstat(join(f.root,relative));return{path:relative,device:String(s.dev),inode:String(s.ino)}};
 const anchor={externalAgentId:manager,lane:'manager',pid:123,launchAt:launch,sessionId:session,receipt:await pin(path.receiptPath),log:await pin(path.logPath)};
 f.config.managerTailAnchors=[anchor];
 f.deps.readSnapshot=async()=>(await readOfflineSnapshot({profileJSON:f.config.profileJSON,profileDigest:f.config.binding.profileDigest,enrollment:f.config.enrollment,now,managerTailAnchors:f.config.managerTailAnchors})).snapshot;
 // Fixed fixture runner proves a fully qualified process cannot turn prefix loss into Working.
 const cwd=join(f.root,'managers/runtime');f.config.processApprovals=[{externalAgentId:manager,lane:'manager',approvedAccountingName:'claude.exe',executable:{path:'/approved/claude.exe',device:'1',inode:'10'},marker:{kind:'cwd',path:cwd,device:'1',inode:'11'},log:{fd:1,path:logPath,device:'1',inode:'12'}}];
 f.deps.processRunner=async(exe,args)=>{assert.equal(args.includes('123'),true);if(exe==='/bin/ps')return{exitCode:0,stdout:Buffer.from('123 Tue Dec  1 20:59:50 2026 claude.exe\n')};const file=(fd,type,p,i)=>`f${fd}\0t${type}\0D0x1\0i${i}\0n${p}\0\n`;return{exitCode:0,stdout:Buffer.from(`p123\0\n${file('txt','REG','/approved/claude.exe',10)}${file('cwd','DIR',cwd,11)}${file('1','REG',logPath,12)}`)}};
 return{...f,anchor};
}
test('actual pinned-window reader loader/core/coordinator join persists fake ACK but never promotes prefix loss to Working',async t=>{
 const f=await managerTailFixture(t),out=await collect(f.config,f.deps);
 assert.equal(out.kind,'ACKNOWLEDGED_DURABLE',JSON.stringify(out));assert.equal(out.readback,'verified');assert.equal(out.observedCount,2);
 const batch=JSON.parse(f.calls.find(c=>c.method==='POST').body),m=batch.observations.find(n=>n.externalAgentId===manager);
 assert.equal(m.state,'unknown');assert.equal(m.reasonCode,'evidence_incomplete');assert.equal(m.evidence.coverage,'incomplete');assert.equal(m.evidence.processIdentityMatched,true);assert.equal(m.evidence.sessionBound,true);assert.equal(m.evidence.sourceObservedAt,now-2000);
 assert.deepEqual(batch.coverage,{complete:false,enrolledCount:2,observedCount:2});assert.equal(f.calls.filter(c=>c.method==='POST').length,1);assert.doesNotMatch(JSON.stringify(out),/SECRET|worker.jsonl|receipt.json/);
});
test('optional tail anchor getter/malformed/unknown/duplicate/worker bindings refuse before fake transport or ledger writes',async t=>{
 for(const mode of ['getter','malformed','unknown','duplicate','worker','arrayGetter']){
  const f=await managerTailFixture(t);let getters=0;
  if(mode==='getter')Object.defineProperty(f.config,'managerTailAnchors',{get(){getters++;return[f.anchor]}});
  if(mode==='malformed')f.config.managerTailAnchors=[{...f.anchor,pid:'123'}];
  if(mode==='unknown')f.config.managerTailAnchors=[{...f.anchor,externalAgentId:epoch}];
  if(mode==='duplicate')f.config.managerTailAnchors=[f.anchor,f.anchor];
  if(mode==='worker')f.config.managerTailAnchors=[{...f.anchor,externalAgentId:worker,lane:'worker'}];
  if(mode==='arrayGetter'){const list=[];Object.defineProperty(list,'0',{get(){getters++;return f.anchor},enumerable:true});f.config.managerTailAnchors=list;}
  const out=await collect(f.config,f.deps);assert.equal(out.kind,'PREPARATION_REFUSED',mode);assert.equal(getters,0,mode);assert.equal(f.calls.length,0,mode);assert.deepEqual(await fs.readdir(f.directory),[],mode);
 }
});
