import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import * as reader from './offline-snapshot-reader.ts';
const company='11111111-1111-4111-8111-111111111111',source='22222222-2222-4222-8222-222222222222',epoch='33333333-3333-4333-8333-333333333333';
const manager='44444444-4444-4444-8444-444444444444',worker='55555555-5555-4555-8555-555555555555',sid='66666666-6666-4666-8666-666666666666',old='77777777-7777-4777-8777-777777777777';
const now=1800000000000,launch=now-10000,stamp=n=>new Date(n).toISOString(),sha=s=>createHash('sha256').update(s).digest('hex');
const events=(session=sid,at=now-2000)=>[
 {type:'system',subtype:'init',session_id:session,model:'SECRET_MODEL'},
 {type:'assistant',session_id:session,message:{content:[{type:'tool_use',id:'read',name:'Read',input:{file_path:'/approved/source.ts',command:'SECRET_COMMAND'}}]}},
 {type:'user',session_id:session,timestamp:stamp(at),message:{content:[{type:'tool_result',tool_use_id:'read',is_error:false,content:'SECRET_CONTENT'}]}},
 {type:'result',session_id:session,subtype:'success',is_error:false,result:'SECRET_RESULT'},
];
async function fixture(t){
 const root=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'offline-reader-')));t.after(()=>fs.rm(root,{recursive:true,force:true}));
 for(const path of ['control','workers/code','managers/runtime'])await fs.mkdir(join(root,path),{recursive:true});
 const profile={profileVersion:1,adapter:'managed-pool-claude-jsonl-v1',binding:{companyId:company,sourceId:source,sourceKey:'fleet',collectorEpoch:epoch},approvedRoot:root,registryPath:'control/workers.json',agents:[
  {agentKey:'runtime-manager',externalAgentId:manager,reportsToAgentKey:null,roleKind:'manager',providerKind:'claude',approvedLaneAliases:['runtime-manager'],approvedAttemptPaths:[{lane:'runtime-manager',receiptSource:'manager-receipt',receiptPath:'managers/runtime/receipt.json',logPath:'managers/runtime/manager.jsonl'}]},
  {agentKey:'code',externalAgentId:worker,reportsToAgentKey:'runtime-manager',roleKind:'worker',providerKind:'codex',approvedLaneAliases:['code'],approvedAttemptPaths:[{lane:'code',receiptSource:'registry-row',receiptPath:null,workerReceiptPath:'workers/code/receipt.json',logPath:'workers/code/worker.jsonl'}]},
 ].map(a=>({...a,configuredModel:null,reportedModels:[],configuredBillingRoute:'unknown',taskTools:[],assignments:[]}))};
 const enrollment={...profile.binding,projects:[{sourceKey:'redmine',projectKey:'buildme'}],agents:profile.agents.map(a=>({agentKey:a.agentKey,externalAgentId:a.externalAgentId,reportsToExternalAgentId:a.reportsToAgentKey?manager:null,roleKind:a.roleKind,providerKind:a.providerKind}))};
 const registry=[{manager:'runtime',tier:'zai3',lane:'code',pid:123,task:join(root,'workers/code/TASK.md'),log:join(root,'workers/code/worker.jsonl'),startedUTC:stamp(launch),state:'launched-first-tool-pending'}];
 const receipts={worker:{...registry[0],credential:'SECRET_RECEIPT'},manager:{manager:'runtime',account:'SECRET_ACCOUNT',model_requested:'SECRET_MODEL',pid:100,startedUTC:stamp(launch-60000000),resumedUTC:stamp(launch),resumed_session:sid,log:join(root,'managers/runtime/manager.jsonl')}};
 const saveJSON=(path,obj)=>fs.writeFile(join(root,path),JSON.stringify(obj));
 const saveLog=async(path,rows)=>{await fs.writeFile(join(root,path),rows.map(JSON.stringify).join('\n')+'\n');await fs.utimes(join(root,path),new Date(now-1000),new Date(now-1000));};
 await saveJSON('control/workers.json',registry);await saveJSON('workers/code/receipt.json',receipts.worker);await saveJSON('managers/runtime/receipt.json',receipts.manager);
 await saveLog('workers/code/worker.jsonl',events());await saveLog('managers/runtime/manager.jsonl',events());
 const config=()=>{const profileJSON=JSON.stringify(profile);return {profileJSON,profileDigest:sha(profileJSON),enrollment,now};};
 return {root,profile,enrollment,registry,receipts,config,saveJSON,saveLog};
}
async function read(f,io){assert.equal(typeof reader.readOfflineSnapshot,'function','bounded offline loader required');return reader.readOfflineSnapshot(f.config(),{io});}
test('actual-shaped registry/worker and resumed-manager normalize only private whitelist facts',async t=>{
 const f=await fixture(t),out=await read(f);
 assert.equal(out.snapshot.metadata.length,2);
 const w=out.snapshot.metadata.find(r=>r.lane==='code'),m=out.snapshot.metadata.find(r=>r.lane==='runtime-manager');
 assert.equal(w.pid,123);assert.equal(w.startedUTC,stamp(launch));assert.equal(w.sessionId,sid);assert.equal(w.observedAt,now-1000);
 assert.equal(w.terminal.at,null);assert.equal(w.terminal.kind,'success');assert.deepEqual(w.toolNames,['Read']);
 assert.equal(m.startedUTC,stamp(launch-60000000));assert.equal(m.resumedUTC,stamp(launch));assert.equal(m.resumed_session,sid);assert.equal(m.sessionId,sid);
 assert.equal(out.snapshot.receipts.length,1);assert.equal(out.snapshot.receipts[0].receipt.value.log,join(f.root,'workers/code/worker.jsonl'));
 assert.doesNotMatch(JSON.stringify(out),/SECRET|credential|model_requested|command|content|account/);
});
test('missing or contradictory worker evidence leaves an explicit gap and preserves manager',async t=>{
 for(const mode of ['missing','mismatch']){
  const f=await fixture(t);if(mode==='missing')await fs.rm(join(f.root,'workers/code/receipt.json'));else{f.receipts.worker.pid=456;await f.saveJSON('workers/code/receipt.json',f.receipts.worker);}
  const out=await read(f);assert.equal(out.snapshot.metadata.length,1);assert.equal(out.snapshot.metadata[0].lane,'runtime-manager');
  assert.ok(out.diagnostics.some(d=>d.externalAgentId===worker));assert.equal(out.snapshot.receipts.length,0);
 }
});
test('oversized 9.2MiB log is stat-only and unclassified, never an expanded read',async t=>{
 const f=await fixture(t),path=join(f.root,'workers/code/worker.jsonl');await fs.truncate(path,9214768);await fs.utimes(path,new Date(now-1000),new Date(now-1000));
 const io={...fs,open:async(p,...args)=>{assert.notEqual(p,path,'oversized log must not open');return fs.open(p,...args);}};
 const out=await read(f,io),w=out.snapshot.metadata.find(r=>r.lane==='code');
 assert.equal(w.fileBytes,9214768);assert.equal(w.sessionId,null);assert.equal(w.latestInitWindowBytes,null);assert.deepEqual(w.toolNames,[]);
 assert.ok(out.diagnostics.some(d=>d.externalAgentId===worker&&d.code==='STREAM_LIMIT'));
});
test('latest unassociated init never inherits a prior current session or fabricated launch time',async t=>{
 const f=await fixture(t);await f.saveLog('workers/code/worker.jsonl',[...events(),...events(old,launch-1000)]);
 let out=await read(f);assert.equal(out.snapshot.metadata.find(r=>r.lane==='code').sessionId,null);
 assert.ok(out.diagnostics.some(d=>d.externalAgentId===worker&&d.code==='SESSION_UNBOUND'));
 f.registry[0].startedUTC='0';f.receipts.worker.startedUTC='0';await f.saveJSON('control/workers.json',f.registry);await f.saveJSON('workers/code/receipt.json',f.receipts.worker);
 out=await read(f);assert.equal(out.snapshot.metadata.some(r=>r.lane==='code'),false);
 assert.ok(out.diagnostics.some(d=>d.externalAgentId===worker&&d.code==='LAUNCH_UNVERIFIED'));
});
test('symlink/hardlink/access faults abort rather than appearing as good partial coverage',async t=>{
 for(const mode of ['symlink','hardlink','access']){
  const f=await fixture(t),path=join(f.root,'workers/code/receipt.json');
  if(mode==='symlink'){await fs.rename(path,path+'.real');await fs.symlink(path+'.real',path);}
  if(mode==='hardlink')await fs.link(path,path+'.other');
  const io=mode==='access'?{...fs,open:async(p,...args)=>{if(p===path)throw Object.assign(Error('PRIVATE'),{code:'EACCES'});return fs.open(p,...args);}}:undefined;
  await assert.rejects(()=>read(f,io),/UNSAFE_PATH|EVIDENCE_ACCESS_DENIED/);
 }
});

