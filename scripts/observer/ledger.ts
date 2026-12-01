import * as fs from 'node:fs/promises';
import { constants, type Stats } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { externalObservationBatchSchema } from '../../packages/shared/src/validators/external-observer.ts';
import { validateObserverOrigin } from './client.ts';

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
  'SESSION_CLOSED', 'SESSION_BUSY', 'PENDING_EXISTS', 'NO_PENDING', 'SEND_ALREADY_ATTEMPTED', 'SOURCE_CAPACITY_FULL', 'LOCK_RELEASE_FAILED']);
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
  if (!object(value) || !keys(value,['schemaVersion','binding','committedSequence','attempts','pending','ack']) || value.schemaVersion !== 1) fail('INVALID_STATE');
  if (JSON.stringify(bindingOf(value.binding)) !== JSON.stringify(binding)) fail('BINDING_MISMATCH');
  if (value.committedSequence !== null && !seq(value.committedSequence)) fail('INVALID_STATE');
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
export async function withObserverLedger<T>(directory: string, inputBinding: ObserverLedgerBinding,
  callback: (ledger: ObserverLedgerSession) => Promise<T>, options: { io?: ObserverLedgerIO } = {}): Promise<T> {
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
    return await callback(ledger);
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
export interface ObserverLedgerSession {
  snapshot(): LedgerState;
  prepare(status: unknown, body: string, attempts: ObserverAttemptIdentity[]): Promise<void>;
  send(status: unknown, callback: (exactBody: string) => Promise<unknown>): Promise<
    ({kind:'ACKNOWLEDGED_DURABLE'|'ACKNOWLEDGED_LOCAL_COMMIT_UNCONFIRMED'} & Ack)
    | {kind:'OUTCOME_UNKNOWN';sequence:number;digest:string}
    | {kind:'REFUSED';code:string;sequence:number;digest:string}>;
}
