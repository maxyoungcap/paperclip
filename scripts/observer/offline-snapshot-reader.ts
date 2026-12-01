import * as fs from 'node:fs/promises';
import { constants, type Stats } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { resolveOfflineProfile } from './external-fleet-profile.ts';
import type { CollectorSnapshot } from './collect-once.ts';

export interface OfflineSnapshotConfig { profileJSON: string; profileDigest: string; enrollment: unknown; now: number }
export type OfflineSnapshotIO = Pick<typeof fs, 'lstat' | 'realpath' | 'open'>;
type Path = { lane: string; receiptSource: 'registry-row' | 'manager-receipt'; receiptPath: string | null; workerReceiptPath?: string; logPath: string };
type Agent = { externalAgentId: string; approvedAttemptPaths: Path[] };
type Metadata = Path & { pid: number; startedUTC: string; resumedUTC?: string; resumed_session?: string;
  sessionId: string | null; observedAt: number; fileBytes: number; latestInitWindowBytes: number | null;
  toolNames: Array<'Read'|'Edit'|'Write'|'Bash'|'other'>;
  terminal: {kind:'success'|'max_turns'|'error'|'limit'|'other';at:number|null}|null };
export interface OfflineSnapshotResult { snapshot: CollectorSnapshot & { metadata: Metadata[] }; diagnostics: Array<{externalAgentId?: string;lane?: string;code:string}> }
class EvidenceFault extends Error { readonly code: string; constructor(code:string){super(code);this.code=code;} }
function fail(code:string):never{throw new EvidenceFault(code);}
const FILE=8*1024*1024,RECEIPT=64*1024,LINE=256*1024;
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const uuid=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
const text=(v:unknown):v is string=>typeof v==='string'&&v.length<=128;
const pid=(v:unknown):v is number=>typeof v==='number'&&Number.isInteger(v)&&v>=2&&v<=2147483647;
const stamp=(v:unknown,now:number):number|null=>{
 if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(v))return null;
 const parts=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(v)!;
 const [year,month,day,hour,minute,second]=parts.slice(1).map(Number),leap=year%4===0&&(year%100!==0||year%400===0);
 if(month<1||month>12||day<1||day>[31,leap?29:28,31,30,31,30,31,31,30,31,30,31][month-1]||hour>23||minute>59||second>59)return null;
 const at=Date.parse(v);return Number.isFinite(at)&&at>=0&&at<=now?at:null;
};
function launch(raw:Record<string,unknown>,now:number):number|null{
 const original=stamp(raw.startedUTC,now);if(original===null)return null;
 if(!Object.hasOwn(raw,'resumedUTC')&&!Object.hasOwn(raw,'resumed_session'))return original;
 const resumed=stamp(raw.resumedUTC,now);return resumed!==null&&resumed>=original&&uuid(raw.resumed_session)?resumed:null;
}
function json(text:string):unknown{try{return JSON.parse(text);}catch{return fail('EVIDENCE_INVALID');}}
function summary(text:string,raw:Record<string,unknown>,at:number|null,now:number){
 let session:string|null=null,associated=false,offset=0,initOffset:number|null=null,incomplete=false,qualifiedTerminal=false;
 let terminal:Metadata['terminal']=null;const names=new Set<Metadata['toolNames'][number]>(),calls=new Set<string>();
 const codes=new Set<string>();
 for(const line of text.split('\n')){
  const start=offset;offset+=Buffer.byteLength(line)+1;if(!line.trim())continue;
  if(Buffer.byteLength(line)>LINE){incomplete=true;continue;}
  let row:unknown;try{row=JSON.parse(line);}catch{incomplete=true;continue;}if(!object(row)){incomplete=true;continue;}
  if(row.type==='system'&&row.subtype==='init'){
   session=uuid(row.session_id)?row.session_id:null;initOffset=start;associated=false;names.clear();calls.clear();terminal=null;qualifiedTerminal=false;incomplete=false;codes.clear();
   associated=at!==null&&session!==null&&(stamp(row.timestamp,now)!==null&&stamp(row.timestamp,now)!>=at
     || (uuid(raw.resumed_session)&&raw.resumed_session===session));continue;
  }
  if(!session||row.session_id!==session)continue;
  const bound=at!==null&&(!Object.hasOwn(raw,'resumed_session')||raw.resumed_session===session);
  if(row.type==='result'){
   if(Object.hasOwn(row,'is_error')&&typeof row.is_error!=='boolean'){codes.add('MALFORMED_ERROR_FLAG');continue;}
   const time=stamp(row.timestamp,now),kind=row.subtype==='success'&&row.is_error!==true?'success':row.subtype==='error_max_turns'?'max_turns':row.subtype==='error_rate_limit'||row.subtype==='error_quota'?'limit':row.is_error===true?'error':'other';
   if(!terminal||(!qualifiedTerminal&&bound&&time!==null&&time>=at!))terminal={kind,at:time};
   if(bound&&time!==null&&time>=at!){associated=true;qualifiedTerminal=true;}continue;
  }
  if(qualifiedTerminal)continue;
  const message=object(row.message)?row.message:null;
  for(const block of Array.isArray(message?.content)?message.content:[]){
   if(!object(block))continue;
   if(row.type==='assistant'&&block.type==='tool_use'&&typeof block.id==='string'&&block.id.length<=128){
    const name=['Read','Edit','Write','Bash'].includes(String(block.name))?block.name as 'Read'|'Edit'|'Write'|'Bash':'other';
    names.add(name);calls.add(block.id);
   }
   if(row.type==='user'&&block.type==='tool_result'){
    if(Object.hasOwn(block,'is_error')&&typeof block.is_error!=='boolean'){codes.add('MALFORMED_ERROR_FLAG');continue;}
    const time=stamp(row.timestamp,now);
    // A successful generic result can bind a session, never classify coding or
    // task success. The qualified core alone owns task target/result semantics.
    if(bound&&typeof block.tool_use_id==='string'&&calls.has(block.tool_use_id)&&block.is_error!==true&&time!==null&&time>=at!)associated=true;
   }
  }
 }
 if(incomplete){codes.add('STREAM_INCOMPLETE');associated=false;}
 if(at===null)codes.add('LAUNCH_UNVERIFIED');
 if(!associated||!session||(Object.hasOwn(raw,'resumed_session')&&raw.resumed_session!==session)){session=null;codes.add('SESSION_UNBOUND');}
 if(terminal?.at===null)codes.add('TERMINAL_TIME_UNAVAILABLE');
 if(terminal?.at!=null&&at!==null&&terminal.at<at)codes.add('TERMINAL_NOT_CURRENT');
 return {sessionId:session,toolNames:[...names],terminal,latestInitWindowBytes:initOffset===null?null:Buffer.byteLength(text)-initOffset,codes:[...codes]};
}