test('registry malformed input withholds workers but retains supported managers with a gap',async t=>{
 const f=await fixture(t);await fs.writeFile(join(f.root,'control/workers.json'),'{');
 const out=await read(f);assert.equal(out.snapshot.metadata.length,1);assert.equal(out.snapshot.metadata[0].lane,'runtime-manager');
 assert.ok(out.diagnostics.some(d=>d.code==='REGISTRY_EVIDENCE_INVALID'));
});
test('future log mtime is a gap, not a freshly invented observation or body read',async t=>{
 const f=await fixture(t),path=join(f.root,'workers/code/worker.jsonl');await fs.utimes(path,new Date(now+5000),new Date(now+5000));
 const out=await read(f,{...fs,open:async(p,...args)=>{assert.notEqual(p,path);return fs.open(p,...args);}});
 assert.equal(out.snapshot.metadata.some(r=>r.lane==='code'),false);assert.ok(out.diagnostics.some(d=>d.code==='FUTURE_OR_INVALID_MTIME'));
});
test('malformed error flags cannot supply the successful-result session association',async t=>{
 const f=await fixture(t),rows=events();rows[2].message.content[0].is_error='false';await f.saveLog('workers/code/worker.jsonl',rows);
 const out=await read(f);assert.equal(out.snapshot.metadata.find(r=>r.lane==='code').sessionId,null);
 assert.ok(out.diagnostics.some(d=>d.externalAgentId===worker&&d.code==='MALFORMED_ERROR_FLAG'));
});
test('nonexistent calendar launch cannot manufacture a validated attempt downstream',async t=>{
 const f=await fixture(t);f.registry[0].startedUTC='2026-02-30T00:00:00Z';f.receipts.worker.startedUTC=f.registry[0].startedUTC;
 await f.saveJSON('control/workers.json',f.registry);await f.saveJSON('workers/code/receipt.json',f.receipts.worker);
 const out=await read(f);assert.equal(out.snapshot.metadata.some(r=>r.lane==='code'),false);
 assert.ok(out.diagnostics.some(d=>d.externalAgentId===worker&&d.code==='LAUNCH_UNVERIFIED'));
});
test('an ancestor swapped to an outside regular tree is rejected before outside content read',async t=>{
 const f=await fixture(t),outside=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'reader-outside-')));t.after(()=>fs.rm(outside,{recursive:true,force:true}));
 await fs.mkdir(join(outside,'code'));await fs.writeFile(join(outside,'code/receipt.json'),'PRIVATE_OUTSIDE');
 let swapped=false,outsideOpens=0;
 const io={...fs,lstat:async p=>{
  if(p===join(f.root,'workers/code')&&!swapped){const before=await fs.lstat(p);swapped=true;await fs.rename(join(f.root,'workers'),join(f.root,'original-workers'));await fs.symlink(outside,join(f.root,'workers'));return before;}return fs.lstat(p);
 },open:async(p,...args)=>{if(swapped&&p.startsWith(join(f.root,'workers')))outsideOpens++;return fs.open(p,...args);}};
 await assert.rejects(()=>read(f,io),/UNSAFE_PATH/);assert.equal(outsideOpens,0);
});
test('group-writable ownership and unexpected injected faults abort, never become omission success',async t=>{
 const f=await fixture(t);await fs.chmod(join(f.root,'workers/code/receipt.json'),0o666);
 await assert.rejects(()=>read(f),/UNSAFE_PATH/);await fs.chmod(join(f.root,'workers/code/receipt.json'),0o644);
 await assert.rejects(()=>read(f,{...fs,open:async()=>{throw Error('PROGRAMMING_FAULT');}}),/PROGRAMMING_FAULT/);
});

