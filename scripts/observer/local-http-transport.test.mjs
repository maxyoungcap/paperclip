import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createLocalObserverTransport} from './local-http-transport.ts';
const companyId='11111111-1111-4111-8111-111111111111',sourceId='22222222-2222-4222-8222-222222222222';
const config=()=>({enabled:true,origin:'http://127.0.0.1:18881',companyId,sourceId});
const input=(changes={})=>({origin:config().origin,path:`/api/companies/${companyId}/org-observers/${sourceId}/batches`,method:'POST',body:' {"sequence":0}\n',auth:{opaque:'PRIVATE'},redirect:'error',proxy:false,retries:0,maxResponseBytes:524288,timeoutMs:5000,signal:new AbortController().signal,...changes});
class Owned extends EventEmitter{
 closed=false;destroyed=false;destroyCalls=0;endCalls=0;body=undefined;
 destroy(){this.destroyCalls++;this.destroyed=true;this.closed=true;this.emit('close');return this;}
 end(body){this.endCalls++;this.body=body;return this;}
}
function harness(options={}){
 const calls=[],requests=[],responses=[],auth=[],cfg={...config(),...options.config};
 const transport=createLocalObserverTransport(cfg,{authHeaders:handle=>{auth.push(handle);return options.headers??{authorization:'Bearer PRIVATE',origin:cfg.origin};},request:(protocol,opts,receive)=>{
  const request=new Owned();if(options.cleanupFailure)request.destroy=function(){this.destroyCalls++;this.destroyed=true;return this;};if(options.throwDestroy)request.destroy=function(){this.destroyCalls++;throw Error('PRIVATE-destroy');};requests.push(request);calls.push({protocol,opts});
  const response=Object.assign(new Owned(),{statusCode:options.status??201,headers:options.responseHeaders??{'content-type':'application/json'}});if(options.responseCleanupFailure)response.destroy=function(){this.destroyCalls++;this.destroyed=true;return this;};responses.push(response);
  queueMicrotask(()=>{if(request.destroyed||options.noResponse)return;receive(response);queueMicrotask(()=>{
   if(options.error){request.emit('error',Error('PRIVATE-error'));return;}
   if(options.hang)return;if(options.prematureClose){response.destroy();return;}
   for(const b of options.chunks??[Buffer.from('{"accepted":true}')]){if(response.destroyed)break;response.emit('data',b);}
   if(!response.destroyed)response.emit('end');
  });});return request;
 }});
 return{transport,calls,requests,responses,auth};
}
test('factory requires explicit opt-in, exact scope and excludes all protected ports before request/auth',()=>{
 for(const change of [{enabled:false},{origin:'http://localhost:18881'},{sourceId:'../enroll'},...['3100','3110','54329','54339','13110'].map(p=>({origin:`http://127.0.0.1:${p}`}))]){
  assert.throws(()=>createLocalObserverTransport({...config(),...change},{authHeaders:()=>assert.fail('no auth'),request:()=>assert.fail('no request')}));
 }
});
test('exact pinned batches request sends original UTF8 bytes and excludes global/proxy agents',async()=>{
 const h=harness();const request=input(),result=await h.transport(request);assert.equal(result.status,201);assert.equal(result.body,'{"accepted":true}');assert.equal(result.redirected,false);
 assert.equal(h.calls.length,1);const {protocol,opts}=h.calls[0];assert.equal(protocol,'http:');assert.equal(opts.hostname,'127.0.0.1');assert.equal(opts.port,18881);assert.equal(opts.path,request.path);assert.equal(opts.method,'POST');
 assert.equal(opts.agent.options.keepAlive,false);assert.deepEqual(opts.agent.options.proxyEnv,{});assert.equal(opts.rejectUnauthorized,true);assert.equal(opts.maxHeaderSize,16384);
 assert.equal(opts.headers.host,'127.0.0.1:18881');assert.equal(opts.headers['accept-encoding'],'identity');assert.equal(opts.headers['content-length'],Buffer.byteLength(request.body));assert.equal(h.requests[0].body,request.body);assert.equal(h.auth[0],request.auth);
 for(const o of [...h.requests,...h.responses]){assert.equal(o.destroyed,true);assert.equal(o.listenerCount('data'),0);assert.equal(o.listenerCount('error'),0);}
});
test('scope mutation and hostile method/path/options cannot redirect or create enrollment',async()=>{
 const h=harness();for(const changes of [{origin:'http://127.0.0.1:18882'},{path:'/api/companies/x/org-observers/enroll'},{path:input().path+'?a=1'},{method:'DELETE'},{proxy:true},{redirect:'follow'},{retries:1},{timeoutMs:6000},{maxResponseBytes:999999}])
  await assert.rejects(h.transport(input(changes)),{message:'TRANSPORT_REQUEST_REFUSED'});
 assert.equal(h.calls.length,0);assert.equal(h.auth.length,0);
});
test('only four approved method/path pairs can be requested and GET never carries a body',async()=>{
 for(const path of ['/api/cli-auth/me',`/api/companies/${companyId}/org-observers/${sourceId}/status`,`/api/companies/${companyId}/org-observers/${sourceId}`]){
  const h=harness({status:200});await h.transport(input({method:'GET',path,body:undefined}));assert.equal(h.requests[0].body,undefined);assert.equal(h.calls[0].opts.headers['content-length'],undefined);
 }
 const h=harness();await assert.rejects(h.transport(input({method:'GET'})),{message:'TRANSPORT_REQUEST_REFUSED'});assert.equal(h.calls.length,0);
});
test('caller auth does not permit arbitrary Host/proxy/TLS/header injection',async()=>{
 for(const headers of [{host:'evil.invalid'},{authorization:'Bearer\r\nPRIVATE'},{origin:'http://evil.invalid'},{'proxy-authorization':'PRIVATE'},{cookie:'x'.repeat(8193)}]){
  const h=harness({headers});await assert.rejects(h.transport(input()),{message:'AUTH_CONTEXT_UNSUPPORTED'});assert.equal(h.calls.length,0);
 }
});
test('redirects are never followed and error bodies are not read or returned',async()=>{
 for(const status of [301,302,307,308,400,401,403,409,413,429,503]){
  const h=harness({status,chunks:[Buffer.from('PRIVATE body')]});const r=await h.transport(input());assert.equal(h.calls.length,1);assert.equal(r.status,status);assert.equal(r.body,'');assert.equal(r.redirected,status>=300&&status<400);assert.equal(h.responses[0].listenerCount('data'),0);
 }
});
test('streaming response cap aborts during capture, and declared oversize aborts before data',async()=>{
 for(const options of [{chunks:[Buffer.alloc(524288,65),Buffer.from('x')]},{responseHeaders:{'content-type':'application/json','content-length':'524289'},chunks:[Buffer.from('PRIVATE')]}]){
  const h=harness(options);await assert.rejects(h.transport(input()),{message:'TRANSPORT_RESPONSE_LIMIT'});assert.equal(h.calls.length,1);assert.equal(h.requests[0].destroyed,true);assert.equal(h.responses[0].destroyed,true);
 }
});
test('unsupported compression, wrong content type and malformed UTF8 refuse without decompression',async()=>{
 for(const options of [{responseHeaders:{'content-type':'application/json','content-encoding':'gzip'}},{responseHeaders:{'content-type':'text/html'}},{chunks:[Buffer.from([0xff])]}]){
  const h=harness(options);await assert.rejects(h.transport(input()),{message:'TRANSPORT_RESPONSE_INVALID'});assert.equal(h.requests[0].destroyed,true);
 }
});
test('request/response failures are controlled and expose no caller secrets',async()=>{
 const h=harness({error:true});await assert.rejects(h.transport(input()),{message:'TRANSPORT_IO_FAILED'});assert.equal(h.calls.length,1);assert.equal(h.requests[0].destroyed,true);
});
test('already aborted input sends no request or auth resolution',async()=>{
 const h=harness(),controller=new AbortController();controller.abort();await assert.rejects(h.transport(input({signal:controller.signal})),{message:'TRANSPORT_ABORTED'});assert.equal(h.calls.length,0);assert.equal(h.auth.length,0);
});
test('whole deadline includes hanging headers/body and destroys only owned resources',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});const h=harness({hang:true});const p=h.transport(input());const check=assert.rejects(p,{message:'TRANSPORT_TIMEOUT'});
 await Promise.resolve();await Promise.resolve();t.mock.timers.tick(5000);await check;
 assert.equal(h.requests[0].destroyed,true);assert.equal(h.responses[0].destroyed,true);assert.equal(h.calls.length,1);
});
test('later abort cleans up request/response and never retries',async()=>{
 const h=harness({hang:true}),controller=new AbortController();const p=h.transport(input({signal:controller.signal}));const check=assert.rejects(p,{message:'TRANSPORT_ABORTED'});await Promise.resolve();await Promise.resolve();controller.abort();await check;assert.equal(h.requests[0].destroyed,true);assert.equal(h.responses[0].destroyed,true);assert.equal(h.calls.length,1);
});
test('oversized or invalid UTF8 body is rejected before authorization or request',async()=>{
 for(const body of ['x'.repeat(262145),'\ud800']){const h=harness();await assert.rejects(h.transport(input({body})),{message:'TRANSPORT_REQUEST_REFUSED'});assert.equal(h.auth.length,0);assert.equal(h.calls.length,0);}
});

