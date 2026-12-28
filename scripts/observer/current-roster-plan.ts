/** Supplied-source planner only. Assignments are not observations or capacity.
 * No IO, clock reads, randomness, IDs, CAS payload, profile or ledger writes. */
type Obj=Record<string, any>;
export interface CurrentRosterProposal {
 kind:'HOLD'|'UNCHANGED'|'PROPOSE'; activationEligible:false;
 proposedActors:Obj[]; additions:Obj[]; retirements:Obj[];
 retainedExternalAgentIds:string[]; gaps:string[];
 sourceAssignments:Obj[]; sourceRevision:string; expectedRosterRevision:number;
}
const fail=(code:string):never=>{throw Error(code);};
const token=(v:unknown)=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(v);
const integer=(v:unknown)=>Number.isSafeInteger(v)&&Number(v)>=0;
const uuid=(v:unknown)=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const fields=['actorKey','generation','lane','parentKey','role','provider'];
function shape(o:Obj,keys:string[]){if(!o||typeof o!=='object'||Array.isArray(o)||Object.keys(o).length!==keys.length||keys.some(k=>!Object.hasOwn(o,k)))fail('SHAPE');}
// Copy only JSON data descriptors; reject before reading accessor or toJSON.
function safe(raw:unknown):Obj{
 let nodes=0,chars=0;const seen=new Set<object>();
 function copy(v:any,depth:number):any{
  if(++nodes>40000||depth>12)fail('JSON_LIMIT');
  if(v===null||typeof v==='boolean')return v;
  if(typeof v==='number'){if(!Number.isFinite(v))fail('JSON_VALUE');return v;}
  if(typeof v==='string'){chars+=v.length;if(v.length>4096||chars>1000000)fail('JSON_LIMIT');return v;}
  if(typeof v!=='object'||seen.has(v))fail('JSON_VALUE');
  const array=Array.isArray(v);if(Object.getPrototypeOf(v)!==(array?Array.prototype:Object.prototype))fail('JSON_PROTOTYPE');
  seen.add(v);const keys=Reflect.ownKeys(v);if(keys.length>(array?1025:129))fail('JSON_LIMIT');
  const out:any=array?[]:{};
  for(const key of keys){if(typeof key!=='string')throw Error('JSON_DESCRIPTOR');const k=key,d=Object.getOwnPropertyDescriptor(v,k);if(!d||!('value'in d))throw Error('JSON_DESCRIPTOR');if(!d.enumerable&&!(array&&k==='length'))fail('JSON_DESCRIPTOR');if(array&&k==='length')continue;if(k==='__proto__'||k==='constructor'||k==='prototype'||array&&!/^(0|[1-9][0-9]*)$/.test(k))fail('JSON_KEY');out[k]=copy(d.value,depth+1);}
  if(array&&(out.length!==v.length||keys.length!==v.length+1))fail('JSON_ARRAY');seen.delete(v);return out;
 }
 return copy(raw,0);
}
function list(v:any,max:number):any[]{if(!Array.isArray(v)||v.length>max)fail('LIMIT');return v;}
function distinct(xs:any[],key:(x:any)=>string){const s=new Set<string>();for(const x of xs){const k=key(x);if(s.has(k))fail('DUPLICATE');s.add(k);}}
function identity(a:Obj,policy:Obj){
 if(!fields.slice(0,3).every(k=>token(a[k]))||a.parentKey!==null&&!token(a.parentKey)||!['manager','worker','reviewer'].includes(a.role)||!Object.hasOwn(policy.models,a.provider))fail('IDENTITY');
 if(a.role==='manager'){if(a.parentKey!==null||!policy.managerKeys.includes(a.actorKey)||a.lane!==a.actorKey)fail('PARENT');}
 else if(!policy.managerKeys.includes(a.parentKey))fail('PARENT');
}
function graph(actors:Obj[]){const by=new Map(actors.map(a=>[a.actorKey,a]));for(const a of actors)if(a.parentKey!==null&&by.get(a.parentKey)?.role!=='manager')fail('GRAPH');}
function sameIdentity(a:Obj,b:Obj){return fields.every(k=>a[k]===b[k]);}
const sourceKind=(a:Obj)=>a.role==='manager'?'manager':'worker';
const sourceKey=(a:Obj)=>[a.namespace??sourceKind(a),a.receiptPath,a.logPath,a.lane,a.launchAt].join('|');
const sorted=(xs:Obj[])=>[...xs].sort((a,b)=>a.actorKey.localeCompare(b.actorKey));
export function planCurrentRoster(raw:unknown):CurrentRosterProposal{
 const x=safe(raw);shape(x,['version','now','policy','current','manifest','registry','receipts','inits']);if(x.version!==1||!integer(x.now))fail('VERSION_TIME');
 const {policy:p,current:c,manifest:m}=x;shape(p,['managerKeys','models','maxCensusAgeMs']);list(p.managerKeys,100);distinct(p.managerKeys,(v:any)=>v);if(!p.managerKeys.every(token)||!integer(p.maxCensusAgeMs)||p.maxCensusAgeMs<1||p.maxCensusAgeMs>45000)fail('POLICY');
 if(!p.models||Array.isArray(p.models)||typeof p.models!=='object'||Object.keys(p.models).length>8||Object.keys(p.models).some(k=>!['claude','kimi','zai','synthetic','codex','other'].includes(k)))fail('POLICY');
 for(const models of Object.values(p.models)){list(models,32);if(!(models as any[]).length||!(models as any[]).every(v=>typeof v==='string'&&v.length>0&&v.length<=128))fail('POLICY');distinct(models as any[],v=>v);}
 shape(c,['revision','actors']);if(!integer(c.revision))fail('REVISION');list(c.actors,100);distinct(c.actors,a=>a.actorKey);distinct(c.actors,a=>a.externalAgentId);
 for(const a of c.actors){shape(a,[...fields,'externalAgentId']);identity(a,p);if(!uuid(a.externalAgentId))fail('ID');}graph(c.actors);
 shape(m,['revision','sampledAt','expiresAt','complete','entries','retirements']);if(!token(m.revision)||typeof m.complete!=='boolean'||!integer(m.sampledAt)||!integer(m.expiresAt)||m.sampledAt>x.now||m.expiresAt<x.now||m.expiresAt<m.sampledAt||m.expiresAt-m.sampledAt>p.maxCensusAgeMs)fail('CENSUS_TIME');
 list(m.entries,100);list(m.retirements,100);distinct(m.entries,a=>a.actorKey);distinct(m.retirements,a=>a.actorKey);
 for(const a of m.entries){shape(a,['actorKey','generation','launchAt','lifecycle']);if(!token(a.actorKey)||!token(a.generation)||!integer(a.launchAt)||a.launchAt>x.now||!['assigned','returned','held'].includes(a.lifecycle))fail('ENTRY');}
 const current=new Map<string,Obj>(c.actors.map((a:Obj)=>[a.actorKey,a]));const retirementKeys=new Set<string>();
 for(const a of m.retirements){shape(a,['actorKey','generation']);const old=current.get(a.actorKey);if(!old||old.generation!==a.generation||m.entries.some((e:Obj)=>e.actorKey===a.actorKey))fail('RETIREMENT');retirementKeys.add(a.actorKey);}
 const rows=list(x.registry,512),receipts=list(x.receipts,512),inits=list(x.inits,512);
 for(const group of [rows,receipts]){distinct(group,a=>`${a.actorKey}/${a.generation}/${a.launchAt}`);for(const a of group){shape(a,[...fields,'launchAt','sessionId','model','receiptPath','logPath']);identity(a,p);if(!integer(a.launchAt)||a.launchAt>x.now||a.sessionId!==null&&!token(a.sessionId)||a.model!==null&&!p.models[a.provider].includes(a.model))fail('SOURCE_IDENTITY');const prefix=a.role==='manager'?`managers/${a.actorKey.slice(8)}`:`workers/${a.lane}`;
 if(a.role==='manager'&&!a.actorKey.startsWith('manager-')||a.receiptPath!==`${prefix}/receipt.json`||a.logPath!==`${prefix}/${a.role==='manager'?'manager':'worker'}.jsonl`)fail('PATH');}}
 distinct(inits,sourceKey);for(const a of inits){shape(a,['namespace','receiptPath','logPath','lane','launchAt','sessionId','model']);const prefix=a.namespace==='manager'&&a.lane.startsWith('manager-')?`managers/${a.lane.slice(8)}`:a.namespace==='worker'?`workers/${a.lane}`:null;if(prefix===null||a.receiptPath!==`${prefix}/receipt.json`||a.logPath!==`${prefix}/${a.namespace==='manager'?'manager':'worker'}.jsonl`)fail('INIT_PATH');if(!token(a.lane)||!integer(a.launchAt)||a.launchAt>x.now||a.sessionId!==null&&!token(a.sessionId)||a.model!==null&&(typeof a.model!=='string'||a.model.length>128))fail('INIT');}
 const selectedSources=new Set<string>();const gaps=new Set<string>();if(!m.complete)gaps.add('CENSUS_INCOMPLETE');const proposed:Obj[]=[];const assignments:Obj[]=[];
 for(const e of m.entries){const matches=rows.filter(a=>a.actorKey===e.actorKey&&a.generation===e.generation&&a.launchAt===e.launchAt);if(matches.length!==1){if(rows.some(a=>a.actorKey===e.actorKey))fail('SOURCE_BINDING');gaps.add('SOURCE_JOIN_INCOMPLETE');continue;}
 const a=matches[0],physical=sourceKey(a);if(selectedSources.has(physical))fail('DUPLICATE_SOURCE');selectedSources.add(physical);const rr=receipts.find(b=>b.actorKey===a.actorKey&&b.generation===a.generation&&b.launchAt===a.launchAt),init=inits.find(b=>sourceKey(b)===physical);
 if(!rr||!init||a.sessionId===null||a.model===null||init.sessionId===null||init.model===null){gaps.add('SOURCE_JOIN_INCOMPLETE');continue;}
 if(Object.keys(a).some(k=>a[k]!==rr[k])||init.model!==a.model||init.sessionId!==a.sessionId)fail('SOURCE_BINDING');
 const old=current.get(a.actorKey);if(old&&!sameIdentity(old,a))fail('IMMUTABLE_IDENTITY');
 const node=Object.fromEntries(fields.map(k=>[k,a[k]]));if(old)node.externalAgentId=old.externalAgentId;proposed.push(node);assignments.push({actorKey:e.actorKey,generation:e.generation,lifecycle:e.lifecycle});}
 for(const old of c.actors)if(!m.entries.some((a:Obj)=>a.actorKey===old.actorKey)&&!retirementKeys.has(old.actorKey))gaps.add('UNEXPLAINED_DISAPPEARANCE');
 // A missing parent caused by incomplete source joins is a HOLD, not a null-parent rewrite.
 if(proposed.some(a=>a.parentKey!==null&&!proposed.some(b=>b.actorKey===a.parentKey&&b.role==='manager')))gaps.add('SOURCE_JOIN_INCOMPLETE');
 const hold=gaps.size>0;const chosen=hold?c.actors:proposed;if(!hold)graph(chosen);
 const additions=hold?[]:sorted(proposed.filter(a=>!current.has(a.actorKey)));
 const retained=sorted(c.actors.filter((a:Obj)=>hold||proposed.some(b=>b.actorKey===a.actorKey))).map(a=>a.externalAgentId);
 const kind=hold?'HOLD':additions.length||m.retirements.length?'PROPOSE':'UNCHANGED';
 return {kind,activationEligible:false,proposedActors:sorted(chosen),additions,retirements:hold?[]:sorted(m.retirements),retainedExternalAgentIds:retained,gaps:[...gaps].sort(),sourceAssignments:sorted(assignments),sourceRevision:m.revision,expectedRosterRevision:c.revision};
}
