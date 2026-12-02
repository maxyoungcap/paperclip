import * as fs from 'node:fs/promises';
import { constants, type Stats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { externalObservationBatchSchema, externalObserverRosterAgentSchema } from '../../packages/shared/src/validators/external-observer.ts';
import { validateObserverOrigin } from './client.ts';
import { resolveOfflineProfile } from './external-fleet-profile.ts';

/** Private filesystem foundation only. No default sender, collector or auth.
 * Trusted current-user tree required. Node offers no portable openat: identity
 * rechecks detect controlled swaps, not hostile repeated same-user races or
 * arbitrarily blocked filesystem calls. Never auto-break a stale/foreign lock.
 */
export interface ObserverLedgerBinding {
  origin: string; companyId: string; sourceId: string; sourceKey: string;
  collectorEpoch: string; profileDigest: string;
}
export interface ObserverAttemptIdentity {
  externalAgentId: string; lane: string; launchAt: number; attemptId: string; receiptRef: string;
}
interface Pending { body: string; digest: string; sequence: number }
interface Ack { sequence: number; digest: string; replayed: boolean }
interface LedgerState {
  schemaVersion: 1; binding: ObserverLedgerBinding; committedSequence: number | null;
  attempts: ObserverAttemptIdentity[]; pending: Pending | null; ack: Ack | null;
  identityCarryover?: { operationId: string; requestDigest: string; sourceStateDigest: string };
}
// Narrow injectable filesystem for deterministic real-filesystem fault tests.
export type ObserverLedgerIO = Pick<typeof fs, 'open' | 'lstat' | 'realpath' | 'rename' | 'unlink' | 'opendir'>;
const MAX_STATE = 2 * 1024 * 1024;
const MAX_BODY = 256 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const hash = (body: string) => createHash('sha256').update(body, 'utf8').digest('hex');
function fail(code: string): never { throw new Error(code); }
const codes = new Set(['UNSAFE_STATE', 'LOCK_HELD', 'LOCK_LOST', 'LOCK_DURABILITY_FAILED', 'STATE_DURABILITY_FAILED',
  'STATE_CAPACITY', 'INVALID_STATE', 'BINDING_MISMATCH', 'RECONCILIATION_REQUIRED', 'INVALID_ATTEMPT_MAP', 'INVALID_BATCH',
  'CARRYOVER_INVALID','CARRYOVER_SOURCE_CHANGED','CARRYOVER_PENDING','CARRYOVER_DEST_USED','CARRYOVER_CONFLICT','CARRYOVER_TRANSITION_REQUIRED','SESSION_CLOSED', 'SESSION_BUSY', 'PENDING_EXISTS', 'NO_PENDING', 'SEND_ALREADY_ATTEMPTED', 'SOURCE_CAPACITY_FULL', 'LOCK_RELEASE_FAILED']);
const safe = (error: unknown, fallback: string): never => fail(error instanceof Error && codes.has(error.message) ? error.message : fallback);
const object = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, any>, expected: string[]) => Object.keys(v).length === expected.length && expected.every(k => Object.hasOwn(v, k));
const seq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
function bindingOf(value: unknown): ObserverLedgerBinding {
  if (!object(value) || !keys(value, ['origin','companyId','sourceId','sourceKey','collectorEpoch','profileDigest'])
    || ![value.companyId, value.sourceId, value.collectorEpoch].every(v => typeof v === 'string' && uuid.test(v))
    || typeof value.sourceKey !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(value.sourceKey)
    || typeof value.profileDigest !== 'string' || !/^[a-f0-9]{64}$/.test(value.profileDigest)) fail('BINDING_MISMATCH');
  validateObserverOrigin(value.origin);
  return { origin:value.origin, companyId:value.companyId, sourceId:value.sourceId, sourceKey:value.sourceKey,
    collectorEpoch:value.collectorEpoch, profileDigest:value.profileDigest };
}
function attemptsOf(value: unknown): ObserverAttemptIdentity[] {
  if (!Array.isArray(value) || value.length > 4096) fail('INVALID_ATTEMPT_MAP');
  const launches = new Set<string>(), ids = new Set<string>(), receipts = new Set<string>();
  for (const a of value) {
    if (!object(a) || !keys(a,['externalAgentId','lane','launchAt','attemptId','receiptRef'])
      || ![a.externalAgentId,a.attemptId,a.receiptRef].every(v => typeof v === 'string' && uuid.test(v))
      || typeof a.lane !== 'string' || !/^[a-z][a-z0-9_-]{0,79}$/.test(a.lane) || !seq(a.launchAt)) fail('INVALID_ATTEMPT_MAP');
    const key = JSON.stringify([a.externalAgentId,a.lane,a.launchAt]);
    if (launches.has(key) || ids.has(a.attemptId) || receipts.has(a.receiptRef)) fail('INVALID_ATTEMPT_MAP');
    launches.add(key); ids.add(a.attemptId); receipts.add(a.receiptRef);
  }
  return structuredClone(value);
}
/** JSON.parse alone silently drops duplicate members, including escaped aliases.
 * Bound recursion and reject those members before trusting exact persisted bytes. */
