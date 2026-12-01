import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createObserverClient, validateObserverOrigin } from './client.ts';
const company = '11111111-1111-4111-8111-111111111111', source = '22222222-2222-4222-8222-222222222222';
const epoch = '33333333-3333-4333-8333-333333333333';
const scope = { origin: 'http://127.0.0.1:18881', companyId: company, sourceId: source };
const status = () => ({ origin:'external_observation', companyId:company, sourceId:source, collectorEpoch:epoch,
 lastSequence:null, capacity:{state:'available'} });
const response = (body, code=200) => ({ status:code, redirected:false, body:JSON.stringify(body) });
const setup = (respond = () => response(status())) => {
 const calls=[]; const auth={ opaque:'SECRET-never-output' };
 const client=createObserverClient(scope, auth, async request=>{ calls.push(request);return respond(request); });
 return {client,calls,auth};
};
test('only exact explicit numeric loopback origins are admitted before transport',()=>{
 assert.equal(validateObserverOrigin(scope.origin),scope.origin);
 assert.equal(validateObserverOrigin('http://[::1]:18881'),'http://[::1]:18881');
 for(const origin of ['http://localhost:18881','http://127.1:18881','http://2130706433:18881','http://127.0.0.1',
 'http://127.0.0.1:80','http://127.0.0.1:18881/','http://127.0.0.1:18881/api','https://evil.invalid:18881',
 'http://x:secret@127.0.0.1:18881','http://127.0.0.1:18881?x=1','http://127.0.0.1:18881#x',' http://127.0.0.1:18881'])
 assert.throws(()=>validateObserverOrigin(origin),{message:'INVALID_ORIGIN'});
});
test('fixed paths, opaque auth, bounded fake request and no caller-selected route',async()=>{
 const {client,calls,auth}=setup();await client.status();await client.source();await client.me();
 assert.deepEqual(calls.map(x=>x.path),[`/api/companies/${company}/org-observers/${source}/status`,`/api/companies/${company}/org-observers/${source}`,'/api/cli-auth/me']);
 assert.ok(calls.every(x=>x.origin===scope.origin&&x.auth===auth&&x.redirect==='error'&&x.proxy===false&&x.retries===0&&x.maxResponseBytes===524288&&x.timeoutMs===5000));
 assert.equal(client.request,undefined);assert.equal(client.enroll,undefined);
});
test('caller mutation cannot redirect a constructed client',async()=>{
 const input={...scope}; const calls=[];const c=createObserverClient(input,{},async x=>{calls.push(x);return response(status());});
 input.origin='http://evil.invalid';input.companyId='bad';await c.status();assert.equal(calls[0].origin,scope.origin);
});
test('only one POST per client invocation; the exact UTF8 body survives unchanged',async()=>{
 const body=' { "sequence": 0 }\n';const {client,calls}=setup(()=>response({accepted:true,replayed:false},201));
 await client.post(body);await assert.rejects(client.post(body),{message:'POST_ALREADY_ATTEMPTED'});
 assert.equal(calls.length,1);assert.equal(calls[0].body,body);assert.equal(calls[0].method,'POST');
});
for(const [code,expected] of [[401,'AUTH_REFUSED'],[403,'AUTH_REFUSED'],[409,'HTTP_409'],[413,'HTTP_413'],[202,'INVALID_RESPONSE'],[302,'REDIRECT_REFUSED']])
 test(`HTTP ${code} yields bounded diagnostic and no retry`,async()=>{
  const {client,calls}=setup(()=>({status:code,redirected:false,body:'SECRET response'}));
  await assert.rejects(client.post('{}'),{message:expected});assert.equal(calls.length,1);
  if(code===401||code===403){await assert.rejects(client.status(),{message:'AUTH_REFUSED'});assert.equal(calls.length,1);}
 });
test('redirect, oversized, malformed and thrown secret-bearing transport failures are sanitized',async()=>{
 for(const r of [{status:200,redirected:true,body:'{}'}, {status:200,redirected:false,body:'x'.repeat(524289)},
 {status:200,redirected:false,body:'not-json SECRET'}]){
  const {client,calls}=setup(()=>r);await assert.rejects(client.status(),e=>!e.message.includes('SECRET'));assert.equal(calls.length,1);
 }
 const {client}=setup(()=>{throw Error('SECRET credential');});await assert.rejects(client.status(),{message:'TRANSPORT_UNKNOWN'});
});
test('timeout is unknown, aborts fake callback signal and never retries',async()=>{
 const {client,calls}=setup(request=>new Promise((_,reject)=>request.signal.addEventListener('abort',()=>reject(Error('secret')))));
 // Inject deterministic deadline scheduler; no real timer sleeps.
 const callbacks=[];const c=createObserverClient(scope,{},async r=>{calls.push(r);return new Promise(()=>{});},
 {setDeadline:fn=>{callbacks.push(fn);return()=>{};}});
 const pending=c.status();await Promise.resolve();callbacks[0]();await assert.rejects(pending,{message:'TRANSPORT_UNKNOWN'});assert.equal(calls.length,1);assert.equal(calls[0].signal.aborted,true);
});
test('invalid UUID scopes and non-callable transport are rejected without side effects',()=>{
 assert.throws(()=>createObserverClient({...scope,sourceId:'../enroll'}, {},async()=>response({})),{message:'INVALID_SCOPE'});
 assert.throws(()=>createObserverClient(scope,{},undefined),{message:'TRANSPORT_REQUIRED'});
});
test('deadline expiring before callback admission never invokes transport',async()=>{
 let calls=0;const c=createObserverClient(scope,{},async()=>{calls++;return response(status());},{setDeadline:fn=>{fn();return()=>{};}});
 await assert.rejects(c.status(),{message:'TRANSPORT_UNKNOWN'});assert.equal(calls,0);
});