/** Explicit, bounded private metadata read. No discovery, commands, transport,
 * credentials, state writes or activation. Trusted-owned tree required; Node's
 * path rechecks are not openat/hermetic protection against repeated same-user swaps.
 */
export async function readOfflineSnapshot(c:OfflineSnapshotConfig,options:{io?:OfflineSnapshotIO}={}):Promise<OfflineSnapshotResult>{
 if(!c||typeof c.profileJSON!=='string'||Buffer.byteLength(c.profileJSON)>2*1024*1024||!/^[a-f0-9]{64}$/.test(c.profileDigest)
  ||createHash('sha256').update(c.profileJSON).digest('hex')!==c.profileDigest)fail('INVALID_PROFILE');
 const parsed=json(c.profileJSON);
 resolveOfflineProfile({now:c.now,profile:parsed,enrollment:c.enrollment,metadata:[],processes:[],attempts:[]});
 const profile=parsed as {approvedRoot:string;registryPath:string;agents:Agent[]};
 const paths=profile.agents.flatMap(a=>a.approvedAttemptPaths.map(path=>({agent:a,path})));
 if(paths.length>500)fail('PROFILE_CAPACITY');
 const io=options.io??fs,uid=process.getuid?.();if(uid===undefined)fail('UNSUPPORTED_PLATFORM');
 const root=profile.approvedRoot;if(!isAbsolute(root)||await io.realpath(root)!==root)fail('UNSAFE_PATH');
 const rootIdentity=await io.lstat(root);
 const valid=(s:Stats,dir:boolean)=>s.uid===uid&&!s.isSymbolicLink()&&(s.mode&0o022)===0&&(dir?s.isDirectory():s.isFile()&&s.nlink===1);
 if(!valid(rootIdentity,true))fail('UNSAFE_PATH');
 const same=(a:Stats,b:Stats)=>a.dev===b.dev&&a.ino===b.ino;
 const read=async(relative:string,cap:number,statOnly=false)=>{
  if(isAbsolute(relative)||relative.includes('\\')||relative.split('/').some(p=>!p||p==='.'||p==='..'))fail('UNSAFE_PATH');
  const chain=[{path:root,stat:rootIdentity,dir:true}];let path=root;
  const check=async()=>{for(const e of chain){const s=await io.lstat(e.path);if(!valid(s,e.dir)||!same(s,e.stat))fail('UNSAFE_PATH');}if(await io.realpath(path)!==path)fail('UNSAFE_PATH');};
  try{
   const parts=relative.split('/');for(const [i,p] of parts.entries()){path=join(path,p);const s=await io.lstat(path),dir=i<parts.length-1;if(!valid(s,dir))fail('UNSAFE_PATH');chain.push({path,stat:s,dir});}
   const expected=chain.at(-1)!.stat;await check();
   const mtime=Math.floor(expected.mtimeMs);if(!Number.isSafeInteger(mtime)||mtime<0||mtime>c.now)fail('FUTURE_OR_INVALID_MTIME');
   if(expected.size>cap||statOnly){const after=await io.lstat(path);if(!same(expected,after)||after.size!==expected.size||after.mtimeMs!==expected.mtimeMs)fail('EVIDENCE_CHANGED');await check();return {text:null,size:expected.size,mtime,limited:expected.size>cap};}
   const h=await io.open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
   try{
    const before=await h.stat();if(!valid(before,false)||!same(expected,before)||before.size!==expected.size||before.mtimeMs!==expected.mtimeMs)fail('EVIDENCE_CHANGED');await check();
    const buffer=Buffer.alloc(cap+1);let n=0;while(n<buffer.length){const out=await h.read(buffer,n,buffer.length-n,n);if(!out.bytesRead)break;n+=out.bytesRead;}
    const after=await h.stat();await check();if(n>cap||after.size!==before.size||after.mtimeMs!==before.mtimeMs)fail('EVIDENCE_CHANGED');
    let text:string;try{text=new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,n));}catch{return fail('EVIDENCE_INVALID');}
    return {text,size:expected.size,mtime,limited:false};
   }finally{await h.close();}
  }catch(error){
   if(error instanceof EvidenceFault)throw error;
   const code=object(error)?error.code:null;
   if(code==='EACCES'||code==='EPERM')fail('EVIDENCE_ACCESS_DENIED');if(code==='ELOOP'||code==='ENOTDIR')fail('UNSAFE_PATH');
   if(code==='ENOENT')fail('EVIDENCE_UNAVAILABLE');throw error;
  }
 };
 const result:OfflineSnapshotResult={snapshot:{metadata:[],receipts:[]},diagnostics:[]};
 const gap=(code:string,a?:Agent,path?:Path)=>result.diagnostics.push({...a?{externalAgentId:a.externalAgentId}:{},...path?{lane:path.lane}:{},code});
 const omittable=new Set(['EVIDENCE_UNAVAILABLE','EVIDENCE_INVALID','EVIDENCE_CHANGED','FUTURE_OR_INVALID_MTIME','EVIDENCE_LIMIT','LAUNCH_UNVERIFIED']);
 let registry:Record<string,unknown>[]=[];
 try{const file=await read(profile.registryPath,FILE);if(file.text===null)fail('EVIDENCE_LIMIT');const rows=json(file.text);if(!Array.isArray(rows))fail('EVIDENCE_INVALID');
  const selected=rows.filter(object).filter(r=>paths.some(p=>p.path.receiptSource==='registry-row'&&p.path.lane===r.lane));if(selected.length>500)fail('EVIDENCE_LIMIT');registry=selected;
 }catch(error){if(!(error instanceof EvidenceFault)||!omittable.has(error.code))throw error;gap(`REGISTRY_${error.code}`);}
 for(const {agent,path} of paths){
  try{
   const receiptPath=path.receiptSource==='registry-row'?path.workerReceiptPath!:path.receiptPath!;
   const receiptFile=await read(receiptPath,RECEIPT);if(receiptFile.text===null)fail('EVIDENCE_LIMIT');const raw=json(receiptFile.text);
   if(!object(raw)||!pid(raw.pid)||!text(raw.startedUTC)||Object.hasOwn(raw,'resumedUTC')&&!text(raw.resumedUTC)||Object.hasOwn(raw,'resumed_session')&&!text(raw.resumed_session))fail('EVIDENCE_INVALID');
   const expectedLog=resolve(root,path.logPath);
   if(Object.hasOwn(raw,'log')&&raw.log!==expectedLog)fail('RECEIPT_MISMATCH');
   if(path.receiptSource==='registry-row'){
    const matches=registry.filter(r=>r.lane===path.lane&&r.pid===raw.pid&&r.startedUTC===raw.startedUTC&&r.log===expectedLog&&r.resumedUTC===raw.resumedUTC&&r.resumed_session===raw.resumed_session);
    if(raw.lane!==path.lane||raw.log!==expectedLog||!matches.length)fail('RECEIPT_MISMATCH');
   }
   const at=launch(raw,c.now);if(at===null)fail('LAUNCH_UNVERIFIED');
   const log=await read(path.logPath,FILE);
   let details:ReturnType<typeof summary>;
   if(log.text===null){details={sessionId:null,toolNames:[],terminal:null,latestInitWindowBytes:null,codes:[log.limited?'STREAM_LIMIT':'LAUNCH_UNVERIFIED']};}
   else details=summary(log.text,raw,at,c.now);
   const {codes,...fields}=details;
   const row:Metadata={lane:path.lane,receiptSource:path.receiptSource,receiptPath:path.receiptPath,logPath:path.logPath,
    pid:raw.pid,startedUTC:raw.startedUTC,...Object.hasOwn(raw,'resumedUTC')?{resumedUTC:raw.resumedUTC as string}:{},...Object.hasOwn(raw,'resumed_session')?{resumed_session:raw.resumed_session as string}:{},
    observedAt:log.mtime,fileBytes:log.size,...fields};
   result.snapshot.metadata.push(row);for(const code of codes)gap(code,agent,path);
   if(path.receiptSource==='registry-row')result.snapshot.receipts.push({externalAgentId:agent.externalAgentId,lane:path.lane,receipt:{path:receiptPath,value:{lane:path.lane,pid:raw.pid,startedUTC:raw.startedUTC,log:expectedLog,
    ...Object.hasOwn(raw,'resumedUTC')?{resumedUTC:raw.resumedUTC}:{},...Object.hasOwn(raw,'resumed_session')?{resumed_session:raw.resumed_session}:{}}}});
  }catch(error){if(error instanceof EvidenceFault&&(omittable.has(error.code)||error.code==='RECEIPT_MISMATCH')){gap(error.code,agent,path);continue;}throw error;}
 }
 return result;
}