function strictJSON(text: string): unknown {
  const parsed: unknown = JSON.parse(text); let i=0;
  const space=()=>{while (/\s/.test(text[i]??'') && i<text.length)i++;};
  const string=(): string=>{const start=i++;while(i<text.length){const c=text[i++];if(c==='\\'){i++;continue;}if(c==='"')return JSON.parse(text.slice(start,i));}throw Error('JSON');};
  const value=(depth: number): void=>{
    if(depth>64)throw Error('JSON');space();const c=text[i];
    if(c==='{'||c==='['){const object=c==='{' , end=object?'}':']',names=new Set<string>();i++;space();if(text[i]===end){i++;return;}
      while(i<text.length){if(object){space();const key=string();if(names.has(key))throw Error('JSON');names.add(key);space();if(text[i++]!==':')throw Error('JSON');}
        value(depth+1);space();if(text[i]===end){i++;return;}if(text[i++]!==',')throw Error('JSON');}
      throw Error('JSON');
    }
    if(c==='"'){string();return;}
    while(i<text.length&&!/[\s,}\]]/.test(text[i]))i++;
  };
  value(0);space();if(i!==text.length)throw Error('JSON');return parsed;
}
function batchOf(body: unknown, binding: ObserverLedgerBinding, sequence: number, attempts: ObserverAttemptIdentity[]) {
  if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > MAX_BODY || Buffer.from(body).toString('utf8') !== body) fail('INVALID_BATCH');
  let raw: unknown;
  try { raw = strictJSON(body); } catch { return fail('INVALID_BATCH'); }
  const parsed = externalObservationBatchSchema.safeParse(raw);
  if (!parsed.success) fail('INVALID_BATCH');
  const b = parsed.data;
  if (b.companyId !== binding.companyId || b.sourceId !== binding.sourceId || b.collectorEpoch !== binding.collectorEpoch || b.sequence !== sequence) fail('INVALID_BATCH');
  for (const node of b.observations) {
    const a = attempts.find(a => a.externalAgentId === node.externalAgentId && a.attemptId === node.attemptId);
    if (!a || a.receiptRef !== node.evidence.receiptRef || a.launchAt !== node.evidence.attemptStartedAt) fail('INVALID_ATTEMPT_MAP');
  }
}
function stateOf(value: unknown, binding: ObserverLedgerBinding): LedgerState {
  if (!object(value) || !(keys(value,['schemaVersion','binding','committedSequence','attempts','pending','ack']) || keys(value,['schemaVersion','binding','committedSequence','attempts','pending','ack','identityCarryover'])) || value.schemaVersion !== 1) fail('INVALID_STATE');
  if (JSON.stringify(bindingOf(value.binding)) !== JSON.stringify(binding)) fail('BINDING_MISMATCH');
  if (value.committedSequence !== null && !seq(value.committedSequence)) fail('INVALID_STATE');
  if (Object.hasOwn(value,'identityCarryover')) {
    const r=value.identityCarryover;
    if(!object(r)||!keys(r,['operationId','requestDigest','sourceStateDigest'])||!uuid.test(r.operationId)||![r.requestDigest,r.sourceStateDigest].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v)))fail('INVALID_STATE');
  }
  const attempts = attemptsOf(value.attempts);
  if (value.committedSequence === null ? value.ack !== null : !object(value.ack)
    || !keys(value.ack,['sequence','digest','replayed']) || value.ack.sequence !== value.committedSequence
    || typeof value.ack.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.ack.digest) || typeof value.ack.replayed !== 'boolean') fail('INVALID_STATE');
  if (value.pending !== null) {
    const p = value.pending;
    if (!object(p) || !keys(p,['body','digest','sequence']) || !seq(p.sequence) || p.sequence !== (value.committedSequence ?? -1) + 1
      || typeof p.body !== 'string' || p.digest !== hash(p.body)) fail('INVALID_STATE');
    batchOf(p.body, binding, p.sequence, attempts);
  }
  return structuredClone(value) as LedgerState;
}
async function withLedgerKernel<T>(directory: string, inputBinding: ObserverLedgerBinding,
  callback: (kernel: LedgerKernel) => Promise<T>, options: { io?: ObserverLedgerIO } = {}): Promise<T> {
  const io = options.io ?? fs, binding = bindingOf(inputBinding), uid = process.getuid?.();
  if (uid === undefined || !isAbsolute(directory) || await io.realpath(directory).catch(() => '') !== directory) fail('UNSAFE_STATE');
  const root = await io.lstat(directory).catch(() => fail('UNSAFE_STATE'));
  const identity = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
  const privateStat = (s: Stats, dir: boolean) => s.uid === uid && !s.isSymbolicLink()
    && (dir ? s.isDirectory() && (s.mode & 0o7777) === 0o700 : s.isFile() && s.nlink === 1 && (s.mode & 0o7777) === 0o600);
  if (!privateStat(root,true)) fail('UNSAFE_STATE');
  const dirHandle = await io.open(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  const checkRoot = async () => {
    const current = await io.lstat(directory);
    if (!privateStat(current,true) || !identity(root,current) || !identity(root,await dirHandle.stat()) || await io.realpath(directory) !== directory) fail('UNSAFE_STATE');
  };
  const statePath = join(directory,'state.json'), lockPath = join(directory,'collector.lock');
  let lock: Awaited<ReturnType<typeof fs.open>> | undefined, lockIdentity: Stats | undefined;
  const token = randomUUID();
  const readPrivate = async (path: string, limit: number): Promise<string> => {
    await checkRoot(); const expected = await io.lstat(path);
    if (!privateStat(expected,false)) fail('UNSAFE_STATE');
    if (expected.size > limit) fail('STATE_CAPACITY');
    const handle = await io.open(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat();
      if (!privateStat(before,false) || !identity(expected,before)) fail('UNSAFE_STATE');
      await checkRoot(); const buffer = Buffer.alloc(limit+1); let total = 0;
      while (total < buffer.length) { const out = await handle.read(buffer,total,buffer.length-total,total); if (!out.bytesRead) break;total+=out.bytesRead; }
      const after = await handle.stat(), current = await io.lstat(path);
      if (total>limit) fail('STATE_CAPACITY');
      if (!identity(before,current) || !privateStat(current,false) || before.size!==after.size || before.mtimeMs!==after.mtimeMs) fail('UNSAFE_STATE');
      await checkRoot(); const text=buffer.subarray(0,total).toString('utf8');
      if (!buffer.subarray(0,total).equals(Buffer.from(text,'utf8'))) fail('INVALID_STATE');
      return text;
    } finally { await handle.close(); }
  };
  const checkLock = async () => {
    await checkRoot(); const current = await io.lstat(lockPath);
    if (!lockIdentity || !identity(current,lockIdentity) || !privateStat(current,false)
      || await readPrivate(lockPath,128) !== token) fail('LOCK_LOST');
  };
  const durable = async () => {
    try {
      await checkLock();
      const expected = await io.lstat(statePath);
      if (!privateStat(expected,false)) fail('UNSAFE_STATE');
      const handle = await io.open(statePath,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!identity(expected,await handle.stat())) fail('UNSAFE_STATE');
        await handle.sync();
        if (!identity(expected,await io.lstat(statePath))) fail('UNSAFE_STATE');
      } finally { await handle.close(); }
      await checkLock(); await dirHandle.sync(); await checkLock();
    } catch (error) { safe(error,'STATE_DURABILITY_FAILED'); }
  };
  const persist = async (next: LedgerState) => {
    const text = JSON.stringify(next); if (Buffer.byteLength(text)>MAX_STATE) fail('STATE_CAPACITY');
    const temp = join(directory,`state-${randomUUID()}.tmp`); let tempIdentity: Stats | undefined;
    try {
      await checkLock();
      try { const current = await io.lstat(statePath); if (!privateStat(current,false)) fail('UNSAFE_STATE'); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      const h = await io.open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,0o600);
      try { tempIdentity=await h.stat();if (!privateStat(tempIdentity,false)) fail('UNSAFE_STATE');await h.writeFile(text,'utf8');await h.sync(); }
      finally { await h.close(); }
      await checkLock();
      if (!identity(tempIdentity,await io.lstat(temp))) fail('UNSAFE_STATE');
      await io.rename(temp,statePath); await dirHandle.sync(); await checkLock();
    } catch(error) { safe(error,'STATE_DURABILITY_FAILED'); }
    finally {
      if(tempIdentity) {
        const current=await io.lstat(temp).catch(()=>null);
        if(current && identity(current,tempIdentity)) await io.unlink(temp).catch(()=>{});
      }
    }
  };
  let active=true, busy=false, inFlight: Promise<unknown> | undefined;
  const mutation=<U>(operation:()=>Promise<U>): Promise<U>=>{
    if(!active)return Promise.reject(Error('SESSION_CLOSED'));
    if(busy)return Promise.reject(Error('SESSION_BUSY'));
    busy=true;
    const result=operation().catch(error=>safe(error,'UNSAFE_STATE')).finally(()=>{busy=false;inFlight=undefined;});
    inFlight=result;return result;
  };
  try {
    await checkRoot();
    try { lock=await io.open(lockPath,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600); }
    catch(error) { if((error as NodeJS.ErrnoException).code==='EEXIST') fail('LOCK_HELD'); return safe(error,'UNSAFE_STATE'); }
    lockIdentity=await lock.stat();
    if(!privateStat(lockIdentity,false)) fail('UNSAFE_STATE');
    try {await lock.writeFile(token,'utf8');await lock.sync();await dirHandle.sync();}catch{fail('LOCK_DURABILITY_FAILED');}
    // No automatic recovery/adoption of orphan temporary or alternate state
    // copies. Inspect only this dedicated private directory, not source trees.
    await checkLock();
    const entries=await io.opendir(directory);
    try {
      for await(const entry of entries)if(!['collector.lock','state.json'].includes(entry.name))fail('UNSAFE_STATE');
    } finally { await entries.close().catch(()=>{}); }
    await checkLock();
    let state: LedgerState;
    try {state=stateOf(strictJSON(await readPrivate(statePath,MAX_STATE)),binding);}
    catch(error) {
      if ((error as NodeJS.ErrnoException).code==='ENOENT') state={schemaVersion:1,binding,committedSequence:null,attempts:[],pending:null,ack:null};
      else return safe(error,'INVALID_STATE');
    }
    let sent=false, poisoned=false;
    const ensure=async()=>{if(poisoned)fail('STATE_DURABILITY_FAILED');await checkLock();};
    const reconcile=(status: unknown) => {
      if(!object(status)||status.origin!=='external_observation'||status.companyId!==binding.companyId||status.sourceId!==binding.sourceId||status.collectorEpoch!==binding.collectorEpoch
        || status.lastSequence!==null&&!seq(status.lastSequence)
        || !object(status.capacity)||!['available','full'].includes(status.capacity.state))fail('RECONCILIATION_REQUIRED');
      if (status.lastSequence!==state.committedSequence && (!state.pending||status.lastSequence!==state.pending.sequence))fail('RECONCILIATION_REQUIRED');
      return status;
    };
    const ledger: ObserverLedgerSession={
      snapshot(){return structuredClone(state);},
      prepare(status,body,attempts){return mutation(async()=>{
        await ensure();if(state.pending)fail('PENDING_EXISTS');const remote=reconcile(status);
        if(remote.capacity.state==='full')fail('SOURCE_CAPACITY_FULL');
        const nextAttempts=attemptsOf(attempts);
        for(const a of state.attempts)if(!nextAttempts.some(b=>JSON.stringify(a)===JSON.stringify(b)))fail('INVALID_ATTEMPT_MAP');
        const sequence=(state.committedSequence??-1)+1;if(!seq(sequence))fail('RECONCILIATION_REQUIRED');
        batchOf(body,binding,sequence,nextAttempts);
        const next={...state,attempts:nextAttempts,pending:{body,digest:hash(body),sequence}};
        try{await persist(next);state=next;}catch(error){poisoned=true;throw error;}
      });},
      send(status,send){return mutation(async()=>{
        await ensure();if(sent)fail('SEND_ALREADY_ATTEMPTED');const remote=reconcile(status);
        if(!state.pending)fail('NO_PENDING');if(remote.capacity.state==='full'&&remote.lastSequence!==state.pending.sequence)fail('SOURCE_CAPACITY_FULL');
        const pending=structuredClone(state.pending);
        // Readback matches the in-memory object AND fsync file+directory on EVERY
        // send/resume. A visible rename after failed dir sync is not durability.
        const disk=stateOf(strictJSON(await readPrivate(statePath,MAX_STATE)),binding);
        if(JSON.stringify(disk)!==JSON.stringify(state))fail('INVALID_STATE');
        await durable();sent=true;
        let response: unknown;
        const refused=(code: string)=>({kind:'REFUSED' as const,code,sequence:pending.sequence,digest:pending.digest});
        try{response=await send(pending.body);}catch(error){
          const code=error instanceof Error?error.message:'';
          if (/^(AUTH_REFUSED|HTTP_(400|409|413|429|503))$/.test(code))return refused(code);
          return {kind:'OUTCOME_UNKNOWN' as const,sequence:pending.sequence,digest:pending.digest};
        }
        if(object(response)&&[400,401,403,409,413,429,503].includes(response.status))
          return refused([401,403].includes(response.status)?'AUTH_REFUSED':`HTTP_${response.status}`);
        if(!object(response)||![200,201].includes(response.status)||!object(response.body)||!keys(response.body,['accepted','replayed','source'])
          ||response.body.accepted!==true||response.body.replayed!==(response.status===200))return {kind:'OUTCOME_UNKNOWN' as const,sequence:pending.sequence,digest:pending.digest};
        try {reconcile(response.body.source);}catch{return {kind:'OUTCOME_UNKNOWN' as const,sequence:pending.sequence,digest:pending.digest};}
        if(response.body.source.lastSequence!==pending.sequence)return {kind:'OUTCOME_UNKNOWN' as const,sequence:pending.sequence,digest:pending.digest};
        const ack={sequence:pending.sequence,digest:pending.digest,replayed:response.status===200};
        const next={...state,committedSequence:pending.sequence,pending:null,ack};
        try{await persist(next);state=next;return {kind:'ACKNOWLEDGED_DURABLE' as const,...ack};}
        catch{poisoned=true;return {kind:'ACKNOWLEDGED_LOCAL_COMMIT_UNCONFIRMED' as const,...ack};}
      });},
    };
    const audit=()=>mutation(async()=>{
      await ensure();const text=await readPrivate(statePath,MAX_STATE),disk=stateOf(strictJSON(text),binding);
      if(canonical(disk)!==canonical(state))fail('CARRYOVER_SOURCE_CHANGED');
      await durable();return {state:structuredClone(state),digest:hash(text)};
    });
    const seed=(attempts:ObserverAttemptIdentity[],receipt:NonNullable<LedgerState['identityCarryover']>,verifyOld:()=>Promise<void>)=>mutation(async()=>{
      await ensure();if(state.pending||state.ack||state.committedSequence!==null)fail('CARRYOVER_DEST_USED');
      const nextAttempts=attemptsOf(attempts);
      if(state.identityCarryover){
        if(canonical(state.identityCarryover)!==canonical(receipt)||canonical(state.attempts)!==canonical(nextAttempts))fail('CARRYOVER_CONFLICT');
        const disk=stateOf(strictJSON(await readPrivate(statePath,MAX_STATE)),binding);if(canonical(disk)!==canonical(state))fail('CARRYOVER_CONFLICT');
        await verifyOld();await durable();await verifyOld();return {replayed:true};
      }
      if(state.attempts.length)fail('CARRYOVER_DEST_USED');
      await verifyOld();const next={...state,attempts:nextAttempts,identityCarryover:receipt};
      try{await persist(next);state=next;await verifyOld();return {replayed:false};}catch(error){poisoned=true;throw error;}
    });
    return await callback({session:ledger,audit,seed});
  } finally {
    active=false;
    if(inFlight)await inFlight.catch(()=>{});
    try {
      if(lock && lockIdentity) {
        await checkLock();await io.unlink(lockPath);
      }
    } catch { if(lock) {await lock.close().catch(()=>{});lock=undefined;}await dirHandle.close();fail('LOCK_RELEASE_FAILED'); }
    if(lock)await lock.close();await dirHandle.close();
  }
}
interface LedgerKernel {
  session: ObserverLedgerSession;
  audit(): Promise<{state:LedgerState;digest:string}>;
  seed(attempts:ObserverAttemptIdentity[],receipt:NonNullable<LedgerState['identityCarryover']>,verifyOld:()=>Promise<void>):Promise<{replayed:boolean}>;
}
export async function withObserverLedger<T>(directory:string,binding:ObserverLedgerBinding,
 callback:(ledger:ObserverLedgerSession)=>Promise<T>,options:{io?:ObserverLedgerIO}={}):Promise<T>{
  return withLedgerKernel(directory,binding,k=>callback(k.session),options);
}