test('receipt64KiB and registry8MiB caps are stat-only gaps, not larger reads',async t=>{
 for(const [relative,size] of [['workers/code/receipt.json',65537],['control/workers.json',8*1024*1024+1]]){
  const f=await fixture(t),path=join(f.root,relative);await fs.truncate(path,size);
  const out=await read(f,{...fs,open:async(p,...args)=>{assert.notEqual(p,path);return fs.open(p,...args);}});
  assert.equal(out.snapshot.metadata.some(r=>r.lane==='code'),false);assert.equal(out.snapshot.metadata.some(r=>r.lane==='runtime-manager'),true);
  assert.ok(out.diagnostics.some(d=>d.code.includes('EVIDENCE_LIMIT')));
 }
});
test('oversized line after latest init leaves session unbound, while a later valid init resets historical corruption',async t=>{
 const f=await fixture(t),path=join(f.root,'workers/code/worker.jsonl'),large=JSON.stringify({type:'assistant',padding:'x'.repeat(256*1024)});
 const save=async text=>{await fs.writeFile(path,text);await fs.utimes(path,new Date(now-1000),new Date(now-1000));};
 await save(events().map(JSON.stringify).join('\n')+'\n'+large+'\n');
 let out=await read(f);assert.equal(out.snapshot.metadata.find(r=>r.lane==='code').sessionId,null);assert.ok(out.diagnostics.some(d=>d.code==='STREAM_INCOMPLETE'));
 await save(large+'\n'+events().map(JSON.stringify).join('\n')+'\n');
 out=await read(f);assert.equal(out.snapshot.metadata.find(r=>r.lane==='code').sessionId,sid);assert.equal(out.diagnostics.some(d=>d.externalAgentId===worker&&d.code==='STREAM_INCOMPLETE'),false);
});