test('HTTPS IPv6 pins literal host/family/TLS and ignores all environment proxy settings',async()=>{
 const names=['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','NODE_USE_ENV_PROXY','NODE_TLS_REJECT_UNAUTHORIZED'];const saved=names.map(n=>[n,process.env[n]]);
 try{
  for(const n of names)process.env[n]=n==='NODE_USE_ENV_PROXY'?'1':n==='NODE_TLS_REJECT_UNAUTHORIZED'?'0':'http://forbidden.invalid:8999';
  const origin='https://[::1]:18881';const h=harness({config:{origin}});await h.transport(input({origin}));const {protocol,opts}=h.calls[0];
  assert.equal(protocol,'https:');assert.equal(opts.hostname,'::1');assert.equal(opts.family,6);assert.equal(opts.rejectUnauthorized,true);assert.equal(opts.agent.options.rejectUnauthorized,true);assert.deepEqual(opts.agent.options.proxyEnv,{});assert.equal(opts.headers.host,'[::1]:18881');
  let denied=false;opts.lookup('forbidden.invalid',{},error=>{denied=!!error;});assert.equal(denied,true);assert.equal(h.calls.length,1);
 }finally{for(const[n,v]of saved)if(v===undefined)delete process.env[n];else process.env[n]=v;}
});
test('unclosed owned request makes even valid response fail cleanup rather than report success',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});const h=harness({cleanupFailure:true});const p=h.transport(input());const check=assert.rejects(p,{message:'TRANSPORT_CLEANUP_FAILED'});
 for(let i=0;i<5;i++)await Promise.resolve();t.mock.timers.tick(500);await check;assert.equal(h.requests[0].destroyed,true);assert.equal(h.calls.length,1);assert.equal(h.requests[0].listenerCount('error'),0);
});
test('connection/header wait has the same total deadline with no response object',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});const h=harness({noResponse:true});const p=h.transport(input());const check=assert.rejects(p,{message:'TRANSPORT_TIMEOUT'});
 await Promise.resolve();t.mock.timers.tick(5000);await check;assert.equal(h.requests[0].destroyed,true);assert.equal(h.calls.length,1);
});
test('body length mismatch never becomes a successful acknowledgement',async()=>{
 const h=harness({responseHeaders:{'content-type':'application/json','content-length':'999'}});await assert.rejects(h.transport(input()),{message:'TRANSPORT_RESPONSE_INVALID'});assert.equal(h.requests[0].destroyed,true);
});

