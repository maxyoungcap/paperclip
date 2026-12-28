import { debuglog } from 'node:util';
import { Agent as HttpAgent, request as httpRequest, type ClientRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { validateObserverOrigin, type ObserverFixtureRequest, type ObserverFixtureResponse, type ObserverFixtureTransport } from './client.ts';

/** Explicitly constructed adapter only. Import/factory construction does not send.
 * The root-approved authentication resolver supplies EXISTING credentials; this
 * module never discovers, refreshes, logs or persists them. No CLI/default run.
 */
export interface LocalObserverTransportConfig { enabled: true; origin: string; companyId: string; sourceId: string }
export interface LocalObserverTransportDependencies {
  authHeaders(handle: unknown): Record<string, string>;
  /** Test seam only; production omission uses fixed Node http/https functions. */
  request?: (protocol: 'http:' | 'https:', options: RequestOptions & { rejectUnauthorized: true }, onResponse: (response: IncomingMessage) => void) => ClientRequest;
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const protectedPorts = new Set([3100,3110,54329,54339,13110]);
function fail(code: string): never { throw Error(code); }
function plain(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).every(k=>typeof k==='string' && Object.getOwnPropertyDescriptor(value,k)?.enumerable===true
      && Object.hasOwn(Object.getOwnPropertyDescriptor(value,k)!,'value'));
}
function rejectUnsafeDiagnostics() {
  // Node HTTP debug can print header options; TLS key logging persists session
  // material outside this module. Refuse, never silently alter global settings.
  if(process.env.NODE_DEBUG||process.env.NODE_DEBUG_NATIVE
    ||process.execArgv.some(v=>v.startsWith('--tls-keylog'))
    ||/(?:^|\s)--tls-keylog(?:=|\s|$)/.test(process.env.NODE_OPTIONS??'')
    ||['http','https','net','tls'].some(name=>debuglog(name).enabled))fail('TRANSPORT_DIAGNOSTICS_REFUSED');
}
export type LocalObserverTransport = ObserverFixtureTransport & {
  /** Seal against new calls, then wait for every underlying owned cleanup.
   * Must complete INSIDE the caller's ledger callback before releasing its lock. */
  quiesce(): Promise<{kind:'QUIESCENT'}>;
};
export function createLocalObserverTransport(config: LocalObserverTransportConfig, dependencies: LocalObserverTransportDependencies): LocalObserverTransport {
  rejectUnsafeDiagnostics();
  if(!plain(config)||Object.keys(config).length!==4||config.enabled!==true||!uuid.test(config.companyId)||!uuid.test(config.sourceId))fail('TRANSPORT_CONFIG_REFUSED');
  const origin=validateObserverOrigin(config.origin), {companyId,sourceId}=config;
  const match=/^(https?):\/\/(127\.0\.0\.1|\[::1\]):([0-9]+)$/.exec(origin)!;
  const protocol=match[1]==='https'?'https:':'http:',hostname=match[2]==='[::1]'?'::1':'127.0.0.1',port=Number(match[3]);
  if(protectedPorts.has(port))fail('TRANSPORT_CONFIG_REFUSED');
  if(typeof dependencies?.authHeaders!=='function'||dependencies.request!==undefined&&typeof dependencies.request!=='function')fail('TRANSPORT_CONFIG_REFUSED');
  const authenticate=dependencies.authHeaders;
  const makeRequest=dependencies.request??((scheme,options,cb)=>scheme==='https:'?httpsRequest(options,cb):httpRequest(options,cb));
  const base=`/api/companies/${companyId}/org-observers/${sourceId}`;
  const reads=new Set(['/api/cli-auth/me',`${base}/status`,base]);
  const perform=async (input: ObserverFixtureRequest): Promise<ObserverFixtureResponse>=>{
    rejectUnsafeDiagnostics();
    const allowed=new Set(['origin','path','method','body','auth','redirect','proxy','retries','maxResponseBytes','timeoutMs','signal']);
    if(!plain(input)||Object.keys(input).some(k=>!allowed.has(k))||input.origin!==origin
      ||!(input.method==='GET'&&reads.has(input.path)&&input.body===undefined
        ||input.method==='POST'&&input.path===`${base}/batches`&&typeof input.body==='string'
          &&Buffer.byteLength(input.body,'utf8')<=262144&&Buffer.from(input.body,'utf8').toString('utf8')===input.body)
      ||input.redirect!=='error'||input.proxy!==false||input.retries!==0||input.maxResponseBytes!==524288||input.timeoutMs!==5000
      ||!(input.signal instanceof AbortSignal))fail('TRANSPORT_REQUEST_REFUSED');
    if(input.signal.aborted)fail('TRANSPORT_ABORTED');
    // Capture primitives before invoking caller-owned auth or awaiting events.
    const method=input.method, path=input.path, body=input.body, signal=input.signal;
    let supplied: Record<string,string>;
    try {supplied=authenticate(input.auth);}catch{return fail('AUTH_CONTEXT_UNSUPPORTED');}
    if(!plain(supplied))fail('AUTH_CONTEXT_UNSUPPORTED');
    const headers: Record<string,string|number>={host:`${match[2]}:${port}`,accept:'application/json','accept-encoding':'identity',connection:'close'};
    let headerBytes=0;
    for(const [key,value]of Object.entries(supplied)){
      if(!['authorization','cookie','origin','x-csrf-token','x-xsrf-token'].includes(key)||typeof value!=='string'
        ||/[\x00-\x1f\x7f]/.test(value)||Buffer.byteLength(value)>8192||key==='origin'&&value!==origin)fail('AUTH_CONTEXT_UNSUPPORTED');
      headerBytes+=Buffer.byteLength(key)+Buffer.byteLength(value);headers[key]=value;
    }
    if(headerBytes>16384)fail('AUTH_CONTEXT_UNSUPPORTED');
    if(signal.aborted)fail('TRANSPORT_ABORTED');
    if(method==='POST'){headers['content-type']='application/json';headers['content-length']=Buffer.byteLength(body!,'utf8');}
    // Do not use globalAgent/agent:false: agent:false constructs via the global
    // agent's constructor. Own an explicit nonproxy agent with an EMPTY proxyEnv.
    // Node's Agent only derives proxy routing from its explicit proxyEnv option.
    const agentOptions={keepAlive:false,maxSockets:1,proxyEnv:Object.freeze({}),rejectUnauthorized:true};
    const agent=protocol==='https:'?new HttpsAgent(agentOptions):new HttpAgent(agentOptions);
    return new Promise<ObserverFixtureResponse>((resolve,reject)=>{
      let req: ClientRequest|undefined,res: IncomingMessage|undefined,finishing=false;
      let timer: ReturnType<typeof setTimeout>|undefined;
      const listeners:Array<{object:ClientRequest|IncomingMessage;event:string;fn:(...args:any[])=>void}>=[];
      const on=(object:ClientRequest|IncomingMessage,event:string,fn:(...args:any[])=>void)=>{object.on(event,fn);listeners.push({object,event,fn});};
      const closeOwned=(object:ClientRequest|IncomingMessage)=>new Promise<void>((done,refuse)=>{
        if(object.closed)return done();
        let settled=false;
        const complete=(error?:Error)=>{if(settled)return;settled=true;clearTimeout(deadline);object.off('close',closed);error?refuse(error):done();};
        const closed=()=>complete();
        const deadline=setTimeout(()=>complete(Error('TRANSPORT_CLEANUP_FAILED')),500);
        object.once('close',closed);
        try{object.destroy();if(object.closed)complete();}catch{complete(Error('TRANSPORT_CLEANUP_FAILED'));}
      });
      const finish=async(code?:string,value?:ObserverFixtureResponse)=>{
        if(finishing)return;finishing=true;
        if(timer!==undefined)clearTimeout(timer);signal.removeEventListener('abort',aborted);
        // Keep controlled error listeners until close; destroy can emit an async
        // socket-hangup error. No arbitrary error payload is retained or logged.
        try{
          const closing=[...(req?[closeOwned(req)]:[]),...(res?[closeOwned(res)]:[])];
          let agentFailed=false;try{agent.destroy();}catch{agentFailed=true;}
          const closed=await Promise.allSettled(closing);
          if(agentFailed||closed.some(result=>result.status==='rejected'))code='TRANSPORT_CLEANUP_FAILED';
        }catch{code='TRANSPORT_CLEANUP_FAILED';}
        finally{for(const {object,event,fn}of listeners)object.off(event,fn);}
        if(code)reject(Error(code));else if(value)resolve(value);else reject(Error('TRANSPORT_IO_FAILED'));
      };
      const aborted=()=>{void finish('TRANSPORT_ABORTED');};
      const receive=(response:IncomingMessage)=>{
        res=response;
        // A trusted Node callback occurs asynchronously. Deferral also makes a
        // synchronous fixture callback wait until its request is registered.
        queueMicrotask(()=>{
          if(finishing){response.destroy();return;}
          on(response,'error',()=>{void finish('TRANSPORT_IO_FAILED');});
          on(response,'aborted',()=>{void finish('TRANSPORT_IO_FAILED');});
          on(response,'close',()=>{if(!finishing)void finish('TRANSPORT_IO_FAILED');});
          const status=response.statusCode;
          if(typeof status!=='number'||!Number.isInteger(status)||status<100||status>599){void finish('TRANSPORT_RESPONSE_INVALID');return;}
          if(status!==200&&status!==201){void finish(undefined,{status,redirected:status>=300&&status<400,body:''});return;}
          const encoding=response.headers['content-encoding'],type=response.headers['content-type'],length=response.headers['content-length'];
          if(encoding!==undefined&&encoding!=='identity'||typeof type!=='string'||!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type)){
            void finish('TRANSPORT_RESPONSE_INVALID');return;
          }
          if(length!==undefined&&(typeof length!=='string'||!/^\d{1,10}$/.test(length))){void finish('TRANSPORT_RESPONSE_INVALID');return;}
          if(length!==undefined&&Number(length)>524288){void finish('TRANSPORT_RESPONSE_LIMIT');return;}
          let total=0;const chunks:Buffer[]=[];
          on(response,'data',(chunk:unknown)=>{
            if(finishing)return;
            if(!(chunk instanceof Uint8Array)){void finish('TRANSPORT_RESPONSE_INVALID');return;}
            total+=chunk.byteLength;
            if(total>524288){void finish('TRANSPORT_RESPONSE_LIMIT');return;}
            chunks.push(Buffer.from(chunk));
          });
          on(response,'end',()=>{
            if(finishing)return;
            if(length!==undefined&&Number(length)!==total){void finish('TRANSPORT_RESPONSE_INVALID');return;}
            let text:string;try{text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,total));}
            catch{void finish('TRANSPORT_RESPONSE_INVALID');return;}
            void finish(undefined,{status,redirected:false,body:text});
          });
        });
      };
      signal.addEventListener('abort',aborted,{once:true});
      timer=setTimeout(()=>{void finish('TRANSPORT_TIMEOUT');},5000);
      const options:RequestOptions&{rejectUnauthorized:true}={protocol,hostname,port,path,method,headers,agent,
        family:hostname==='::1'?6:4,maxHeaderSize:16384,rejectUnauthorized:true,
        // Numeric literals must never invoke DNS or a custom environment resolver.
        lookup:(_hostname,_options,callback)=>callback(Error('TRANSPORT_DNS_REFUSED'),'',4)};
      try{
        if(signal.aborted){aborted();return;}
        req=makeRequest(protocol,options,receive);
        on(req,'error',()=>{void finish('TRANSPORT_IO_FAILED');});
        on(req,'close',()=>{if(!finishing)void finish('TRANSPORT_IO_FAILED');});
        req.end(body);
      }catch{void finish('TRANSPORT_IO_FAILED');}
    });
  };
  let sealed=false, cleanupUnconfirmed=false;
  const inFlight=new Set<Promise<ObserverFixtureResponse>>();
  let quiescence:Promise<{kind:'QUIESCENT'}>|undefined;
  const transport:ObserverFixtureTransport=(input)=>{
    if(sealed)return Promise.reject(Error('TRANSPORT_CLOSED'));
    const running=perform(input).catch(error=>{
      if(error instanceof Error&&error.message==='TRANSPORT_CLEANUP_FAILED')cleanupUnconfirmed=true;
      throw error;
    }).finally(()=>{inFlight.delete(running);});
    inFlight.add(running);
    // Client's deadline race may stop waiting earlier; retain a rejection handler
    // and the FULL underlying promise until adapter cleanup actually settles.
    void running.catch(()=>{});
    return running;
  };
  return Object.freeze(Object.assign(transport,{quiesce(){
    sealed=true;
    return quiescence??=(async()=>{
      await Promise.allSettled([...inFlight]);
      if(cleanupUnconfirmed)fail('TRANSPORT_CLEANUP_UNCONFIRMED');
      return {kind:'QUIESCENT' as const};
    })();
  }}));
}