const tailAnchor=async f=>{const pin=async path=>{const s=await fs.lstat(join(f.root,path));return{path,device:String(s.dev),inode:String(s.ino)}};return{externalAgentId:manager,lane:'runtime-manager',pid:100,launchAt:launch,sessionId:sid,receipt:await pin('managers/runtime/receipt.json'),log:await pin('managers/runtime/manager.jsonl')}};
async function tailFixture(t,suffix){const f=await fixture(t),path=join(f.root,'managers/runtime/manager.jsonl');await fs.writeFile(path,'x'.repeat(9*1024*1024)+'\n'+suffix);await fs.utimes(path,new Date(now-1000),new Date(now-1000));return f;}
const tailText=()=>events().slice(0,3).map(JSON.stringify).join('\n')+'\n';
test('pinned manager suffix proves current init with bounded positional bytes and event clock, never whole-file freshness',async t=>{
 const f=await tailFixture(t,tailText()),anchor=await tailAnchor(f);let bytes=0;
 const io={...fs,open:async(p,...args)=>{const h=await fs.open(p,...args);if(p!==join(f.root,anchor.log.path))return h;return{stat:()=>h.stat(),close:()=>h.close(),read:async(...args)=>{const r=await h.read(...args);bytes+=r.bytesRead;return r;}}}};
 assert.equal(typeof reader.readPinnedManagerWindow,'function');
 const out=await reader.readPinnedManagerWindow({root:f.root,now,anchor},io);
 assert.equal(bytes<=8*1024*1024,true);assert.equal(out.prefixOmitted,true);assert.equal(out.sourceObservedAt,now-2000);assert.ok(out.text.startsWith('{'));assert.ok(out.fileBytes>8*1024*1024);
 const loaded=await reader.readOfflineSnapshot({...f.config(),managerTailAnchors:[anchor]});
 const m=loaded.snapshot.metadata.find(x=>x.lane==='runtime-manager');assert.equal(m.sessionId,sid);assert.equal(m.observedAt,now-2000);assert.ok(loaded.diagnostics.some(x=>x.code==='PREFIX_OMITTED'));assert.doesNotMatch(JSON.stringify(loaded),/SECRET/);
});
test('pinned manager tail rejects missing init, foreign init, truncated final record and oversized/malformed current lines',async t=>{
 for(const suffix of [events().slice(1,3).map(JSON.stringify).join('\n')+'\n',tailText()+JSON.stringify({type:'system',subtype:'init',session_id:old})+'\n',tailText()+'{"type":',tailText()+'{broken}\n',tailText()+JSON.stringify({padding:'y'.repeat(256*1024)})+'\n']){
  const f=await tailFixture(t,suffix);assert.equal(typeof reader.readPinnedManagerWindow,'function');const anchor=await tailAnchor(f);await assert.rejects(()=>reader.readPinnedManagerWindow({root:f.root,now,anchor}),/EVIDENCE_INVALID|EVIDENCE_LIMIT/);
 }
});