export interface ObserverLedgerSession {
  snapshot(): LedgerState;
  prepare(status: unknown, body: string, attempts: ObserverAttemptIdentity[]): Promise<void>;
  send(status: unknown, callback: (exactBody: string) => Promise<unknown>): Promise<
    ({kind:'ACKNOWLEDGED_DURABLE'|'ACKNOWLEDGED_LOCAL_COMMIT_UNCONFIRMED'} & Ack)
    | {kind:'OUTCOME_UNKNOWN';sequence:number;digest:string}
    | {kind:'REFUSED';code:string;sequence:number;digest:string}>;
}

/** Explicit trusted-root carryover only. No network, automatic rebind or public
 * seed method. Proofs are verified caller facts, not server signatures. */
export interface ObserverIdentityExportInput {
 operationId:string;directory:string;binding:ObserverLedgerBinding;profileJSON:string;enrollmentJSON:string;
 retainedExternalAgentIds:string[];verifiedStatusJSON:string;verifiedRosterJSON:string;transportCleanup:'confirmed';
}
export interface ObserverIdentityImportInput {
 oldDirectory:string;newDirectory:string;oldBinding:ObserverLedgerBinding;newBinding:ObserverLedgerBinding;
 oldProfileJSON:string;newProfileJSON:string;oldEnrollmentJSON:string;newEnrollmentJSON:string;exportJSON:string;transitionJSON:string;
}
function canonical(value:unknown):string{
 if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
 if(object(value))return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
 const encoded=JSON.stringify(value);if(encoded===undefined)fail('CARRYOVER_INVALID');return encoded;
}
function detached(value:unknown,depth=0):any{
 if(depth>64)fail('CARRYOVER_INVALID');
 if(typeof value==='string'&&Buffer.byteLength(value)>MAX_STATE)fail('CARRYOVER_INVALID');
 if(value===null||typeof value==='string'||typeof value==='boolean'||typeof value==='number'&&Number.isSafeInteger(value))return value;
 if(typeof value!=='object')fail('CARRYOVER_INVALID');
 if(Array.isArray(value)){
  if(Object.getPrototypeOf(value)!==Array.prototype||value.length>4096||Reflect.ownKeys(value).length!==value.length+1)fail('CARRYOVER_INVALID');
  return Array.from({length:value.length},(_,i)=>{const d=Object.getOwnPropertyDescriptor(value,String(i));if(!d||!d.enumerable||!Object.hasOwn(d,'value'))fail('CARRYOVER_INVALID');return detached(d.value,depth+1);});
 }
 if(Object.getPrototypeOf(value)!==Object.prototype||Reflect.ownKeys(value).length>32)fail('CARRYOVER_INVALID');const out:Record<string,unknown>={};
 for(const key of Reflect.ownKeys(value)){
  const d=Object.getOwnPropertyDescriptor(value,key)!;
  if(typeof key!=='string'||!d.enumerable||!Object.hasOwn(d,'value'))fail('CARRYOVER_INVALID');
  Object.defineProperty(out,key,{value:detached(d.value,depth+1),enumerable:true,writable:true,configurable:true});
 }
 return out;
}
function document(text:unknown):any{
 if(typeof text!=='string'||Buffer.byteLength(text)>MAX_STATE)fail('CARRYOVER_INVALID');
 try{return strictJSON(text);}catch{return fail('CARRYOVER_INVALID');}
}
function checkedProfile(profileJSON:string,enrollmentJSON:string,binding:ObserverLedgerBinding){
 if(hash(profileJSON)!==binding.profileDigest)fail('BINDING_MISMATCH');
 const profile=document(profileJSON),enrollment=document(enrollmentJSON);
 try{resolveOfflineProfile({now:Date.now(),profile,enrollment,metadata:[],processes:[],attempts:[]});}catch{fail('CARRYOVER_INVALID');}
 if(canonical(profile.binding)!==canonical({companyId:binding.companyId,sourceId:binding.sourceId,sourceKey:binding.sourceKey,collectorEpoch:binding.collectorEpoch}))fail('BINDING_MISMATCH');
 return {profile,enrollment};
}
function checkedStatus(status:any,binding:ObserverLedgerBinding,sequence:number|null){
 if(!object(status)||status.origin!=='external_observation'||status.companyId!==binding.companyId||status.sourceId!==binding.sourceId||status.collectorEpoch!==binding.collectorEpoch||status.lastSequence!==sequence||!object(status.capacity)||!['available','full'].includes(status.capacity.state))fail('CARRYOVER_TRANSITION_REQUIRED');
}
function checkedRoster(roster:any,profile:any){
 if(!object(roster)||!keys(roster,['sourceId','rosterRevision','rosterDigest','collectorEpoch','members'])||roster.sourceId!==profile.binding.sourceId||roster.collectorEpoch!==profile.binding.collectorEpoch||!seq(roster.rosterRevision)||typeof roster.rosterDigest!=='string'||!/^[a-f0-9]{64}$/.test(roster.rosterDigest)||!Array.isArray(roster.members)||roster.members.length>1000)fail('CARRYOVER_TRANSITION_REQUIRED');
 const ids=new Set<string>(),names=new Set<string>();
 for(const a of roster.members){
  if(!object(a)||!keys(a,['agentKey','externalAgentId','displayName','roleKind','providerKind','reportsToAgentKey','lifecycle','retiredAt'])||typeof a.agentKey!=='string'||!uuid.test(a.externalAgentId)||ids.has(a.externalAgentId)||names.has(a.agentKey)||!['included','retired'].includes(a.lifecycle)||(a.lifecycle==='included'?a.retiredAt!==null:!seq(a.retiredAt)))fail('CARRYOVER_TRANSITION_REQUIRED');
  if(!externalObserverRosterAgentSchema.safeParse({agentKey:a.agentKey,displayName:a.displayName,roleKind:a.roleKind,providerKind:a.providerKind,reportsToAgentKey:a.reportsToAgentKey}).success)fail('CARRYOVER_TRANSITION_REQUIRED');
  ids.add(a.externalAgentId);names.add(a.agentKey);
 }
 if(hash(canonical(roster.members))!==roster.rosterDigest)fail('CARRYOVER_TRANSITION_REQUIRED');
 const included=roster.members.filter((a:any)=>a.lifecycle==='included');
 if(included.length!==profile.agents.length)fail('CARRYOVER_TRANSITION_REQUIRED');
 for(const a of profile.agents){const n=included.find((n:any)=>n.externalAgentId===a.externalAgentId);if(!n||['agentKey','roleKind','providerKind','reportsToAgentKey'].some(k=>n[k]!==a[k]))fail('CARRYOVER_TRANSITION_REQUIRED');}
 return roster;
}
function retainedActors(profile:any,ids:string[]){
 if(!Array.isArray(ids)||!ids.length||ids.length>100||new Set(ids).size!==ids.length||ids.some(id=>!uuid.test(id)))fail('CARRYOVER_INVALID');
 return ids.map(id=>{const a=profile.agents.find((a:any)=>a.externalAgentId===id);if(!a)fail('CARRYOVER_INVALID');return {externalAgentId:id,agentKey:a.agentKey,roleKind:a.roleKind,providerKind:a.providerKind,paths:a.approvedAttemptPaths};}).sort((a,b)=>a.externalAgentId.localeCompare(b.externalAgentId));
}
function selectedAttempts(attempts:ObserverAttemptIdentity[],actors:any[]){
 const selected=attempts.filter(a=>actors.some(n=>n.externalAgentId===a.externalAgentId));
 if(selected.some(a=>!actors.find(n=>n.externalAgentId===a.externalAgentId).paths.some((p:any)=>p.lane===a.lane)))fail('CARRYOVER_INVALID');
 return attemptsOf(selected).sort((a,b)=>a.externalAgentId.localeCompare(b.externalAgentId)||a.lane.localeCompare(b.lane)||a.launchAt-b.launchAt);
}
export async function exportObserverIdentityCarryover(raw:ObserverIdentityExportInput,options:{io?:ObserverLedgerIO}={}){
 const input=detached(raw) as ObserverIdentityExportInput;
 if(!keys(input,['operationId','directory','binding','profileJSON','enrollmentJSON','retainedExternalAgentIds','verifiedStatusJSON','verifiedRosterJSON','transportCleanup'])||!uuid.test(input.operationId)||input.transportCleanup!=='confirmed')fail('CARRYOVER_INVALID');
 const binding=bindingOf(input.binding),{profile}=checkedProfile(input.profileJSON,input.enrollmentJSON,binding);
 const roster=checkedRoster(document(input.verifiedRosterJSON),profile),status=document(input.verifiedStatusJSON),actors=retainedActors(profile,input.retainedExternalAgentIds);
 return withLedgerKernel(input.directory,binding,async kernel=>{
  const {state,digest}=await kernel.audit();if(state.pending||state.committedSequence===null||!state.ack)fail('CARRYOVER_PENDING');
  checkedStatus(status,binding,state.committedSequence);
  return {schemaVersion:1,operationId:input.operationId,oldBinding:binding,oldStateDigest:digest,committedSequence:state.committedSequence,ackDigest:state.ack.digest,
   oldRosterRevision:roster.rosterRevision,oldRosterDigest:roster.rosterDigest,actors,attempts:selectedAttempts(state.attempts,actors)};
 },options);
}
export async function importObserverIdentityCarryover(raw:ObserverIdentityImportInput,options:{io?:ObserverLedgerIO}={}){
 const input=detached(raw) as ObserverIdentityImportInput;
 if(!keys(input,['oldDirectory','newDirectory','oldBinding','newBinding','oldProfileJSON','newProfileJSON','oldEnrollmentJSON','newEnrollmentJSON','exportJSON','transitionJSON'])||typeof input.oldDirectory!=='string'||typeof input.newDirectory!=='string'||input.oldDirectory===input.newDirectory||input.oldDirectory.startsWith(input.newDirectory+'/')||input.newDirectory.startsWith(input.oldDirectory+'/'))fail('CARRYOVER_INVALID');
 const oldBinding=bindingOf(input.oldBinding),newBinding=bindingOf(input.newBinding);
 if(['origin','companyId','sourceId','sourceKey'].some(k=>oldBinding[k as keyof ObserverLedgerBinding]!==newBinding[k as keyof ObserverLedgerBinding])||oldBinding.collectorEpoch===newBinding.collectorEpoch)fail('BINDING_MISMATCH');
 const old=checkedProfile(input.oldProfileJSON,input.oldEnrollmentJSON,oldBinding),next=checkedProfile(input.newProfileJSON,input.newEnrollmentJSON,newBinding),packet=document(input.exportJSON),transition=document(input.transitionJSON);
 if(!object(packet)||!keys(packet,['schemaVersion','operationId','oldBinding','oldStateDigest','committedSequence','ackDigest','oldRosterRevision','oldRosterDigest','actors','attempts'])||packet.schemaVersion!==1||!uuid.test(packet.operationId)||!seq(packet.committedSequence)||!seq(packet.oldRosterRevision)||![packet.oldStateDigest,packet.ackDigest,packet.oldRosterDigest].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v))||canonical(packet.oldBinding)!==canonical(oldBinding)||!Array.isArray(packet.actors))fail('CARRYOVER_INVALID');
 const retained=old.profile.agents.filter((a:any)=>next.profile.agents.some((n:any)=>n.externalAgentId===a.externalAgentId));
 for(const a of retained){const n=next.profile.agents.find((n:any)=>n.externalAgentId===a.externalAgentId);if(['agentKey','roleKind','providerKind'].some(k=>n[k]!==a[k])||canonical(n.approvedAttemptPaths)!==canonical(a.approvedAttemptPaths))fail('CARRYOVER_INVALID');}
 const actors=retainedActors(old.profile,retained.map((a:any)=>a.externalAgentId));if(canonical(actors)!==canonical(packet.actors))fail('CARRYOVER_INVALID');
 if(!object(transition)||!keys(transition,['rootVerified','origin','companyId','sourceId','sourceKey','requestId','previousEpoch','previousRosterRevision','reconcileResponse','newStatus'])||transition.rootVerified!==true||['origin','companyId','sourceId','sourceKey'].some(k=>transition[k]!==newBinding[k as keyof ObserverLedgerBinding])||transition.requestId!==packet.operationId||transition.previousEpoch!==oldBinding.collectorEpoch||transition.previousRosterRevision!==packet.oldRosterRevision)fail('CARRYOVER_TRANSITION_REQUIRED');
 const response=transition.reconcileResponse;if(!object(response)||!keys(response,['applied','replayed','roster'])||response.applied!==true||typeof response.replayed!=='boolean')fail('CARRYOVER_TRANSITION_REQUIRED');
 const roster=checkedRoster(response.roster,next.profile);if(roster.rosterRevision!==packet.oldRosterRevision+1)fail('CARRYOVER_TRANSITION_REQUIRED');
 checkedStatus(transition.newStatus,newBinding,null);
 if(transition.newStatus.collectedAt!==null||transition.newStatus.receivedAt!==null||canonical(transition.newStatus.coverage)!==canonical({complete:false,enrolledCount:next.profile.agents.length,observedCount:0}))fail('CARRYOVER_TRANSITION_REQUIRED');
 const attempts=attemptsOf(packet.attempts),receipt={operationId:packet.operationId,requestDigest:hash(canonical(input)),sourceStateDigest:packet.oldStateDigest};
 const directories=[input.oldDirectory,input.newDirectory].sort();
 return withLedgerKernel(directories[0],directories[0]===input.oldDirectory?oldBinding:newBinding,async first=>
  withLedgerKernel(directories[1],directories[1]===input.oldDirectory?oldBinding:newBinding,async second=>{
   const source=directories[0]===input.oldDirectory?first:second,destination=directories[0]===input.newDirectory?first:second;
   const verifyOld=async()=>{const audit=await source.audit();if(audit.digest!==packet.oldStateDigest||audit.state.pending||audit.state.committedSequence!==packet.committedSequence||audit.state.ack?.digest!==packet.ackDigest||canonical(selectedAttempts(audit.state.attempts,actors))!==canonical(attempts))fail('CARRYOVER_SOURCE_CHANGED');};
   await verifyOld();const result=await destination.seed(attempts,receipt,verifyOld);
   return {operationId:packet.operationId,importedCount:attempts.length,replayed:result.replayed,oldStateUnchanged:true as const};
  },options),options);
}