test('premature response close is IO failure without successful body or unbounded wait',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});const h=harness({prematureClose:true});const p=h.transport(input());const check=assert.rejects(p,{message:'TRANSPORT_IO_FAILED'});
 for(let i=0;i<5;i++)await Promise.resolve();t.mock.timers.tick(5000);await check;assert.equal(h.calls.length,1);
});
test('one failed destroy cannot bypass waiting for other owned resource cleanup',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});const h=harness({throwDestroy:true,responseCleanupFailure:true});let settled=false;
 const p=h.transport(input()).finally(()=>{settled=true;});const check=assert.rejects(p,{message:'TRANSPORT_CLEANUP_FAILED'});
 for(let i=0;i<12;i++)await Promise.resolve();assert.equal(settled,false,'other response cleanup is still pending');
 t.mock.timers.tick(500);await check;assert.equal(h.calls.length,1);
});
test('unsafe Node HTTP debug/keylog configuration refuses before auth or request',()=>{
 for(const [name,value]of [['NODE_DEBUG','http'],['NODE_DEBUG_NATIVE','tls'],['NODE_OPTIONS','--tls-keylog=/private/no-write']]){
  const previous=process.env[name];try{process.env[name]=value;assert.throws(()=>createLocalObserverTransport(config(),{authHeaders:()=>assert.fail('no auth'),request:()=>assert.fail('no request')}),{message:'TRANSPORT_DIAGNOSTICS_REFUSED'});}finally{if(previous===undefined)delete process.env[name];else process.env[name]=previous;}
 }
});
test('quiescence retains actual private ledger lock after outer client timeout until owned close',async t=>{
 const {createObserverClient}=await import('./client.ts');
 const {withObserverLedger}=await import('./ledger.ts');
 const fs=await import('node:fs/promises');const {tmpdir}=await import('node:os');const {join}=await import('node:path');
 const directory=await fs.realpath(await fs.mkdtemp(join(tmpdir(),'http-ledger-quiescence-')));await fs.chmod(directory,0o700);t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 const collectorEpoch='33333333-3333-4333-8333-333333333333';
 const binding={...config(),sourceKey:'fixture',collectorEpoch,profileDigest:'a'.repeat(64)};delete binding.enabled;
 const status={origin:'external_observation',companyId,sourceId,collectorEpoch,lastSequence:null,capacity:{state:'available'}};
 const body=JSON.stringify({schemaVersion:1,companyId,sourceId,collectorEpoch,sequence:0,collectedAt:1800000000000,coverage:{complete:false,enrolledCount:1,observedCount:0},observations:[]});
 let started;const requestStarted=new Promise(resolve=>{started=resolve;});
 t.mock.timers.enable({apis:['setTimeout']});let request,response,exited=false;
 const transport=createLocalObserverTransport(config(),{authHeaders:()=>({}),request:(_scheme,_opts,receive)=>{
  request=new Owned();request.destroy=function(){this.destroyed=true;setTimeout(()=>{this.closed=true;this.emit('close');},250);return this;};
  response=Object.assign(new Owned(),{statusCode:200,headers:{'content-type':'application/json'}});
  queueMicrotask(()=>{receive(response);started();});return request;
 }});
 const client=createObserverClient(config(),{},transport);
 // Same finally ordering required by collect-once inside its ledger callback.
 const callback=withObserverLedger(directory,binding,async ledger=>{
  await ledger.prepare(status,body,[]);
  try{assert.equal((await ledger.send(status,client.post)).kind,'OUTCOME_UNKNOWN');}
  finally{await transport.quiesce();exited=true;}
 });
 await requestStarted;for(let i=0;i<6;i++)await Promise.resolve();t.mock.timers.tick(5000);
 for(let i=0;i<10;i++)await Promise.resolve();assert.equal(exited,false);assert.equal(request.closed,false);assert.equal((await fs.lstat(join(directory,'collector.lock'))).isFile(),true);
 t.mock.timers.tick(249);for(let i=0;i<4;i++)await Promise.resolve();assert.equal(exited,false);
 t.mock.timers.tick(1);await callback;assert.equal(exited,true);assert.equal(request.closed,true);assert.equal(response.closed,true);await assert.rejects(fs.lstat(join(directory,'collector.lock')),{code:'ENOENT'});
 assert.deepEqual(await transport.quiesce(),{kind:'QUIESCENT'});
 await assert.rejects(transport(input()),{message:'TRANSPORT_CLOSED'});
});
test('quiescence refuses unconfirmed cleanup after its bounded wait without sending anything new',async t=>{
 const {createObserverClient}=await import('./client.ts');t.mock.timers.enable({apis:['setTimeout']});const h=harness({hang:true,cleanupFailure:true});const client=createObserverClient(config(),{},h.transport);
 const result=assert.rejects(client.status(),{message:'TRANSPORT_UNKNOWN'});
 for(let i=0;i<6;i++)await Promise.resolve();t.mock.timers.tick(5000);await result;
 let completed=false;const drain=assert.rejects(h.transport.quiesce(),{message:'TRANSPORT_CLEANUP_UNCONFIRMED'}).then(()=>{completed=true;});
 for(let i=0;i<4;i++)await Promise.resolve();assert.equal(completed,false);t.mock.timers.tick(500);await drain;
 assert.equal(h.calls.length,1);await assert.rejects(h.transport(input()),{message:'TRANSPORT_CLOSED'});
});