test('tail pin refuses receipt PID/SID drift, copied inode, getters and nonmanager anchors without invoking getters',async t=>{
 const f=await tailFixture(t,tailText()),anchor=await tailAnchor(f);
 for(const change of [{pid:101},{sessionId:old},{log:{...anchor.log,inode:'1'}}])await assert.rejects(()=>reader.readPinnedManagerWindow({root:f.root,now,anchor:{...anchor,...change}}),/RECEIPT_MISMATCH|EVIDENCE_CHANGED/);
 let getters=0;const bad={...anchor};Object.defineProperty(bad,'pid',{enumerable:true,get(){getters++;return 100}});
 await assert.rejects(()=>reader.readPinnedManagerWindow({root:f.root,now,anchor:bad}),/INVALID_TAIL_ANCHOR/);assert.equal(getters,0);
 const wrapped={...anchor};Object.defineProperty(wrapped,'externalAgentId',{enumerable:true,get(){getters++;return manager}});
 await assert.rejects(()=>reader.readOfflineSnapshot({...f.config(),managerTailAnchors:[wrapped]}),/INVALID_TAIL_ANCHOR/);assert.equal(getters,0);
});
test('tail detects moving file, inode swap, split UTF8 prefix, and missing event clock without fabricating time',async t=>{
 const f=await tailFixture(t,tailText()),anchor=await tailAnchor(f),path=join(f.root,anchor.log.path);
 let moved=false;const io={...fs,open:async(p,...args)=>{const h=await fs.open(p,...args);if(p!==path)return h;return{stat:()=>h.stat(),close:()=>h.close(),read:async(...args)=>{const r=await h.read(...args);if(!moved){moved=true;await fs.appendFile(path,'\n');}return r;}}}};
 await assert.rejects(()=>reader.readPinnedManagerWindow({root:f.root,now,anchor},io),/EVIDENCE_CHANGED/);
 const g=await tailFixture(t,JSON.stringify(events()[0])+'\n'),a=await tailAnchor(g);const out=await reader.readPinnedManagerWindow({root:g.root,now,anchor:a});assert.equal(out.sourceObservedAt,null);
 const mismatch=await tailAnchor(g);await fs.rename(join(g.root,mismatch.log.path),join(g.root,mismatch.log.path)+'.old');await fs.writeFile(join(g.root,mismatch.log.path),tailText());await assert.rejects(()=>reader.readPinnedManagerWindow({root:g.root,now,anchor:mismatch}),/EVIDENCE_CHANGED/);
});

test('split multibyte prefix is discarded before decoding; missing current init is never inferred from pinned SID',async t=>{
 const f=await fixture(t),path=join(f.root,'managers/runtime/manager.jsonl'),suffix=Buffer.from('\n'+tailText());let length=9*1024*1024;
 if((length+suffix.length-8*1024*1024)%2===0)length++;
 const prefix=Buffer.alloc(length);for(let i=0;i<length;i++)prefix[i]=i%2?0xa9:0xc3;
 await fs.writeFile(path,Buffer.concat([prefix,suffix]));await fs.utimes(path,new Date(now-1000),new Date(now-1000));
 const anchor=await tailAnchor(f),out=await reader.readPinnedManagerWindow({root:f.root,now,anchor});assert.equal(out.text.startsWith('{'),true);assert.equal(out.sourceObservedAt,now-2000);
});
test('pinned window cannot read a symlink/hardlink/group-writable log or mutate owner-selected pins after awaits',async t=>{
 for(const mode of ['symlink','hardlink','writable','pinMutation']){
  const f=await tailFixture(t,tailText()),anchor=await tailAnchor(f),path=join(f.root,anchor.log.path);
  if(mode==='symlink'){await fs.rename(path,path+'.old');await fs.symlink(path+'.old',path);}
  if(mode==='hardlink')await fs.link(path,path+'.other');
  if(mode==='writable')await fs.chmod(path,0o666);
  let io=fs;if(mode==='pinMutation'){const real=await fs.realpath(f.root);io={...fs,realpath:async p=>{anchor.pid=999;anchor.log.path='outside.jsonl';return p===f.root?real:fs.realpath(p);}};}
  if(mode==='pinMutation'){const out=await reader.readPinnedManagerWindow({root:f.root,now,anchor},io);assert.equal(out.anchor.pid,100);assert.equal(out.anchor.log.path,'managers/runtime/manager.jsonl');}
  else await assert.rejects(()=>reader.readPinnedManagerWindow({root:f.root,now,anchor},io),/UNSAFE_PATH/);
 }
});
